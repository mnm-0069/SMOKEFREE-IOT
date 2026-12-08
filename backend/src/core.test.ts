import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawTelemetry, SensorHealthMap, SensorKey, Weights } from './types.js';
import { defaultWeights, normalizeWeights, scoreProbability } from './scoring/probability.js';
import { LocationScorer, validateGps } from './scoring/location.js';
import { HeartScorer } from './scoring/heart.js';
import { SmokeScorer } from './scoring/smoke.js';
import { MotionScorer } from './scoring/motion.js';
import { HistoryStore } from './history.js';
import { TelemetryEngine, parseTelemetry } from './telemetry.js';
import { HighScoreEpisodeTracker, HighScoreEventStore, LastKnownGpsStore } from './high-score.js';

const healthy = (overrides: Partial<Record<SensorKey, Partial<SensorHealthMap[SensorKey]>>> = {}): SensorHealthMap => Object.fromEntries(
  (['motion', 'smoke', 'heart', 'location'] as SensorKey[]).map((key) => [key, { available: true, quality: 90, reason: null, freshnessMs: 0, included: false, value: 50, ...overrides[key] }]),
) as SensorHealthMap;
const weights: Weights = { ...defaultWeights };
function unavailable(...keys: SensorKey[]) { return Object.fromEntries((['motion', 'smoke', 'heart', 'location'] as SensorKey[]).map((key) => [key, !keys.includes(key)])) as Record<SensorKey, boolean>; }
const gps = (overrides: Partial<RawTelemetry['gps']> = {}): RawTelemetry['gps'] => ({ valid: true, latitude: 30.7, longitude: 76.75, altitude: 320, satellites: 7, hdop: 1.4, fixAgeMs: 0, fixQuality: 1, ...overrides });
const raw = (overrides: Partial<RawTelemetry> = {}): RawTelemetry => ({ schemaVersion: 2, seq: 1, timestampMs: 1000, motion: { ax: 0, ay: 0, az: 1, gx: 0, gy: 0, gz: 0 }, heart: { ir: 20000, bpm: 75, bpmAvg: 75, fingerDetected: true, quality: 90 }, smoke: { raw: 420, quality: 90 }, gps: gps(), buzzer: { state: false }, sensorStatus: { motionInitialized: true, heartInitialized: true, smokeInitialized: true }, ...overrides });

test('weight normalization excludes every unavailable sensor and exactly sums to 100', () => {
  const cases: [string, SensorKey[], Weights][] = [
    ['all active', [], { motion: 45, smoke: 30, heart: 15, location: 10 }],
    ['GPS unavailable', ['location'], { motion: 50, smoke: 33.33, heart: 16.67, location: 0 }],
    ['heart unavailable', ['heart'], { motion: 52.94, smoke: 35.29, heart: 0, location: 11.77 }],
    ['GPS and heart unavailable', ['heart', 'location'], { motion: 60, smoke: 40, heart: 0, location: 0 }],
    ['MQ unavailable', ['smoke'], { motion: 64.29, smoke: 0, heart: 21.43, location: 14.28 }],
    ['motion unavailable', ['motion'], { motion: 0, smoke: 54.55, heart: 27.27, location: 18.18 }],
    ['all unavailable', ['motion', 'smoke', 'heart', 'location'], { motion: 0, smoke: 0, heart: 0, location: 0 }],
  ];
  for (const [name, excluded, expected] of cases) {
    const actual = normalizeWeights(weights, unavailable(...excluded));
    assert.deepEqual(actual, expected, name);
    if (excluded.length < 4) assert.ok(Math.abs(Object.values(actual).reduce((a, b) => a + b, 0) - 100) < 1e-9, name);
    for (const key of excluded) assert.equal(actual[key], 0, name);
  }
  assert.deepEqual(normalizeWeights({ motion: 0, smoke: 0, heart: 0, location: 100 }, unavailable('location')), { motion: 0, smoke: 0, heart: 0, location: 0 });
});

