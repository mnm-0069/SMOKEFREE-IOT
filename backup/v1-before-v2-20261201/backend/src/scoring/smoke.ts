export type SmokeResult = { available: boolean; score: number | null; raw: number; smoothed: number | null; baseline: number | null; delta: number | null; relative: number | null; state: 'WARMING' | 'CALIBRATING' | 'ACTIVE' | 'FAULT'; quality: number; reason: string | null };
export class SmokeScorer {
  private startedAt: number | null = null;
  private samples: number[] = [];
  private smooth: number | null = null;
  private baseline: number | null = null;
  private elevatedSince: number | null = null;
  private saturatedCount = 0;
  constructor(private readonly warmupMs = 5000, private readonly calibrationSamples = 40) {}
  reset() { this.startedAt = null; this.samples = []; this.smooth = null; this.baseline = null; this.elevatedSince = null; this.saturatedCount = 0; }
  update(raw: number, timestampMs: number, initialized = true): SmokeResult {
    if (!initialized || !Number.isFinite(raw) || raw < 0 || raw > 4095) return this.fault(raw, 'INVALID_ADC_READING');
    this.startedAt ??= timestampMs;
    if (raw <= 5 || raw >= 4090) this.saturatedCount++; else this.saturatedCount = 0;
    if (this.saturatedCount >= 10) return this.fault(raw, 'ADC_SATURATED');
    this.smooth = this.smooth === null ? raw : this.smooth * 0.78 + raw * 0.22;
    if (timestampMs - this.startedAt < this.warmupMs) return this.result(raw, 'WARMING', null, null, null, 0, 'MQ2_WARMING');
    if (this.baseline === null) {
      this.samples.push(this.smooth);
      if (this.samples.length < this.calibrationSamples) return this.result(raw, 'CALIBRATING', null, null, null, 35, 'BASELINE_CALIBRATING');
      this.baseline = median(this.samples);
      this.samples = [];
    }
    const relative = Math.max(0, (this.smooth - this.baseline) / Math.max(this.baseline, 1));
    if (relative > 0.1) { this.elevatedSince ??= timestampMs; }
    else if (relative < 0.055) this.elevatedSince = null;
    // Adapt only during a sustained quiet recovery. Elevated readings never pull the baseline up.
    if (relative < 0.055 && this.elevatedSince === null) this.baseline += (this.smooth - this.baseline) * 0.00025;
    const score = Math.round(Math.max(0, Math.min(100, (relative - 0.025) * 175)));
    return this.result(raw, 'ACTIVE', this.baseline, this.smooth - this.baseline, relative, 90, null, score);
  }
  private result(raw: number, state: SmokeResult['state'], baseline: number | null, delta: number | null, relative: number | null, quality: number, reason: string | null, score: number | null = null): SmokeResult {
    return { available: state === 'ACTIVE', score: state === 'ACTIVE' ? score : null, raw: Math.round(raw), smoothed: this.smooth === null ? null : Math.round(this.smooth), baseline: baseline === null ? null : Math.round(baseline), delta: delta === null ? null : Math.round(delta), relative: relative === null ? null : +relative.toFixed(4), state, quality: state === 'ACTIVE' ? quality : state === 'CALIBRATING' ? 35 : quality, reason };
  }
  private fault(raw: number, reason: string): SmokeResult { return { available: false, score: null, raw: Number.isFinite(raw) ? Math.round(raw) : 0, smoothed: this.smooth === null ? null : Math.round(this.smooth), baseline: this.baseline === null ? null : Math.round(this.baseline), delta: null, relative: null, state: 'FAULT', quality: 0, reason }; }
}
function median(values: number[]) { const sorted = [...values].sort((a, b) => a - b); const mid = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2; }
