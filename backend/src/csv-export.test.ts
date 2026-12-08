import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ProcessedTelemetry } from './types.js';
import { TelemetryCsvExporter } from './export.js';
import { CsvPushClient } from './csv-push.js';

function telemetry(at: number, mode: 'live' | 'demo' = 'live'): ProcessedTelemetry {
  return {
    type: 'telemetry', schemaVersion: 2, mode, receivedAt: new Date(at).toISOString(), deviceTimestampMs: at,
    raw: { schemaVersion: 2, seq: Math.floor(at / 40), timestampMs: at,
      motion: { ax: 0.1, ay: -0.2, az: 1, gx: 2, gy: 3, gz: 4 },
      heart: { ir: 42000, bpm: 80, bpmAvg: 79, fingerDetected: true, quality: 90 },
      smoke: { raw: 512, quality: 88 },
      gps: { valid: false, satellites: 0, hdop: 99.99, fixAgeMs: 99999, fixQuality: 0 },
      buzzer: { state: false }, sensorStatus: { motionInitialized: true, heartInitialized: true, smokeInitialized: true } },
    sensors: {
      motion: { available: true, quality: 95, reason: null, freshnessMs: 0, included: true, value: 1.02 },
      smoke: { available: false, quality: 0, reason: 'BASELINE_CALIBRATING', freshnessMs: 0, included: false, value: 512 },
      heart: { available: false, quality: 0, reason: 'NO_FINGER_SIGNAL', freshnessMs: 0, included: false, value: null },
      location: { available: false, quality: 0, reason: 'NO_GPS_FIX', freshnessMs: 99999, included: false, value: null },
    },
    scores: { motion: 24, smoke: null, heart: null, location: null },
    configuredWeights: { motion: 45, smoke: 30, heart: 15, location: 10 },
    effectiveWeights: { motion: 100, smoke: 0, heart: 0, location: 0 },
    contributions: {
      motion: { score: 24, configuredWeight: 45, effectiveWeight: 100, contribution: 24, included: true, reason: null },
      smoke: { score: null, configuredWeight: 30, effectiveWeight: 0, contribution: null, included: false, reason: 'BASELINE_CALIBRATING' },
      heart: { score: null, configuredWeight: 15, effectiveWeight: 0, contribution: null, included: false, reason: 'NO_FINGER_SIGNAL' },
      location: { score: null, configuredWeight: 10, effectiveWeight: 0, contribution: null, included: false, reason: 'NO_GPS_FIX' },
    },
    probability: 24, confidence: 95, coverage: { active: 1, total: 4 }, predictionReason: null,
    eventState: 'NORMAL', candidateEvent: null, alert: 'OFF',
    smoke: { raw: 512, smoothed: null, baseline: null, delta: null, relative: null, score: null, state: 'CALIBRATING', quality: 0, reason: 'BASELINE_CALIBRATING' },
    heart: { bpm: null, baselineBpm: null, deltaBpm: null, score: null, quality: 0, calibrated: false, reason: 'NO_FINGER_SIGNAL' },
    location: { score: null, reason: 'NO_GPS_FIX', fixAgeMs: 99999, lastKnown: null, confirmedNearby: 0 },
    motion: { state: 'IDLE', currentGestureScore: 0, score: 24, patternSimilarity: 0, repetition: 0, temporalConsistency: 0, gestureCount: 0, durationMs: 0, liftDurationMs: 0, approachDurationMs: 0, holdDurationMs: 0, returnDurationMs: 0, peakDynamicAcceleration: 0, peakGyroscope: 0, accelerationEnergy: 0, gyroscopeEnergy: 0, jerkEnergy: 0, orientationChange: 0, smoothness: 0, intervalMs: null, intervalVarianceMs: null, dynamicAcceleration: 0, accelerationMagnitude: 1.02, gyroscopeMagnitude: 5 },
    diagnostics: [],
  } as ProcessedTelemetry;
}

const tempDirectory = () => mkdtempSync(join(tmpdir(), 'wristband-csv-'));