test('probability uses active scores only and missing inputs do not act as negative evidence', () => {
  const scores = { motion: 80, smoke: 60, heart: 20, location: null };
  const health = healthy({ location: { available: false, quality: 0, reason: 'NO_GPS_FIX', value: null } });
  const result = scoreProbability(scores, health, weights);
  assert.equal(result.probability, 63);
  assert.equal(result.effectiveWeights.location, 0);
  assert.equal(result.contributions.location.contribution, null);
  const noInputs = scoreProbability({ motion: null, smoke: null, heart: null, location: null }, healthy(Object.fromEntries((['motion','smoke','heart','location'] as SensorKey[]).map((k) => [k, { available: false, quality: 0, reason: 'MISSING' }])) as any), weights);
  assert.equal(noInputs.probability, null);
  assert.equal(noInputs.reason, 'INSUFFICIENT_SENSOR_DATA');
  const allZero = scoreProbability({ motion: 80, smoke: 20, heart: null, location: null }, healthy({ motion: {}, smoke: {}, heart: { available: false, quality: 0, reason: 'NO_FINGER_SIGNAL' }, location: { available: false, quality: 0, reason: 'NO_GPS_FIX' } }), { motion: 0, smoke: 0, heart: 100, location: 0 });
  assert.equal(allZero.probability, null); assert.equal(allZero.reason, 'NO_ACTIVE_CONFIGURED_WEIGHT');
});

test('GPS stale, invalid, poor-quality and 0,0 coordinates are unavailable', () => {
  assert.equal(validateGps(gps(), 1000).available, true);
  assert.equal(validateGps(gps({ fixAgeMs: 5001 }), 1000).reason, 'STALE_GPS_FIX');
  assert.equal(validateGps(gps({ satellites: 2 }), 1000).reason, 'POOR_GPS_QUALITY');
  assert.equal(validateGps(gps({ valid: false, fixQuality: 0 }), 1000).reason, 'NO_GPS_FIX');
  assert.equal(validateGps(gps({ latitude: 0, longitude: 0 }), 1000).reason, 'INVALID_GPS_COORDINATES');
});

test('location evidence requires confirmed eligible events and does not feed back candidates', () => {
  const scorer = new LocationScorer(125), fix = gps();
  const candidate = { timestamp: new Date(100000).toISOString(), latitude: fix.latitude!, longitude: fix.longitude!, confidence: 99, mode: 'live' as const, reviewStatus: 'candidate' };
  assert.equal(scorer.score(fix, [candidate], 'live', 100000).score, 0);
  assert.equal(scorer.score(fix, [{ ...candidate, reviewStatus: 'confirmed', mode: 'demo' }], 'live', 100000).score, 0);
  const confirmed = { ...candidate, reviewStatus: 'confirmed' };
  assert.ok((scorer.score(fix, [confirmed], 'live', 100000).score ?? 100) < 35);
  assert.equal(scorer.score(gps({ valid: false }), [confirmed], 'live', 100000).available, false);
});

test('heart requires finger, valid signal and stable personal baseline; motion discounts response', () => {
  const scorer = new HeartScorer();
  assert.equal(scorer.update({ ir: 1000, bpm: 0, bpmAvg: 0, fingerDetected: false, quality: 0 }, 0).reason, 'NO_FINGER_SIGNAL');
  assert.equal(scorer.update({ ir: 20000, bpm: 0, bpmAvg: 0, fingerDetected: true, quality: 90 }, 0).reason, 'INVALID_BPM');
  let result = scorer.update({ ir: 20000, bpm: 76, bpmAvg: 76, fingerDetected: true, quality: 90 }, 0);
  for (let i = 0; i < 25; i++) result = scorer.update({ ir: 20000, bpm: 76 + (i % 2), bpmAvg: 76 + (i % 2), fingerDetected: true, quality: 90 }, 0);
  assert.equal(result.calibrated, true); assert.ok((result.baselineBpm ?? 0) >= 76 && (result.baselineBpm ?? 0) <= 77);
  const small = scorer.update({ ir: 20000, bpm: 80, bpmAvg: 80, fingerDetected: true, quality: 90 }, 0);
  const highMotion = scorer.update({ ir: 20000, bpm: 110, bpmAvg: 110, fingerDetected: true, quality: 90 }, 0.8);
  scorer.reset(); assert.ok((highMotion.score ?? 0) < 100); assert.ok((small.score ?? 0) < (highMotion.score ?? 0));
  assert.equal(scorer.update({ ir: 1000, bpm: 0, bpmAvg: 0, fingerDetected: false, quality: 0 }, 0).available, false);
});

