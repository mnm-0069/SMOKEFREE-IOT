export const SENSOR_KEYS = ['motion', 'smoke', 'heart', 'location'] as const;
export type SensorKey = (typeof SENSOR_KEYS)[number];
export type Weights = Record<SensorKey, number>;
export type Mode = 'live' | 'demo';
export type SensorHealth = {
  available: boolean;
  quality: number;
  reason: string | null;
  freshnessMs: number | null;
  included: boolean;
  value: number | null;
};
export type SensorHealthMap = Record<SensorKey, SensorHealth>;
export type RawTelemetry = {
  schemaVersion: 2;
  seq: number;
  timestampMs: number;
  motion: { ax: number; ay: number; az: number; gx: number; gy: number; gz: number };
  heart: { ir: number; bpm: number; bpmAvg: number; fingerDetected: boolean; quality: number };
  smoke: { raw: number; quality: number };
  gps: {
    valid: boolean; latitude?: number; longitude?: number; altitude?: number;
    satellites: number; hdop: number; fixAgeMs: number; fixQuality: number;
  };
  buzzer: { state: boolean };
  sensorStatus: { motionInitialized: boolean; heartInitialized: boolean; smokeInitialized: boolean };
};
export type MotionFeatures = {
  state: string; currentGestureScore: number; score: number; patternSimilarity: number;
  repetition: number; temporalConsistency: number; gestureCount: number; durationMs: number;
  liftDurationMs: number; approachDurationMs: number; holdDurationMs: number; returnDurationMs: number;
  peakDynamicAcceleration: number; peakGyroscope: number; accelerationEnergy: number;
  gyroscopeEnergy: number; jerkEnergy: number; orientationChange: number; smoothness: number;
  intervalMs: number | null; intervalVarianceMs: number | null; dynamicAcceleration: number;
  accelerationMagnitude: number; gyroscopeMagnitude: number;
};
export type ComponentScores = Record<SensorKey, number | null>;
export type EffectiveWeights = Weights;
export type Contribution = { score: number | null; configuredWeight: number; effectiveWeight: number; contribution: number | null; included: boolean; reason: string | null };
export type Prediction = { available: boolean; probability: number | null; reason: string | null; effectiveWeights: EffectiveWeights; contributions: Record<SensorKey, Contribution> };
export type CandidateEvent = {
  id: string; timestamp: string; endedAt: string | null; durationMs: number; probability: number;
  confidence: number; activeSensors: SensorKey[]; scores: ComponentScores; effectiveWeights: EffectiveWeights;
  latitude: number | null; longitude: number | null; mode: Mode;
  reviewStatus: 'candidate' | 'confirmed' | 'false-positive' | 'dismissed'; state: string;
};
export type ProcessedTelemetry = {
  type: 'telemetry'; schemaVersion: 2; mode: Mode; receivedAt: string; deviceTimestampMs: number;
  raw: RawTelemetry; sensors: SensorHealthMap; scores: ComponentScores; configuredWeights: Weights;
  effectiveWeights: EffectiveWeights; contributions: Record<SensorKey, Contribution>;
  probability: number | null; confidence: number; coverage: { active: number; total: 4 };
  predictionReason: string | null; eventState: string; candidateEvent: CandidateEvent | null;
  alert: 'OFF' | 'WARNING' | 'ALERT' | 'UNAVAILABLE';
  smoke: { raw: number; smoothed: number | null; baseline: number | null; delta: number | null; relative: number | null; score: number | null; state: string; quality: number; reason: string | null };
  heart: { bpm: number | null; baselineBpm: number | null; deltaBpm: number | null; score: number | null; quality: number; calibrated: boolean; reason: string | null };
  location: { score: number | null; reason: string | null; fixAgeMs: number; lastKnown: { latitude: number; longitude: number; fixAt?: string; fixAgeMs?: number; satellites?: number; hdop?: number; fixQuality?: number } | null; confirmedNearby: number };
  motion: MotionFeatures;
  diagnostics: string[];
};
