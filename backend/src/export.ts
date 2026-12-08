import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { ProcessedTelemetry } from './types.js';

export type CsvWindowInfo = {
  filename: string;
  windowId: string;
  startedAt: string;
  endedAt: string;
  rows: number;
  bytes: number;
  complete: boolean;
  gpsCoordinatesIncluded: boolean;
  deliveryStatus: 'local' | 'pending' | 'delivered' | 'failed';
  deliveryError?: string;
};

const BASE_COLUMNS = [
  'window_id', 'window_start_utc', 'window_end_utc', 'sample_time_utc', 'mode', 'schema_version', 'sequence', 'device_timestamp_ms',
  'motion_available', 'motion_quality', 'motion_reason', 'accel_x_g', 'accel_y_g', 'accel_z_g', 'gyro_x_dps', 'gyro_y_dps', 'gyro_z_dps',
  'motion_score', 'gesture_state', 'gesture_score', 'gesture_count', 'pattern_similarity', 'temporal_consistency', 'dynamic_acceleration_g', 'acceleration_magnitude_g', 'gyroscope_magnitude_dps', 'jerk_energy', 'orientation_change', 'smoothness', 'gesture_duration_ms', 'lift_duration_ms', 'hold_duration_ms', 'return_duration_ms', 'gesture_interval_ms',
  'smoke_available', 'smoke_quality', 'smoke_reason', 'mq2_raw_adc', 'mq2_smoothed_adc', 'mq2_baseline_adc', 'mq2_delta_adc', 'mq2_relative_change', 'smoke_score', 'smoke_state',
  'heart_available', 'heart_quality', 'heart_reason', 'heart_ir', 'finger_detected', 'heart_bpm', 'heart_bpm_average', 'heart_baseline_bpm', 'heart_delta_bpm', 'heart_score',
  'gps_available', 'gps_fix_valid', 'gps_quality', 'gps_reason', 'gps_satellites', 'gps_hdop', 'gps_fix_age_ms', 'gps_score', 'confirmed_nearby_events',
  'configured_motion_weight', 'configured_smoke_weight', 'configured_heart_weight', 'configured_gps_weight',
  'effective_motion_weight', 'effective_smoke_weight', 'effective_heart_weight', 'effective_gps_weight',
  'contribution_motion', 'contribution_smoke', 'contribution_heart', 'contribution_gps',
  'evidence_score', 'confidence_quality', 'prediction_reason', 'event_state', 'candidate_event_id', 'window_label_smoked',
] as const;

