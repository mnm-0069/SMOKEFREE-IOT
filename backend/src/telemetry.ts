import type { ComponentScores, Mode, ProcessedTelemetry, RawTelemetry, SensorHealth, SensorHealthMap, SensorKey, Weights } from './types.js';
import { MotionScorer } from './scoring/motion.js';
import { SmokeScorer } from './scoring/smoke.js';
import { HeartScorer } from './scoring/heart.js';
import { LocationScorer } from './scoring/location.js';
import { defaultWeights, scoreProbability } from './scoring/probability.js';
import { scoreConfidence } from './scoring/confidence.js';
import { EventDetector, type HistoryStore } from './history.js';
import type { HighScoreEpisodeTracker, LastKnownGpsFix } from './high-score.js';
import { LastKnownGpsStore } from './high-score.js';

const sensors = (values: Partial<Record<SensorKey, Partial<SensorHealth>>> = {}): SensorHealthMap => Object.fromEntries(
  (['motion', 'smoke', 'heart', 'location'] as SensorKey[]).map((key) => [key, { available: false, quality: 0, reason: 'NO_DATA', freshnessMs: null, included: false, value: null, ...values[key] }]),
) as SensorHealthMap;

export function parseTelemetry(line: string): RawTelemetry {
  const x: unknown = JSON.parse(line);
  if (!x || typeof x !== 'object') throw new Error('Packet must be a JSON object');
  const p = x as Partial<RawTelemetry>;
  if (p.schemaVersion !== 2) throw new Error('Unsupported telemetry schema; expected schemaVersion 2');
  if (!Number.isInteger(p.seq) || p.seq! < 0 || !Number.isFinite(p.timestampMs) || p.timestampMs! < 0) throw new Error('Invalid sequence or timestamp');
  for (const key of ['motion', 'heart', 'smoke', 'gps', 'buzzer', 'sensorStatus'] as const) if (!p[key] || typeof p[key] !== 'object') throw new Error(`Missing ${key} telemetry`);
  const motion = p.motion!, heart = p.heart!, smoke = p.smoke!, gps = p.gps!;
  for (const key of ['ax', 'ay', 'az', 'gx', 'gy', 'gz'] as const) if (!Number.isFinite(motion[key])) throw new Error(`Invalid motion.${key}`);
  for (const [name, value] of Object.entries({ 'heart.ir': heart.ir, 'heart.bpm': heart.bpm, 'heart.bpmAvg': heart.bpmAvg, 'heart.quality': heart.quality, 'smoke.raw': smoke.raw, 'smoke.quality': smoke.quality, 'gps.satellites': gps.satellites, 'gps.hdop': gps.hdop, 'gps.fixAgeMs': gps.fixAgeMs, 'gps.fixQuality': gps.fixQuality })) if (!Number.isFinite(value)) throw new Error(`Invalid ${name}`);
  if (typeof heart.fingerDetected !== 'boolean' || typeof gps.valid !== 'boolean') throw new Error('Invalid sensor validity flag');
  if (gps.valid && (!Number.isFinite(gps.latitude) || !Number.isFinite(gps.longitude) || Math.abs(gps.latitude!) > 90 || Math.abs(gps.longitude!) > 180 || (gps.latitude === 0 && gps.longitude === 0))) throw new Error('GPS fix has invalid coordinates');
  if (!gps.valid && (gps.latitude !== undefined || gps.longitude !== undefined)) throw new Error('Invalid GPS payload must omit coordinates');
  for (const value of [heart.quality, smoke.quality]) if (value < 0 || value > 100) throw new Error('Sensor quality must be between 0 and 100');
  if (typeof p.sensorStatus!.motionInitialized !== 'boolean' || typeof p.sensorStatus!.heartInitialized !== 'boolean' || typeof p.sensorStatus!.smokeInitialized !== 'boolean') throw new Error('Incomplete sensorStatus');
  return p as RawTelemetry;
}

