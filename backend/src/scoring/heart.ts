import type { RawTelemetry } from '../types.js';
export type HeartResult = { available: boolean; score: number | null; bpm: number | null; baselineBpm: number | null; deltaBpm: number | null; quality: number; calibrated: boolean; reason: string | null };

export class HeartScorer {
  private calibration: number[] = [];
  private recent: number[] = [];
  private baseline: number | null = null;
  reset() { this.calibration = []; this.recent = []; this.baseline = null; }
  update(input: RawTelemetry['heart'], motionIntensity: number): HeartResult {
    const finger = input.fingerDetected && input.ir >= 5000;
    const bpm = Number.isFinite(input.bpmAvg) && input.bpmAvg >= 40 && input.bpmAvg <= 200 ? input.bpmAvg : null;
    if (!finger) return this.unavailable('NO_FINGER_SIGNAL', input.quality);
    if (bpm === null) return this.unavailable('INVALID_BPM', input.quality);
    const quality = Math.max(0, Math.min(100, Math.min(input.quality, Math.round(45 + Math.min(1, Math.max(0, (input.ir - 5000) / 25000)) * 55))));
    if (quality < 45) return this.unavailable('LOW_SIGNAL_QUALITY', quality);
    this.recent.push(bpm); this.recent = this.recent.slice(-8);
    if (this.baseline === null) {
      const stable = this.recent.length >= 5 && Math.max(...this.recent) - Math.min(...this.recent) <= 18;
      if (stable) { this.calibration.push(bpm); if (this.calibration.length >= 12) this.baseline = median(this.calibration); }
      else this.calibration = [];
      if (this.baseline === null) return { available: false, score: null, bpm, baselineBpm: null, deltaBpm: null, quality, calibrated: false, reason: 'CALIBRATING_BASELINE' };
    }
    const delta = bpm - this.baseline;
    const relativeIncrease = Math.max(0, delta / Math.max(this.baseline, 1));
    const deviationScore = Math.max(0, Math.min(100, (relativeIncrease - 0.05) * 230));
    const motionPenalty = Math.max(0.25, 1 - Math.max(0, motionIntensity - 0.16) * 1.6);
    return { available: true, score: Math.round(deviationScore * motionPenalty), bpm, baselineBpm: Math.round(this.baseline), deltaBpm: +delta.toFixed(1), quality, calibrated: true, reason: null };
  }
  private unavailable(reason: string, quality: number): HeartResult { return { available: false, score: null, bpm: null, baselineBpm: this.baseline === null ? null : Math.round(this.baseline), deltaBpm: null, quality: Math.max(0, Math.min(100, quality)), calibrated: this.baseline !== null, reason }; }
}

function median(values: number[]) { const sorted = [...values].sort((a, b) => a - b); const mid = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2; }
