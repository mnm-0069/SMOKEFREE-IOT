import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type LastKnownGpsFix = { latitude: number; longitude: number; fixAt: string; fixAgeMsAtFix?: number; satellites?: number; hdop?: number; fixQuality?: number };

export class LastKnownGpsStore {
  private current: LastKnownGpsFix | null = null;
  private lastWriteAt = 0;
  constructor(private readonly filePath: string) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<LastKnownGpsFix>;
      if (Number.isFinite(parsed.latitude) && Number.isFinite(parsed.longitude) && typeof parsed.fixAt === 'string' && Number.isFinite(Date.parse(parsed.fixAt))) this.current = parsed as LastKnownGpsFix;
    } catch { /* First run or a missing location file. */ }
  }
  get() { return this.current; }
  update(fix: LastKnownGpsFix) {
    this.current = fix;
    const now = Date.now();
    if (now - this.lastWriteAt < 5000) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    writeFileSync(tempPath, JSON.stringify(fix, null, 2));
    renameSync(tempPath, this.filePath);
    this.lastWriteAt = now;
  }
}

export type HighScoreLocationEvent = {
  id: string;
  startedAt: string;
  lastSeenAt: string;
  endedAt: string | null;
  threshold: number;
  peakScore: number;
  peakConfidence: number;
  sampleCount: number;
  latitude: number | null;
  longitude: number | null;
  gpsFixAt: string | null;
  gpsAgeMs: number | null;
  gpsIsStale: boolean;
  mode: 'live';
  interpretation: 'HEURISTIC_HIGH_SCORE';
};

export class HighScoreEventStore {
  private events = new Map<string, HighScoreLocationEvent>();
  constructor(private readonly filePath: string, readonly threshold = 70) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed)) for (const item of parsed) {
        if (item && typeof item === 'object' && typeof item.id === 'string' && item.mode === 'live') this.events.set(item.id, item as HighScoreLocationEvent);
      }
    } catch { /* First run or an unreadable prior file starts with an empty local history. */ }
  }
  list() { return [...this.events.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)); }
  save(event: HighScoreLocationEvent) {
    this.events.set(event.id, event);
    const newest = this.list().slice(0, 5000);
    this.events = new Map(newest.map((item) => [item.id, item]));
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    writeFileSync(tempPath, JSON.stringify(newest, null, 2));
    renameSync(tempPath, this.filePath);
  }
}

type TrackerInput = {
  timestamp: string;
  mode: 'live' | 'demo';
  score: number | null;
  confidence: number;
  location: { latitude: number; longitude: number } | null;
  gpsFixAt: string | null;
  gpsAgeMs: number | null;
};

/** Saves one local location record per sustained live high-score episode, not per packet. */
export class HighScoreEpisodeTracker {
  private aboveSince: number | null = null;
  private active: HighScoreLocationEvent | null = null;
  private lastSavedAt = 0;
  private readonly dwellMs = Math.max(0, Number(process.env.HIGH_SCORE_DWELL_MS) || 3000);
  private readonly resetBelow: number;
  constructor(private readonly store: HighScoreEventStore) {
    this.resetBelow = Math.min(store.threshold, Math.max(0, Number(process.env.HIGH_SCORE_RESET_BELOW) || 60));
  }

  historicalLocations() {
    return this.store.list()
      // The dashboard intentionally evaluates the saved last-known coordinate
      // against all recorded episode locations, including episodes tagged stale.
      .filter((event) => event.latitude !== null && event.longitude !== null)
      .map((event) => ({ timestamp: event.startedAt, latitude: event.latitude!, longitude: event.longitude!,
        confidence: event.peakScore, mode: event.mode as 'live', reviewStatus: 'high-score' }));
  }

  update(input: TrackerInput) {
    const now = Date.parse(input.timestamp);
    if (input.mode !== 'live' || input.score === null) { this.finish(input.timestamp); this.aboveSince = null; return; }
    if (input.score < this.store.threshold) {
      if (this.active && input.score >= this.resetBelow) this.updateActive(input, now);
      else { this.finish(input.timestamp); this.aboveSince = null; }
      return;
    }
    this.aboveSince ??= now;
    if (!this.active && now - this.aboveSince < this.dwellMs) return;
    if (!this.active) {
      const start = new Date(this.aboveSince).toISOString();
      this.active = {
        id: `hot-${this.aboveSince}`, startedAt: start, lastSeenAt: input.timestamp, endedAt: null,
        threshold: this.store.threshold, peakScore: input.score, peakConfidence: input.confidence, sampleCount: 0,
        latitude: null, longitude: null, gpsFixAt: null, gpsAgeMs: null, gpsIsStale: true,
        mode: 'live', interpretation: 'HEURISTIC_HIGH_SCORE',
      };
    }
    this.updateActive(input, now);
  }

  finish(timestamp = new Date().toISOString()) {
    if (!this.active) return;
    this.active.endedAt = timestamp;
    this.active.lastSeenAt = timestamp;
    this.store.save(this.active);
    this.active = null;
    this.lastSavedAt = Date.now();
  }

  private updateActive(input: TrackerInput, now: number) {
    const event = this.active;
    if (!event) return;
    event.lastSeenAt = input.timestamp;
    event.sampleCount++;
    if (input.location) {
      event.latitude = input.location.latitude; event.longitude = input.location.longitude;
      event.gpsFixAt = input.gpsFixAt; event.gpsAgeMs = input.gpsAgeMs;
      event.gpsIsStale = input.gpsAgeMs === null || input.gpsAgeMs > 30_000;
    }
    if ((input.score ?? 0) > event.peakScore) {
      event.peakScore = input.score!;
      event.peakConfidence = input.confidence;
    }
    if (now - this.lastSavedAt >= 5000) { this.store.save(event); this.lastSavedAt = now; }
  }
}