export class TelemetryEngine {
  private motionScorer = new MotionScorer();
  private smokeScorer = new SmokeScorer();
  private heartScorer = new HeartScorer();
  private locationScorer = new LocationScorer();
  private eventDetector = new EventDetector();
  private lastKnown: (LastKnownGpsFix & { fixAgeMs: number }) | null = null;
  private lastKnownAtMs: number | null = null;
  private lastKnownFixAgeMs = 0;
  private lastPacketAt = 0;
  private lastSequence: number | null = null;
  private lastDeviceTimestamp: number | null = null;
  private lastMotionSignature = '';
  private frozenSince: number | null = null;
  weights: Weights = { ...defaultWeights };
  latest: ProcessedTelemetry | null = null;
  constructor(private readonly history: HistoryStore, private readonly highScoreTracker?: HighScoreEpisodeTracker, private readonly lastKnownGpsStore?: LastKnownGpsStore) {
    const savedFix: LastKnownGpsFix | null = lastKnownGpsStore?.get() ?? null;
    if (savedFix) {
      this.lastKnownAtMs = Date.parse(savedFix.fixAt);
      this.lastKnownFixAgeMs = savedFix.fixAgeMsAtFix ?? 0;
      this.lastKnown = { ...savedFix, fixAgeMs: this.lastKnownFixAgeMs + Math.max(0, Date.now() - this.lastKnownAtMs) };
    }
  }
  process(raw: RawTelemetry, mode: Mode): ProcessedTelemetry {
    if (this.lastSequence === raw.seq) throw new Error('Duplicate telemetry sequence number');
    if (this.lastDeviceTimestamp !== null && raw.timestampMs < this.lastDeviceTimestamp) {
      this.resetTemporalState(); this.resetSmokeBaseline(); this.resetHeartBaseline();
    }
    this.lastSequence = raw.seq; this.lastDeviceTimestamp = raw.timestampMs;
    const receivedAt = new Date().toISOString(), wallNow = Date.now();
    const motion = this.motionScorer.update(raw.motion, raw.timestampMs);
    const signature = [raw.motion.ax, raw.motion.ay, raw.motion.az, raw.motion.gx, raw.motion.gy, raw.motion.gz].join(',');
    if (signature !== this.lastMotionSignature) { this.frozenSince = null; this.lastMotionSignature = signature; }
    else this.frozenSince ??= wallNow;
    const frozen = this.frozenSince !== null && wallNow - this.frozenSince > 5000;
    const smoke = this.smokeScorer.update(raw.smoke.raw, raw.timestampMs, raw.sensorStatus.smokeInitialized && raw.smoke.quality > 0);
    const heart = this.heartScorer.update(raw.heart, motion.dynamicAcceleration);
    const locationHistory = [...this.history.confirmedLocations(mode),
      ...(mode === 'live' ? this.highScoreTracker?.historicalLocations() ?? [] : [])];
    let loc = this.locationScorer.score(raw.gps, locationHistory, mode, wallNow);
    const currentLocationAvailable = loc.available;
    if (currentLocationAvailable && raw.gps.latitude !== undefined && raw.gps.longitude !== undefined) {
      this.lastKnown = { latitude: raw.gps.latitude, longitude: raw.gps.longitude,
        fixAt: new Date(wallNow - raw.gps.fixAgeMs).toISOString(), fixAgeMs: raw.gps.fixAgeMs,
        fixAgeMsAtFix: raw.gps.fixAgeMs, satellites: raw.gps.satellites, hdop: raw.gps.hdop, fixQuality: raw.gps.fixQuality };
      this.lastKnownAtMs = wallNow;
      this.lastKnownFixAgeMs = raw.gps.fixAgeMs;
      this.lastKnownGpsStore?.update({ latitude: raw.gps.latitude, longitude: raw.gps.longitude,
        fixAt: new Date(wallNow - raw.gps.fixAgeMs).toISOString(), fixAgeMsAtFix: raw.gps.fixAgeMs,
        satellites: raw.gps.satellites, hdop: raw.gps.hdop, fixQuality: raw.gps.fixQuality });
    }
    // When live GPS has no usable fix, reuse the persisted coordinates as a location
    // reference for historical context scoring. This is explicitly shown as LAST KNOWN
    // in the UI; it does not claim to be the wearer's current position.
    const usedLastKnownLocation = !currentLocationAvailable && mode === 'live' && this.lastKnown !== null;
    const locationReference = usedLastKnownLocation ? this.lastKnown! : null;
    if (locationReference) {
      loc = this.locationScorer.score({ valid: true, latitude: locationReference.latitude, longitude: locationReference.longitude,
        altitude: 0, satellites: locationReference.satellites ?? 4, hdop: locationReference.hdop ?? 2,
        fixAgeMs: 0, fixQuality: Math.max(1, locationReference.fixQuality ?? 1) }, locationHistory, mode, wallNow);
    }
    const locationReferenceAgeMs = locationReference?.fixAgeMs ?? raw.gps.fixAgeMs;
    const locationQuality = loc.available
      ? Math.max(1, Math.min(100, Math.round(100 - (((locationReference?.hdop ?? raw.gps.hdop) - 1) * 9))))
      : 0;
    const locationHealthReason = usedLastKnownLocation ? 'LAST_KNOWN_LOCATION' : loc.reason;
    const mpuOk = raw.sensorStatus.motionInitialized && !frozen;
    const sensorMap = sensors({
      motion: { available: mpuOk, quality: mpuOk ? Math.max(0, Math.min(100, Math.round(100 - motion.jerkEnergy * 1.5))) : 0, reason: !raw.sensorStatus.motionInitialized ? 'MPU_NOT_INITIALIZED' : frozen ? 'MOTION_STREAM_FROZEN' : null, freshnessMs: 0, value: motion.accelerationMagnitude },
      smoke: { available: smoke.available, quality: smoke.quality, reason: smoke.reason, freshnessMs: 0, value: smoke.smoothed },
      heart: { available: heart.available, quality: heart.quality, reason: heart.reason ?? (!raw.sensorStatus.heartInitialized ? 'MAX30102_NOT_INITIALIZED' : null), freshnessMs: 0, value: heart.bpm },
      location: { available: loc.available, quality: locationQuality, reason: locationHealthReason, freshnessMs: locationReferenceAgeMs, value: loc.available ? loc.score : null },
    });
    const scores: ComponentScores = { motion: mpuOk ? motion.score : null, smoke: smoke.available ? smoke.score : null, heart: heart.available ? heart.score : null, location: loc.available ? loc.score : null };
    const prediction = scoreProbability(scores, sensorMap, this.weights);
    for (const key of ['motion', 'smoke', 'heart', 'location'] as SensorKey[]) sensorMap[key].included = prediction.contributions[key].included;
    const confidence = scoreConfidence(sensorMap, prediction.effectiveWeights, 0);
    const activeSensors = (Object.keys(sensorMap) as SensorKey[]).filter((key) => sensorMap[key].available && prediction.effectiveWeights[key] > 0);
    const availableCount = (Object.keys(sensorMap) as SensorKey[]).filter((key) => sensorMap[key].available).length;
    const diagnostics: string[] = [];
    for (const key of ['motion', 'smoke', 'heart', 'location'] as SensorKey[]) diagnostics.push(sensorMap[key].available ? `${key.toUpperCase()} ACTIVE · quality ${sensorMap[key].quality}%` : `${key.toUpperCase()} EXCLUDED · ${sensorMap[key].reason}`);
    if (Object.keys(prediction.effectiveWeights).some((key) => prediction.effectiveWeights[key as SensorKey] !== this.weights[key as SensorKey])) diagnostics.push(`WEIGHTS REDISTRIBUTED · ${Object.entries(prediction.effectiveWeights).map(([key, value]) => `${key.toUpperCase()} ${value}%`).join(' / ')}`);
    const processed: ProcessedTelemetry = {
      type: 'telemetry', schemaVersion: 2, mode, receivedAt, deviceTimestampMs: raw.timestampMs, raw, sensors: sensorMap, scores,
      configuredWeights: { ...this.weights }, effectiveWeights: prediction.effectiveWeights, contributions: prediction.contributions,
      probability: prediction.probability, confidence, coverage: { active: availableCount, total: 4 }, predictionReason: prediction.reason,
      eventState: 'NORMAL', candidateEvent: null, alert: prediction.probability === null ? 'UNAVAILABLE' : prediction.probability >= 75 ? 'ALERT' : prediction.probability >= 50 ? 'WARNING' : 'OFF',
      smoke: { raw: smoke.raw, smoothed: smoke.smoothed, baseline: smoke.baseline, delta: smoke.delta, relative: smoke.relative, score: smoke.score, state: smoke.state, quality: smoke.quality, reason: smoke.reason },
      heart: { bpm: heart.bpm, baselineBpm: heart.baselineBpm, deltaBpm: heart.deltaBpm, score: heart.score, quality: heart.quality, calibrated: heart.calibrated, reason: heart.reason },
      location: { score: loc.score, reason: locationHealthReason, fixAgeMs: locationReferenceAgeMs, lastKnown: this.lastKnown, confirmedNearby: loc.nearby }, motion, diagnostics,
    };
    const event = this.eventDetector.update({ timestamp: receivedAt, mode, probability: processed.probability, confidence, activeSensors, scores, effectiveWeights: prediction.effectiveWeights, motion, latitude: currentLocationAvailable ? raw.gps.latitude ?? null : locationReference?.latitude ?? null, longitude: currentLocationAvailable ? raw.gps.longitude ?? null : locationReference?.longitude ?? null }, this.history);
    processed.eventState = event.state; processed.candidateEvent = event.candidate;
    const lastKnownGpsAgeMs = this.lastKnownAtMs === null ? null : this.lastKnownFixAgeMs + Math.max(0, wallNow - this.lastKnownAtMs);
    const lastKnownFixAt = lastKnownGpsAgeMs === null ? null : new Date(wallNow - lastKnownGpsAgeMs).toISOString();
    if (this.lastKnown && lastKnownGpsAgeMs !== null && lastKnownFixAt) { this.lastKnown.fixAgeMs = lastKnownGpsAgeMs; this.lastKnown.fixAt = lastKnownFixAt; }
    this.highScoreTracker?.update({ timestamp: receivedAt, mode, score: processed.probability, confidence,
      location: this.lastKnown, gpsFixAt: lastKnownFixAt, gpsAgeMs: lastKnownGpsAgeMs });
    this.lastPacketAt = wallNow; this.latest = processed; this.history.addTelemetry(processed);
    return processed;
  }
  refreshConfidence(now = Date.now()) {
    if (!this.latest) return null;
    const age = now - this.lastPacketAt;
    if (age <= 1500) return this.latest;
    const stale = { ...this.latest.sensors };
    for (const key of ['motion', 'smoke', 'heart', 'location'] as SensorKey[]) stale[key] = { ...stale[key], available: false, quality: 0, reason: 'STALE_TELEMETRY', freshnessMs: age, included: false };
    const p = scoreProbability(this.latest.scores, stale, this.weights);
    this.latest = { ...this.latest, sensors: stale, effectiveWeights: p.effectiveWeights, contributions: p.contributions, probability: p.probability, confidence: 0, coverage: { active: 0, total: 4 }, predictionReason: p.reason, alert: 'UNAVAILABLE', eventState: 'INSUFFICIENT SENSOR DATA' };
    return this.latest;
  }
  resetSmokeBaseline() { this.smokeScorer.reset(); }
  resetHeartBaseline() { this.heartScorer.reset(); }
  setWeights(weights: Weights) { this.weights = { ...weights }; if (this.latest) return this.recalculateLatest(); return null; }
  private recalculateLatest() {
    if (!this.latest) return null;
    const prediction = scoreProbability(this.latest.scores, this.latest.sensors, this.weights);
    for (const key of ['motion', 'smoke', 'heart', 'location'] as SensorKey[]) this.latest.sensors[key].included = prediction.contributions[key].included;
    this.latest = { ...this.latest, configuredWeights: { ...this.weights }, effectiveWeights: prediction.effectiveWeights, contributions: prediction.contributions, probability: prediction.probability, predictionReason: prediction.reason,
      confidence: scoreConfidence(this.latest.sensors, prediction.effectiveWeights, Date.now() - this.lastPacketAt), alert: prediction.probability === null ? 'UNAVAILABLE' : prediction.probability >= 75 ? 'ALERT' : prediction.probability >= 50 ? 'WARNING' : 'OFF' };
    return this.latest;
  }
  resetTemporalState() { this.motionScorer.reset(); this.eventDetector.reset(); this.latest = null; this.lastMotionSignature = ''; this.frozenSince = null; this.lastSequence = null; this.lastDeviceTimestamp = null; }
}