test('MQ-2 calibrates, smooths, holds its baseline during a spike and detects faults', () => {
  const scorer = new SmokeScorer(0, 5); let result = scorer.update(420, 0);
  for (let i = 1; i < 6; i++) result = scorer.update(420 + (i % 2), i * 40);
  assert.equal(result.state, 'ACTIVE'); const baseline = result.baseline;
  result = scorer.update(800, 300);
  for (let i = 0; i < 20; i++) result = scorer.update(800, 340 + i * 40);
  assert.ok((result.score ?? 0) > 0); assert.ok((result.baseline ?? 0) <= (baseline ?? 0) + 1);
  assert.equal(scorer.update(Number.NaN, 2000).state, 'FAULT');
});

test('motion sequence distinguishes inactivity and reports structured repeated gesture features', () => {
  const stationary = new MotionScorer(); let idle = emptyMotion();
  for (let i = 0; i < 100; i++) idle = stationary.update({ ax: 0, ay: 0, az: 1, gx: 0, gy: 0, gz: 0 }, i * 40);
  assert.equal(idle.score, 0);
  const repeated = new MotionScorer(); let output = emptyMotion();
  for (let i = 0; i < 1200; i++) {
    const t = i * 40 / 1000, phase = t % 3.6, lift = phase < 1.2 ? Math.max(0, Math.sin(Math.PI * phase / 1.2)) : 0;
    output = repeated.update({ ax: lift * 0.28, ay: lift * 0.18, az: 1, gx: lift * 155, gy: lift * 80, gz: lift * 35 }, i * 40);
  }
  assert.ok(output.gestureCount >= 3); assert.ok(output.currentGestureScore >= 0); assert.ok(output.intervalMs !== null);
  assert.ok(Number.isFinite(output.temporalConsistency));
  const afterReset = repeated.update({ ax: 0, ay: 0, az: 1, gx: 0, gy: 0, gz: 0 }, 50000);
  assert.equal(afterReset.gestureCount, 0);
});

test('motion handles walking, isolated lifts, irregular movement, sample gaps and resets without unbounded scores', () => {
  const run = (duration: number, sample: (i: number, t: number) => RawTelemetry['motion']) => {
    const scorer = new MotionScorer(); let out = emptyMotion();
    for (let i = 0; i < duration; i++) out = scorer.update(sample(i, i * 40 / 1000), i * 40);
    return { scorer, out };
  };
  const walking = run(600, (_i, t) => ({ ax: Math.sin(t * 6) * 0.14, ay: Math.sin(t * 6 + 1) * 0.11, az: 1 + Math.cos(t * 6) * 0.09, gx: Math.sin(t * 6) * 35, gy: 0, gz: 8 }));
  assert.ok(walking.out.score >= 0 && walking.out.score <= 100);
  const isolated = run(100, (_i, t) => { const phase = t - 0.4, lift = phase > 0 && phase < 1.2 ? Math.max(0, Math.sin(Math.PI * phase / 1.2)) : 0; return { ax: lift * 0.28, ay: lift * 0.18, az: 1, gx: lift * 155, gy: lift * 80, gz: 0 }; });
  assert.ok(isolated.out.gestureCount <= 1); assert.ok(isolated.out.score <= 1);
  const random = run(400, (i, t) => ({ ax: Math.sin(i * 2.4) * 0.23, ay: Math.cos(i * 1.7) * 0.19, az: 1 + Math.sin(i * 3.1) * 0.13, gx: Math.sin(i * 2.8) * 90, gy: Math.cos(i * 1.3) * 85, gz: Math.sin(i * 4.1) * 55 }));
  assert.ok(random.out.score >= 0 && random.out.score <= 100);
  const irregular = run(700, (i, t) => { const cycle = Math.floor(t / 3), phase = t % 3, length = [0.7, 1.8, 0.9, 1.5][cycle % 4]!, lift = phase < length ? Math.max(0, Math.sin(Math.PI * phase / length)) * ([0.18, 0.36, 0.22, 0.29][cycle % 4]!) : 0; return { ax: lift, ay: lift * 0.5, az: 1, gx: lift * 300, gy: lift * 80, gz: 0 }; });
  assert.ok(irregular.out.temporalConsistency >= 0 && irregular.out.temporalConsistency <= 100);
  const afterGap = irregular.scorer.update({ ax: 0, ay: 0, az: 1, gx: 0, gy: 0, gz: 0 }, 60000);
  assert.equal(afterGap.gestureCount, 0);
});

