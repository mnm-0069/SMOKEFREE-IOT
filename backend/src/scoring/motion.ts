import type { MotionFeatures, RawTelemetry } from '../types.js';

type Vec = { x: number; y: number; z: number };
type Sample = { t: number; dyn: number; gyro: number; jerk: number; orientation: number; activity: number };
type Gesture = { t: number; end: number; duration: number; score: number; peakDyn: number; peakGyro: number; orientation: number; smoothness: number; lift: number; approach: number; hold: number; returning: number };
const zero: MotionFeatures = { state: 'IDLE', currentGestureScore: 0, score: 0, patternSimilarity: 0, repetition: 0, temporalConsistency: 0, gestureCount: 0, durationMs: 0, liftDurationMs: 0, approachDurationMs: 0, holdDurationMs: 0, returnDurationMs: 0, peakDynamicAcceleration: 0, peakGyroscope: 0, accelerationEnergy: 0, gyroscopeEnergy: 0, jerkEnergy: 0, orientationChange: 0, smoothness: 0, intervalMs: null, intervalVarianceMs: null, dynamicAcceleration: 0, accelerationMagnitude: 0, gyroscopeMagnitude: 0 };

/** Orientation-independent signal conditioning and temporal, rule-based gesture sequence analysis. */
export class MotionScorer {
  private gravity: Vec | null = null;
  private smoothedDynamic = 0;
  private smoothedGyro = 0;
  private prevDynamic = 0;
  private lastTimestamp: number | null = null;
  private samples: Sample[] = [];
  private gestures: Gesture[] = [];
  private gestureSamples: Sample[] = [];
  private gestureStart = 0;
  private lastActive = 0;
  private peakActivity = 0;
  private startGravity: Vec | null = null;
  private phaseTimes: Record<string, number> = {};
  private state = 'IDLE';
  private cooldownUntil = 0;
  reset() {
    this.gravity = null; this.smoothedDynamic = 0; this.smoothedGyro = 0; this.prevDynamic = 0;
    this.lastTimestamp = null; this.samples = []; this.gestures = []; this.gestureSamples = [];
    this.gestureStart = 0; this.lastActive = 0; this.peakActivity = 0; this.startGravity = null;
    this.phaseTimes = {}; this.state = 'IDLE'; this.cooldownUntil = 0;
  }
  update(m: RawTelemetry['motion'], timestampMs: number): MotionFeatures {
    const vector = { x: m.ax, y: m.ay, z: m.az };
    const accelMagnitude = Math.hypot(m.ax, m.ay, m.az), gyroMagnitude = Math.hypot(m.gx, m.gy, m.gz);
    if (this.lastTimestamp !== null && (timestampMs <= this.lastTimestamp || timestampMs - this.lastTimestamp > 1000)) this.reset();
    const dt = this.lastTimestamp === null ? 0.04 : Math.max(0.01, Math.min(0.25, (timestampMs - this.lastTimestamp) / 1000));
    this.lastTimestamp = timestampMs;
    if (!this.gravity) this.gravity = { ...vector };
    const lpAlpha = dt / (0.8 + dt);
    this.gravity = { x: this.gravity.x + lpAlpha * (vector.x - this.gravity.x), y: this.gravity.y + lpAlpha * (vector.y - this.gravity.y), z: this.gravity.z + lpAlpha * (vector.z - this.gravity.z) };
    const dynX = vector.x - this.gravity.x, dynY = vector.y - this.gravity.y, dynZ = vector.z - this.gravity.z;
    const dynamicMagnitude = Math.hypot(dynX, dynY, dynZ);
    const smoothAlpha = Math.min(1, dt / (0.09 + dt));
    this.smoothedDynamic += smoothAlpha * (dynamicMagnitude - this.smoothedDynamic);
    this.smoothedGyro += smoothAlpha * (gyroMagnitude - this.smoothedGyro);
    const jerk = Math.abs(this.smoothedDynamic - this.prevDynamic) / dt; this.prevDynamic = this.smoothedDynamic;
    const orientation = this.startGravity ? this.angle(this.startGravity, this.gravity) : 0;
    const activity = this.smoothedDynamic + Math.min(this.smoothedGyro / 180, 1) * 0.3;
    const sample: Sample = { t: timestampMs, dyn: this.smoothedDynamic, gyro: this.smoothedGyro, jerk, orientation, activity };
    this.samples.push(sample); this.samples = this.samples.filter((item) => timestampMs - item.t <= 10000);
    this.gestures = this.gestures.filter((item) => timestampMs - item.end <= 30000).slice(-12);
    this.advanceGesture(sample, timestampMs);
    return this.features(sample, accelMagnitude, gyroMagnitude);
  }
  private advanceGesture(sample: Sample, now: number) {
    const activeMotion = sample.dyn > 0.075 || sample.gyro > 16;
    if (this.state === 'GESTURE COMPLETE') { this.state = 'COOLDOWN'; return; }
    if (this.state === 'COOLDOWN') { if (now >= this.cooldownUntil) this.state = 'IDLE'; else return; }
    if (this.state === 'IDLE') {
      if (!activeMotion) return;
      this.state = 'INITIATING'; this.gestureStart = now; this.startGravity = this.gravity ? { ...this.gravity } : null;
      this.phaseTimes = { initiate: now }; this.lastActive = now; this.peakActivity = sample.activity; this.gestureSamples = [sample]; return;
    }
    this.gestureSamples.push(sample);
    const elapsed = now - this.gestureStart;
    if (activeMotion) this.lastActive = now;
    this.peakActivity = Math.max(this.peakActivity, sample.activity);
    const delta = this.startGravity && this.gravity ? this.angle(this.startGravity, this.gravity) : 0;
    if (this.state === 'INITIATING' && (sample.dyn > 0.11 || sample.gyro > 24) && elapsed >= 120) { this.state = 'LIFTING'; this.phaseTimes.lift = now; }
    if (this.state === 'LIFTING' && (delta > 10 || elapsed >= 420)) { this.state = 'APPROACHING'; this.phaseTimes.approach = now; }
    if (this.state === 'APPROACHING' && elapsed >= 220 && sample.activity < this.peakActivity * 0.82) { this.state = 'PEAK / HOLD'; this.phaseTimes.hold = now; }
    if (this.state === 'PEAK / HOLD' && (sample.activity < this.peakActivity * 0.62 || elapsed > 1700)) { this.state = 'RETURNING'; this.phaseTimes.return = now; }
    const quietMs = now - this.lastActive;
    if (elapsed >= 350 && quietMs >= 280 || elapsed >= 2800) {
      this.state = 'GESTURE COMPLETE';
      this.gestures.push(this.summarizeGesture());
      this.gestureSamples = []; this.cooldownUntil = now + 500;
    }
  }
  private summarizeGesture(): Gesture {
    const xs = this.gestureSamples, first = xs[0]!, last = xs.at(-1)!;
    const duration = Math.max(1, last.t - this.gestureStart), peakDyn = Math.max(...xs.map((x) => x.dyn)), peakGyro = Math.max(...xs.map((x) => x.gyro));
    const meanJerk = xs.reduce((sum, x) => sum + x.jerk, 0) / xs.length;
    const smoothness = Math.max(0, Math.min(1, Math.exp(-meanJerk / 14)));
    const durationFit = Math.exp(-Math.pow((duration - 1150) / 1050, 2));
    const structured = Math.min(1, Math.max(0.2, (this.phaseTimes.approach ? 0.35 : 0) + (this.phaseTimes.hold ? 0.3 : 0) + (this.phaseTimes.return ? 0.35 : 0)));
    const intensity = Math.min(1, peakDyn / 0.34) * 0.55 + Math.min(1, peakGyro / 190) * 0.45;
    const score = Math.round(100 * intensity * durationFit * (0.45 + 0.55 * smoothness) * structured);
    return { t: this.gestureStart, end: last.t, duration, score, peakDyn, peakGyro, orientation: this.angle(this.startGravity, this.gravity), smoothness,
      lift: Math.max(0, (this.phaseTimes.approach ?? last.t) - (this.phaseTimes.lift ?? this.gestureStart)),
      approach: Math.max(0, (this.phaseTimes.hold ?? last.t) - (this.phaseTimes.approach ?? this.gestureStart)),
      hold: Math.max(0, (this.phaseTimes.return ?? last.t) - (this.phaseTimes.hold ?? last.t)),
      returning: Math.max(0, last.t - (this.phaseTimes.return ?? last.t)), };
  }
  private features(sample: Sample, accelerationMagnitude: number, gyroscopeMagnitude: number): MotionFeatures {
    const gs = this.gestures, intervals = gs.slice(1).map((gesture, i) => gesture.t - gs[i]!.t);
    const interval = intervals.length ? intervals.at(-1)! : null;
    const meanInterval = intervals.length ? intervals.reduce((sum, x) => sum + x, 0) / intervals.length : 0;
    const variance = intervals.length ? intervals.reduce((sum, x) => sum + (x - meanInterval) ** 2, 0) / intervals.length : null;
    const temporalConsistency = intervals.length ? Math.max(0, 1 - Math.sqrt(variance!) / Math.max(meanInterval, 1)) : 0;
    const gestureScores = gs.map((gesture) => gesture.score);
    const avg = gestureScores.length ? gestureScores.reduce((sum, x) => sum + x, 0) / gestureScores.length : 0;
    const pairSimilarities = gs.slice(1).map((g, i) => this.similarity(gs[i]!, g));
    const similarity = pairSimilarities.length ? pairSimilarities.reduce((sum, x) => sum + x, 0) / pairSimilarities.length : 0;
    const repetition = Math.min(100, Math.max(0, (gs.length / 4) * 100 * (0.5 + 0.5 * temporalConsistency)));
    const countFactor = Math.min(1, Math.max(0, (gs.length - 1) / 3));
    const cadence = interval ? Math.exp(-Math.pow((interval - 4500) / 5000, 2)) : 0;
    const smokingScore = Math.round(Math.min(100, avg * similarity * (0.45 + 0.55 * temporalConsistency) * countFactor * (0.55 + 0.45 * cadence)));
    const current = this.gestureSamples;
    const currentScore = current.length ? Math.round(Math.min(100, current.reduce((sum, x) => sum + Math.min(1, x.activity / 0.5) * 100, 0) / current.length * Math.exp(-Math.pow(((sample.t - this.gestureStart) - 1000) / 1600, 2)))) : 0;
    const currentDuration = current.length ? sample.t - this.gestureStart : 0;
    const normed = current.length || this.samples.length ? (current.length ? current : this.samples) : [];
    return { state: this.state, currentGestureScore: currentScore, score: smokingScore, patternSimilarity: Math.round(similarity * 100), repetition: Math.round(repetition), temporalConsistency: Math.round(temporalConsistency * 100), gestureCount: gs.length,
      durationMs: currentDuration || (gs.at(-1)?.duration ?? 0), liftDurationMs: gs.at(-1)?.lift ?? 0, approachDurationMs: gs.at(-1)?.approach ?? 0, holdDurationMs: gs.at(-1)?.hold ?? 0, returnDurationMs: gs.at(-1)?.returning ?? 0,
      peakDynamicAcceleration: +(Math.max(0, ...normed.map((x) => x.dyn))).toFixed(3), peakGyroscope: +(Math.max(0, ...normed.map((x) => x.gyro))).toFixed(1),
      accelerationEnergy: +(normed.reduce((sum, x) => sum + x.dyn, 0) / Math.max(1, normed.length)).toFixed(3), gyroscopeEnergy: +(normed.reduce((sum, x) => sum + x.gyro, 0) / Math.max(1, normed.length)).toFixed(1), jerkEnergy: +(normed.reduce((sum, x) => sum + x.jerk, 0) / Math.max(1, normed.length)).toFixed(2),
      orientationChange: +(gs.at(-1)?.orientation ?? (this.startGravity && this.gravity ? this.angle(this.startGravity, this.gravity) : 0)).toFixed(1), smoothness: Math.round((gs.at(-1)?.smoothness ?? 0) * 100), intervalMs: interval, intervalVarianceMs: variance,
      dynamicAcceleration: +sample.dyn.toFixed(3), accelerationMagnitude: +accelerationMagnitude.toFixed(3), gyroscopeMagnitude: +gyroscopeMagnitude.toFixed(1) };
  }
  private similarity(a: Gesture, b: Gesture) {
    const relative = (x: number, y: number, scale: number) => Math.exp(-Math.abs(x - y) / Math.max(scale, Math.abs(x), Math.abs(y), 0.001));
    return relative(a.duration, b.duration, 900) * 0.3 + relative(a.peakDyn, b.peakDyn, 0.18) * 0.25 + relative(a.peakGyro, b.peakGyro, 90) * 0.2 + relative(a.orientation, b.orientation, 18) * 0.15 + (1 - Math.abs(a.smoothness - b.smoothness)) * 0.1;
  }
  private angle(a: Vec | null, b: Vec | null) {
    if (!a || !b) return 0;
    const ma = Math.hypot(a.x, a.y, a.z), mb = Math.hypot(b.x, b.y, b.z);
    if (!ma || !mb) return 0;
    const cos = Math.max(-1, Math.min(1, (a.x * b.x + a.y * b.y + a.z * b.z) / (ma * mb)));
    return Math.acos(cos) * 180 / Math.PI;
  }
}

export function emptyMotionFeatures(): MotionFeatures { return { ...zero }; }