const iso = (time: number) => new Date(time).toISOString();
const fileTime = (time: number) => iso(time).replace(/[-:.]/g, '').replace('T', '_');
const csv = (value: unknown) => {
  if (value === null || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export class TelemetryCsvExporter {
  readonly directory: string;
  readonly windowMs: number;
  readonly includeGpsCoordinates: boolean;
  private active = false;
  private timer: NodeJS.Timeout | null = null;
  private current: { info: CsvWindowInfo; startMs: number; endMs: number; partPath: string; finalPath: string; metaPath: string; fd: number } | null = null;
  private serial = 0;
  private completedHandler?: (info: CsvWindowInfo, path: string) => void;

  constructor(options: { directory?: string; windowMs?: number; includeGpsCoordinates?: boolean; onCompleted?: (info: CsvWindowInfo, path: string) => void } = {}) {
    this.directory = resolve(options.directory ?? join(process.cwd(), 'exports'));
    this.windowMs = Math.max(1000, options.windowMs ?? 5 * 60_000);
    this.includeGpsCoordinates = options.includeGpsCoordinates ?? process.env.CSV_INCLUDE_GPS === 'true';
    this.completedHandler = options.onCompleted;
  }

  get isActive() { return this.active; }
  currentWindow() {
    if (!this.current) return null;
    return { ...this.current.info, endedAt: iso(this.current.endMs), complete: false };
  }

  start(now = Date.now()) {
    if (this.active) return;
    mkdirSync(this.directory, { recursive: true });
    this.active = true;
    this.openWindow(now);
    this.schedule();
  }

  append(sample: ProcessedTelemetry) {
    if (!this.active || sample.mode !== 'live') return;
    const timestamp = Date.parse(sample.receivedAt);
    if (!Number.isFinite(timestamp)) return;
    this.advance(timestamp);
    const window = this.current;
    if (!window) return;
    const values: Record<string, unknown> = {
      window_id: window.info.windowId, window_start_utc: window.info.startedAt, window_end_utc: iso(window.endMs), sample_time_utc: sample.receivedAt,
      mode: 'live', schema_version: sample.schemaVersion, sequence: sample.raw.seq, device_timestamp_ms: sample.deviceTimestampMs,
      motion_available: sample.sensors.motion.available, motion_quality: sample.sensors.motion.quality, motion_reason: sample.sensors.motion.reason,
      accel_x_g: sample.raw.motion.ax, accel_y_g: sample.raw.motion.ay, accel_z_g: sample.raw.motion.az,
      gyro_x_dps: sample.raw.motion.gx, gyro_y_dps: sample.raw.motion.gy, gyro_z_dps: sample.raw.motion.gz,
      motion_score: sample.scores.motion, gesture_state: sample.motion.state, gesture_score: sample.motion.currentGestureScore,
      gesture_count: sample.motion.gestureCount, pattern_similarity: sample.motion.patternSimilarity,
      temporal_consistency: sample.motion.temporalConsistency, dynamic_acceleration_g: sample.motion.dynamicAcceleration,
      acceleration_magnitude_g: sample.motion.accelerationMagnitude, gyroscope_magnitude_dps: sample.motion.gyroscopeMagnitude,
      jerk_energy: sample.motion.jerkEnergy, orientation_change: sample.motion.orientationChange, smoothness: sample.motion.smoothness,
      gesture_duration_ms: sample.motion.durationMs, lift_duration_ms: sample.motion.liftDurationMs,
      hold_duration_ms: sample.motion.holdDurationMs, return_duration_ms: sample.motion.returnDurationMs, gesture_interval_ms: sample.motion.intervalMs,
      smoke_available: sample.sensors.smoke.available, smoke_quality: sample.sensors.smoke.quality, smoke_reason: sample.sensors.smoke.reason,
      mq2_raw_adc: sample.raw.smoke.raw, mq2_smoothed_adc: sample.smoke.smoothed, mq2_baseline_adc: sample.smoke.baseline,
      mq2_delta_adc: sample.smoke.delta, mq2_relative_change: sample.smoke.relative, smoke_score: sample.scores.smoke, smoke_state: sample.smoke.state,
      heart_available: sample.sensors.heart.available, heart_quality: sample.sensors.heart.quality, heart_reason: sample.sensors.heart.reason,
      heart_ir: sample.raw.heart.ir, finger_detected: sample.raw.heart.fingerDetected,
      heart_bpm: sample.sensors.heart.available ? sample.heart.bpm : null,
      heart_bpm_average: sample.sensors.heart.available ? sample.raw.heart.bpmAvg : null,
      heart_baseline_bpm: sample.heart.baselineBpm, heart_delta_bpm: sample.heart.deltaBpm, heart_score: sample.scores.heart,
      gps_available: sample.sensors.location.available, gps_fix_valid: sample.raw.gps.valid, gps_quality: sample.sensors.location.quality,
      gps_reason: sample.sensors.location.reason, gps_satellites: sample.raw.gps.satellites,
      gps_hdop: sample.raw.gps.hdop, gps_fix_age_ms: sample.raw.gps.fixAgeMs,
      gps_score: sample.scores.location, confirmed_nearby_events: sample.location.confirmedNearby,
      configured_motion_weight: sample.configuredWeights.motion, configured_smoke_weight: sample.configuredWeights.smoke,
      configured_heart_weight: sample.configuredWeights.heart, configured_gps_weight: sample.configuredWeights.location,
      effective_motion_weight: sample.effectiveWeights.motion, effective_smoke_weight: sample.effectiveWeights.smoke,
      effective_heart_weight: sample.effectiveWeights.heart, effective_gps_weight: sample.effectiveWeights.location,
      contribution_motion: sample.contributions.motion.contribution, contribution_smoke: sample.contributions.smoke.contribution,
      contribution_heart: sample.contributions.heart.contribution, contribution_gps: sample.contributions.location.contribution,
      evidence_score: sample.probability, confidence_quality: sample.confidence, prediction_reason: sample.predictionReason,
      event_state: sample.eventState, candidate_event_id: sample.candidateEvent?.id ?? '',
      window_label_smoked: '',
    };
    if (this.includeGpsCoordinates) {
      values.gps_latitude = sample.raw.gps.valid ? sample.raw.gps.latitude : null;
      values.gps_longitude = sample.raw.gps.valid ? sample.raw.gps.longitude : null;
    }
    const columns = this.includeGpsCoordinates ? [...BASE_COLUMNS.slice(0, 58), 'gps_latitude', 'gps_longitude', ...BASE_COLUMNS.slice(58)] : BASE_COLUMNS;
    const line = `${columns.map((name) => csv(values[name])).join(',')}\n`;
    writeSync(window.fd, line);
    window.info.rows++;
    window.info.bytes += Buffer.byteLength(line);
  }

  stop(now = Date.now()) {
    if (!this.active) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.advance(now);
    if (this.current) this.finalize(now, false);
    this.active = false;
  }

  listCompleted(): CsvWindowInfo[] {
    mkdirSync(this.directory, { recursive: true });
    return readdirSync(this.directory)
      .filter((name) => name.endsWith('.meta.json'))
      .map((name) => {
        try { return JSON.parse(readFileSync(join(this.directory, name), 'utf8')) as CsvWindowInfo; }
        catch { return null; }
      })
      .filter((item): item is CsvWindowInfo => !!item && item.complete && item.filename.endsWith('.csv') && existsSync(join(this.directory, item.filename)))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  completedFile(filename: string) {
    if (basename(filename) !== filename) return null;
    const item = this.listCompleted().find((window) => window.filename === filename);
    return item ? { info: item, path: join(this.directory, item.filename) } : null;
  }

  markDelivery(filename: string, status: CsvWindowInfo['deliveryStatus'], error?: string) {
    const file = this.completedFile(filename);
    if (!file) return;
    const next = { ...file.info, deliveryStatus: status, ...(error ? { deliveryError: error } : { deliveryError: undefined }) };
    this.writeMetadata(next);
  }

  private advance(now: number) {
    while (this.current && now >= this.current.endMs) {
      const boundary = this.current.endMs;
      this.finalize(boundary, true);
      if (this.active) this.openWindow(boundary);
    }
  }

  private openWindow(startMs: number) {
    const windowId = `live_${fileTime(startMs)}_${++this.serial}`;
    const filename = `${windowId}.csv`;
    const partPath = join(this.directory, `${filename}.part`);
    const finalPath = join(this.directory, filename);
    const metaPath = join(this.directory, `${windowId}.meta.json`);
    const fd = openSync(partPath, 'wx');
    const columns = this.includeGpsCoordinates ? [...BASE_COLUMNS.slice(0, 58), 'gps_latitude', 'gps_longitude', ...BASE_COLUMNS.slice(58)] : BASE_COLUMNS;
    const header = `${columns.join(',')}\n`;
    writeSync(fd, header);
    this.current = {
      info: { filename, windowId, startedAt: iso(startMs), endedAt: iso(startMs + this.windowMs), rows: 0, bytes: Buffer.byteLength(header), complete: false, gpsCoordinatesIncluded: this.includeGpsCoordinates, deliveryStatus: process.env.CSV_PUSH_URL ? 'pending' : 'local' },
      startMs, endMs: startMs + this.windowMs, partPath, finalPath, metaPath, fd,
    };
  }

  private finalize(endMs: number, complete: boolean) {
    const window = this.current;
    if (!window) return;
    closeSync(window.fd);
    const filename = complete ? window.info.filename : window.info.filename.replace(/\.csv$/, '.partial.csv');
    const destination = complete ? window.finalPath : join(this.directory, filename);
    renameSync(window.partPath, destination);
    const info: CsvWindowInfo = { ...window.info, filename, endedAt: iso(endMs), complete, bytes: statSync(destination).size };
    const metaPath = complete ? window.metaPath : join(this.directory, `${window.info.windowId}.partial.meta.json`);
    this.writeMetadata(info, metaPath);
    this.current = null;
    if (complete) {
      // Let the push client synchronously read the new window before older files
      // are pruned. Only the newest completed window is retained locally.
      this.completedHandler?.(info, destination);
      this.pruneOlderCompleted();
      this.pruneAbandonedPartials();
    }
  }

  private pruneOlderCompleted() {
    const completed = this.listCompleted();
    for (const obsolete of completed.slice(0, -1)) {
      const csvPath = join(this.directory, obsolete.filename);
      const metadataPath = join(this.directory, `${obsolete.windowId}.meta.json`);
      try { if (existsSync(csvPath)) unlinkSync(csvPath); } catch { /* retry on the next rotation */ }
      try { if (existsSync(metadataPath)) unlinkSync(metadataPath); } catch { /* retry on the next rotation */ }
    }
  }

  private pruneAbandonedPartials() {
    for (const name of readdirSync(this.directory)) {
      if (!name.endsWith('.partial.csv') && !name.endsWith('.partial.meta.json') && !name.endsWith('.csv.part')) continue;
      try { unlinkSync(join(this.directory, name)); } catch { /* retry on the next rotation */ }
    }
  }

  private writeMetadata(info: CsvWindowInfo, path = join(this.directory, `${info.windowId}.meta.json`)) {
    const temp = `${path}.tmp`;
    writeFileSync(temp, JSON.stringify(info, null, 2));
    renameSync(temp, path);
  }

  private schedule() {
    if (!this.active || !this.current) return;
    this.timer = setTimeout(() => {
      this.advance(Date.now());
      this.schedule();
    }, Math.max(1, this.current.endMs - Date.now()));
  }
}