test('strict v2 parser rejects old packets, malformed values and accepts versioned telemetry', () => {
  assert.throws(() => parseTelemetry(JSON.stringify({ motion: {}, heart: {}, smoke: {}, gps: {} })), /schemaVersion/);
  assert.throws(() => parseTelemetry(JSON.stringify(raw({ motion: { ax: Number.NaN, ay: 0, az: 1, gx: 0, gy: 0, gz: 0 } }))), /Invalid motion.ax/);
  assert.equal(parseTelemetry(JSON.stringify(raw())).schemaVersion, 2);
});

test('end-to-end engine redistributes GPS and no-finger weights and logs telemetry separately from candidates', () => {
  const history = new HistoryStore(), engine = new TelemetryEngine(history);
  let output = engine.process(raw({ gps: gps({ valid: false, fixQuality: 0, satellites: 0, hdop: 99, fixAgeMs: 99999 }) }), 'live');
  assert.equal(output.sensors.location.available, false); assert.equal(output.effectiveWeights.location, 0);
  for (let i = 1; i <= 200; i++) output = engine.process(raw({ seq: i + 1, timestampMs: 1000 + i * 40, motion: { ax: Math.sin(i * 0.15) * 0.001, ay: 0, az: 1, gx: 0, gy: 0, gz: 0 }, gps: gps({ valid: false, fixQuality: 0, satellites: 0, hdop: 99, fixAgeMs: 99999 }), heart: { ir: 1000, bpm: 0, bpmAvg: 0, fingerDetected: false, quality: 0 } }), 'live');
  assert.equal(output.sensors.heart.available, false); assert.equal(output.effectiveWeights.heart, 0); assert.equal(output.effectiveWeights.location, 0);
  assert.equal(output.effectiveWeights.motion + output.effectiveWeights.smoke, 100);
  assert.equal(output.effectiveWeights.motion, 60); assert.equal(output.effectiveWeights.smoke, 40);
  assert.ok(output.probability === null || Number.isFinite(output.probability));
  assert.ok(history.listTelemetry().length > 0);
  assert.equal(history.confirmedLocations('live').length, 0);
});

test('live scoring compares the saved last-known location with nearby high-score history when GPS has no fix', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wristband-last-known-'));
  try {
    const lastKnownStore = new LastKnownGpsStore(join(directory, 'last-known.json'));
    lastKnownStore.update({ latitude: 30.7067, longitude: 76.7545, fixAt: new Date().toISOString(), satellites: 7, hdop: 1.3, fixQuality: 1 });
    const historyStore = new HighScoreEventStore(join(directory, 'high-scores.json'));
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    historyStore.save({ id: 'nearby-episode', startedAt, lastSeenAt: startedAt, endedAt: startedAt, threshold: 70,
      peakScore: 90, peakConfidence: 85, sampleCount: 100, latitude: 30.7067, longitude: 76.7545,
      gpsFixAt: startedAt, gpsAgeMs: 0, gpsIsStale: false, mode: 'live', interpretation: 'HEURISTIC_HIGH_SCORE' });
    historyStore.save({ id: 'stale-nearby-episode', startedAt, lastSeenAt: startedAt, endedAt: startedAt, threshold: 70,
      peakScore: 99, peakConfidence: 99, sampleCount: 100, latitude: 30.7067, longitude: 76.7545,
      gpsFixAt: startedAt, gpsAgeMs: 99999, gpsIsStale: true, mode: 'live', interpretation: 'HEURISTIC_HIGH_SCORE' });
    const tracker = new HighScoreEpisodeTracker(historyStore);
    assert.equal(tracker.historicalLocations().length, 2);
    const engine = new TelemetryEngine(new HistoryStore(), tracker, lastKnownStore);
    const output = engine.process(raw({ gps: gps({ valid: false, fixQuality: 0, satellites: 0, hdop: 99, fixAgeMs: 99999 }) }), 'live');
    assert.equal(output.sensors.location.available, true);
    assert.equal(output.sensors.location.reason, 'LAST_KNOWN_LOCATION');
    assert.ok((output.scores.location ?? 0) > 0);
    assert.ok(output.effectiveWeights.location > 0);
    assert.ok((output.contributions.location.contribution ?? 0) > 0);
    assert.equal(output.location.lastKnown?.latitude, 30.7067);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function emptyMotion() { return new MotionScorer().update({ ax: 0, ay: 0, az: 1, gx: 0, gy: 0, gz: 0 }, 0); }
