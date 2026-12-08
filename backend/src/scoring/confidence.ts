import { SENSOR_KEYS, type SensorHealthMap, type Weights } from '../types.js';

/** Confidence describes participating input quality and freshness; it is not model accuracy. */
export function scoreConfidence(sensors: SensorHealthMap, effectiveWeights: Weights, packetAgeMs: number): number {
  const weightTotal = SENSOR_KEYS.reduce((sum, key) => sum + effectiveWeights[key], 0);
  if (weightTotal <= 0) return 0;
  const quality = SENSOR_KEYS.reduce((sum, key) => sum + (sensors[key].available ? sensors[key].quality * effectiveWeights[key] : 0), 0) / weightTotal;
  const freshness = packetAgeMs <= 1000 ? 1 : Math.max(0, 1 - (packetAgeMs - 1000) / 5000);
  return Math.round(Math.max(0, Math.min(100, quality * freshness)));
}
