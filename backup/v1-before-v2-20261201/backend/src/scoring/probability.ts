import { SENSOR_KEYS, type ComponentScores, type Prediction, type SensorHealthMap, type SensorKey, type Weights } from '../types.js';

export const defaultWeights: Weights = { motion: 45, smoke: 30, heart: 15, location: 10 };
const emptyWeights = (): Weights => ({ motion: 0, smoke: 0, heart: 0, location: 0 });

/** Largest-remainder allocation in hundredths ensures excluded sensors stay at 0 and totals exactly 100. */
export function normalizeWeights(configured: Weights, available: Record<SensorKey, boolean>): Weights {
  const result = emptyWeights();
  const active = SENSOR_KEYS.filter((key) => available[key] && configured[key] > 0);
  const sum = active.reduce((total, key) => total + configured[key], 0);
  if (sum <= 0) return result;
  const shares = active.map((key) => {
    const exact = configured[key] / sum * 10000;
    return { key, units: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });
  let remaining = 10000 - shares.reduce((total, share) => total + share.units, 0);
  for (const share of [...shares].sort((a, b) => b.remainder - a.remainder)) {
    if (remaining <= 0) break;
    share.units += 1;
    remaining -= 1;
  }
  for (const share of shares) result[share.key] = share.units / 100;
  return result;
}

export function scoreProbability(scores: ComponentScores, sensors: SensorHealthMap, configured: Weights): Prediction {
  const available = Object.fromEntries(SENSOR_KEYS.map((key) => [key, sensors[key].available && scores[key] !== null])) as Record<SensorKey, boolean>;
  const effectiveWeights = normalizeWeights(configured, available);
  const effectiveTotal = SENSOR_KEYS.reduce((sum, key) => sum + effectiveWeights[key], 0);
  const contributions = Object.fromEntries(SENSOR_KEYS.map((key) => {
    const included = available[key] && effectiveWeights[key] > 0;
    return [key, {
      score: scores[key], configuredWeight: configured[key], effectiveWeight: effectiveWeights[key],
      contribution: included ? (scores[key]! * effectiveWeights[key]) / 100 : null,
      included,
      reason: included ? null : sensors[key].reason ?? (configured[key] === 0 ? 'ZERO_CONFIGURED_WEIGHT' : 'SENSOR_UNAVAILABLE'),
    }];
  })) as Prediction['contributions'];
  if (!effectiveTotal) return {
    available: false, probability: null,
    reason: SENSOR_KEYS.some((key) => available[key]) ? 'NO_ACTIVE_CONFIGURED_WEIGHT' : 'INSUFFICIENT_SENSOR_DATA',
    effectiveWeights, contributions,
  };
  const weighted = SENSOR_KEYS.reduce((sum, key) => sum + (contributions[key].contribution ?? 0), 0);
  return { available: true, probability: Math.round(Math.max(0, Math.min(100, weighted))), reason: null, effectiveWeights, contributions };
}