test('CSV exporter writes complete five-minute-shaped windows, blanks unavailable values, and ignores demo telemetry', () => {
  const directory = tempDirectory();
  const exporter = new TelemetryCsvExporter({ directory, windowMs: 1000 });
  try {
    const start = Date.now() + 5000;
    exporter.start(start);
    exporter.append(telemetry(start));
    exporter.append(telemetry(start + 500, 'demo'));
    exporter.append(telemetry(start + 1000));
    const windows = exporter.listCompleted();
    assert.equal(windows.length, 1);
    assert.equal(windows[0]!.rows, 1);
    const csv = readFileSync(join(directory, windows[0]!.filename), 'utf8').trim().split('\n');
    const headers = csv[0]!.split(',');
    const values = csv[1]!.split(',');
    assert.equal(headers.length, values.length);
    assert.equal(values[headers.indexOf('sequence')], String(Math.floor(start / 40)));
    assert.equal(values[headers.indexOf('mode')], 'live');
    assert.equal(values[headers.indexOf('heart_available')], 'false');
    assert.equal(values[headers.indexOf('heart_bpm')], '');
    assert.equal(values[headers.indexOf('gps_available')], 'false');
    assert.equal(values[headers.indexOf('gps_latitude')], undefined);
    assert.equal(values[headers.indexOf('window_label_smoked')], '');
    exporter.stop(start + 1500);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('CSV exporter keeps only the newest completed local window', () => {
  const directory = tempDirectory();
  const exporter = new TelemetryCsvExporter({ directory, windowMs: 1000 });
  const start = Date.now() + 5000;
  try {
    exporter.start(start);
    exporter.append(telemetry(start));
    exporter.append(telemetry(start + 1000));
    exporter.append(telemetry(start + 2000));

    const completed = exporter.listCompleted();
    assert.equal(completed.length, 1);
    assert.equal(readdirSync(directory).filter((name) => name.endsWith('.csv')).length, 1);
    assert.equal(readdirSync(directory).filter((name) => name.endsWith('.meta.json')).length, 1);
    assert.equal(completed[0]!.rows, 1);
  } finally {
    exporter.stop(start + 2500);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CSV upload sends completed windows with bearer authentication', async () => {
  const directory = tempDirectory();
  let resolveReceived!: (value: { filename: string; body: string }) => void;
  let resolveDelivered!: () => void;
  const delivered = new Promise<void>((resolve) => { resolveDelivered = resolve; });
  const received = new Promise<{ filename: string; body: string }>((resolve) => { resolveReceived = resolve; });
  const receiver = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-secret-token');
    const filename = req.headers['x-file-name'] as string;
    let body = '';
    req.setEncoding('utf8'); req.on('data', (part) => body += part);
    req.on('end', () => { resolveReceived({ filename, body }); res.writeHead(201).end('{"ok":true}'); });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const port = (receiver.address() as AddressInfo).port;
  let client!: CsvPushClient;
  const exporter = new TelemetryCsvExporter({ directory, windowMs: 1000, onCompleted: (info, path) => client.enqueue(info, path) });
  client = new CsvPushClient(`http://127.0.0.1:${port}/ingest`, 'test-secret-token', exporter, (message) => { if (message.startsWith('CSV delivered')) resolveDelivered(); });
  const start = Date.now() + 5000;
  try {
    exporter.start(start);
    exporter.append(telemetry(start));
    exporter.append(telemetry(start + 1000));
    const result = await Promise.race([received, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('CSV receiver did not receive a window')), 3000))]);
    assert.match(result.filename, /^live_.*\.csv$/);
    assert.match(result.body, /sample_time_utc/);
    assert.match(result.body, /window_label_smoked/);
    await Promise.race([delivered, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('CSV delivery did not complete')), 3000))]);
    assert.equal(exporter.listCompleted()[0]?.deliveryStatus, 'delivered');
  } finally {
    exporter.stop(start + 1100);
    receiver.closeAllConnections();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
