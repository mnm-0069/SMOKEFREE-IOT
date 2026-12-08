import type { RawTelemetry } from './types.js';
import { parseTelemetry } from './telemetry.js';

export const DEMO_SCENARIOS = [
  { id: 'normal', label: 'Normal / resting' }, { id: 'walking', label: 'Walking' }, { id: 'drinking', label: 'Drinking' },
  { id: 'eating', label: 'Eating' }, { id: 'phone', label: 'Phone use' }, { id: 'random', label: 'Random wrist movement' },
  { id: 'smoking-like', label: 'Smoking-like repeated gesture' }, { id: 'gas-spike', label: 'MQ-2 environmental spike' },
  { id: 'gps-unavailable', label: 'GPS unavailable' }, { id: 'no-finger', label: 'Heart without finger contact' },
  { id: 'degraded', label: 'Combined sensor degradation' },
] as const;
export type DemoScenario = (typeof DEMO_SCENARIOS)[number]['id'];
const validScenarios = new Set<string>(DEMO_SCENARIOS.map((x) => x.id));
export function isDemoScenario(value: unknown): value is DemoScenario { return typeof value === 'string' && validScenarios.has(value); }
export function makeDemoTelemetry(seq: number, timestampMs: number, scenario: DemoScenario): RawTelemetry {
  const t = timestampMs / 1000;
  const wave = (frequency: number, phase = 0) => Math.sin(t * frequency + phase);
  let lift = 0, gyroPulse = 0;
  if (scenario === 'smoking-like') {
    const phase = (t % 3.8 + 3.8) % 3.8;
    if (phase < 1.2) { lift = Math.max(0, Math.sin(Math.PI * phase / 1.2)); gyroPulse = Math.max(0, Math.sin(Math.PI * phase / 1.2)); }
  } else if (scenario === 'drinking') {
    const phase = (t % 7 + 7) % 7;
    if (phase > 1 && phase < 2.4) { lift = Math.max(0, Math.sin(Math.PI * (phase - 1) / 1.4)); gyroPulse = lift; }
  } else if (scenario === 'eating') {
    const phase = (t % 2.4 + 2.4) % 2.4;
    lift = phase < 0.55 ? Math.max(0, Math.sin(Math.PI * phase / 0.55)) * 0.42 : 0;
    gyroPulse = lift * 0.75;
  } else if (scenario === 'walking') {
    lift = Math.max(0, wave(9)) * 0.23 + Math.max(0, wave(9, 1.9)) * 0.2;
    gyroPulse = lift * 0.7;
  } else if (scenario === 'phone') {
    lift = 0.09 + Math.abs(wave(11)) * 0.08;
    gyroPulse = Math.abs(wave(11, 1.4)) * 22;
  } else if (scenario === 'random') {
    lift = Math.abs(wave(14, 1.2)) * 0.23 + Math.abs(wave(5.7, 2)) * 0.2;
    gyroPulse = Math.abs(wave(8.3)) * 55;
  }
  const base = scenario === 'degraded' ? 0 : 1;
  const motion = {
    ax: base ? 0.025 + 0.025 * wave(1.7) + lift * 0.75 : 0,
    ay: base ? 0.018 + 0.03 * wave(1.2, 2) + lift * 0.42 : 0,
    az: base ? 1 + 0.02 * wave(1.1, 0.7) + lift * 0.15 : 0,
    gx: base ? 2 + 5 * wave(1.3) + gyroPulse * 0.82 : 0,
    gy: base ? 1 + 4 * wave(1.6, 1.3) + gyroPulse * 0.44 : 0,
    gz: base ? 1 + 3 * wave(0.8, 2) + gyroPulse * 0.2 : 0,
  };
  const noFinger = scenario === 'no-finger' || scenario === 'degraded';
  const gas = scenario === 'gas-spike' ? (t % 18 > 8 && t % 18 < 13 ? 260 : 0) : scenario === 'smoking-like' && t % 19 > 10 && t % 19 < 14 ? 160 : 0;
  const noGps = scenario === 'gps-unavailable' || scenario === 'degraded';
  const raw = {
    schemaVersion: 2, seq, timestampMs,
    motion,
    heart: { ir: noFinger ? 1200 : 22000 + Math.round(500 * wave(0.3)), bpm: noFinger ? 0 : Math.round(74 + 2 * wave(0.2)), bpmAvg: noFinger ? 0 : Math.round(74 + 2 * wave(0.2)), fingerDetected: !noFinger, quality: noFinger ? 4 : 94 },
    smoke: { raw: 420 + Math.round(3 * wave(2.1)) + gas, quality: 92 },
    gps: { valid: !noGps, ...(noGps ? {} : { latitude: 30.706735 + wave(0.02) * 0.00008, longitude: 76.754538 + wave(0.02, 1) * 0.00008, altitude: 323.9 }), satellites: noGps ? 0 : 7, hdop: noGps ? 99.99 : 1.45, fixAgeMs: noGps ? 99999 : 0, fixQuality: noGps ? 0 : 1 },
    buzzer: { state: false },
    sensorStatus: { motionInitialized: scenario !== 'degraded', heartInitialized: scenario !== 'degraded', smokeInitialized: scenario !== 'degraded' },
  };
  return parseTelemetry(JSON.stringify(raw));
}
