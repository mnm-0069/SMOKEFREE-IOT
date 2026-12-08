import type { CandidateEvent, Mode, ProcessedTelemetry, SensorKey } from './types.js';
import type { ConfirmedLocationEvent } from './scoring/location.js';

export type ReviewStatus = CandidateEvent['reviewStatus'];
export class HistoryStore {
  private telemetry: ProcessedTelemetry[] = [];
  private events = new Map<string, CandidateEvent>();
  addTelemetry(item: ProcessedTelemetry) { this.telemetry.unshift(item); this.telemetry = this.telemetry.slice(0, 5000); }
  upsertEvent(item: CandidateEvent) {
    const existing = this.events.get(item.id);
    const reviewStatus = existing && existing.reviewStatus !== 'candidate' ? existing.reviewStatus : item.reviewStatus;
    this.events.set(item.id, { ...existing, ...item, reviewStatus });
  }
  reviewEvent(id: string, reviewStatus: Exclude<ReviewStatus, 'candidate'>) {
    const event = this.events.get(id); if (!event) return null;
    const updated = { ...event, reviewStatus }; this.events.set(id, updated); return updated;
  }
  clearMode(mode: Mode) { for (const [id, event] of this.events) if (event.mode === mode) this.events.delete(id); this.telemetry = this.telemetry.filter((x) => x.mode !== mode); }
  getEvent(id: string) { return this.events.get(id) ?? null; }
  listTelemetry(since?: number, mode?: Mode) { return this.telemetry.filter((x) => (!since || Date.parse(x.receivedAt) >= since) && (!mode || x.mode === mode)); }
  listEvents(since?: number, mode?: Mode, reviewStatus?: ReviewStatus) {
    return [...this.events.values()].filter((x) => (!since || Date.parse(x.timestamp) >= since) && (!mode || x.mode === mode) && (!reviewStatus || x.reviewStatus === reviewStatus)).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  }
  confirmedLocations(mode: Mode): ConfirmedLocationEvent[] {
    return this.listEvents(undefined, mode, 'confirmed').filter((x): x is CandidateEvent & { latitude: number; longitude: number } => x.latitude !== null && x.longitude !== null)
      .map((x) => ({ timestamp: x.timestamp, latitude: x.latitude, longitude: x.longitude, confidence: x.confidence, mode: x.mode, reviewStatus: x.reviewStatus }));
  }
}

export class EventDetector {
  private elevatedSince: number | null = null;
  private cooldownUntil = 0;
  private candidate: CandidateEvent | null = null;
  update(input: { timestamp: string; mode: Mode; probability: number | null; confidence: number; activeSensors: SensorKey[]; scores: ProcessedTelemetry['scores']; effectiveWeights: ProcessedTelemetry['effectiveWeights']; motion: ProcessedTelemetry['motion']; latitude: number | null; longitude: number | null }, history: HistoryStore) {
    const now = Date.parse(input.timestamp), probability = input.probability;
    if (this.candidate && probability !== null && probability < 40) {
      history.upsertEvent({ ...this.candidate, endedAt: input.timestamp, state: 'COOLDOWN' }); this.candidate = null; this.elevatedSince = null; this.cooldownUntil = now + 30000;
    }
    if (now < this.cooldownUntil) return { state: 'COOLDOWN', candidate: this.candidate };
    if (probability === null) {
      if (this.candidate) { history.upsertEvent({ ...this.candidate, endedAt: input.timestamp, state: 'COOLDOWN' }); this.candidate = null; this.elevatedSince = null; this.cooldownUntil = now + 30000; }
      return { state: 'INSUFFICIENT SENSOR DATA', candidate: null };
    }
    const motionCandidate = input.motion.score >= 45 || input.motion.currentGestureScore >= 60;
    const independentSupport = (input.scores.smoke ?? 0) >= 25 || (input.scores.heart ?? 0) >= 30;
    const elevated = probability >= 58 && motionCandidate && independentSupport;
    if (!elevated) { this.elevatedSince = null; return { state: probability >= 50 ? 'ELEVATED EVIDENCE' : motionCandidate ? 'GESTURE CANDIDATE' : 'NORMAL', candidate: this.candidate }; }
    this.elevatedSince ??= now;
    if (now - this.elevatedSince < 2500) return { state: 'ANALYZING', candidate: this.candidate };
    const id = this.candidate?.id ?? `evt-${input.mode}-${now}`;
    const eventStart = this.candidate?.timestamp ?? new Date(this.elevatedSince).toISOString();
    const event: CandidateEvent = {
      id, timestamp: eventStart, endedAt: null,
      durationMs: Math.max(0, now - Date.parse(eventStart)),
      probability, confidence: input.confidence, activeSensors: input.activeSensors, scores: input.scores,
      effectiveWeights: input.effectiveWeights, latitude: input.latitude, longitude: input.longitude,
      mode: input.mode, reviewStatus: this.candidate?.reviewStatus ?? 'candidate', state: 'POTENTIAL EVENT',
    };
    this.candidate = event; history.upsertEvent(event);
    return { state: 'POTENTIAL EVENT', candidate: event };
  }
  reset() { this.elevatedSince = null; this.candidate = null; this.cooldownUntil = 0; }
}
