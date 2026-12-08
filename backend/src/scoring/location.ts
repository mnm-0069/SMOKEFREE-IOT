import type { Mode, RawTelemetry } from '../types.js';

export type ConfirmedLocationEvent = { timestamp: string; latitude: number; longitude: number; confidence: number; mode: Mode; reviewStatus: string };
export type LocationResult = { available: boolean; score: number | null; reason: string | null; nearby: number };
export const GPS_STALE_AFTER_MS = Number(process.env.GPS_STALE_AFTER_MS || 4000);

export function validateGps(gps: RawTelemetry['gps'], now = Date.now()): LocationResult {
  if (!gps.valid) return { available: false, score: null, reason: gps.fixQuality > 0 && gps.fixAgeMs > GPS_STALE_AFTER_MS ? 'STALE_GPS_FIX' : 'NO_GPS_FIX', nearby: 0 };
  if (!Number.isFinite(gps.fixAgeMs) || gps.fixAgeMs > GPS_STALE_AFTER_MS || gps.fixAgeMs < 0) return { available: false, score: null, reason: 'STALE_GPS_FIX', nearby: 0 };
  if (gps.fixQuality < 1 || gps.satellites < 4 || gps.hdop > 5) return { available: false, score: null, reason: 'POOR_GPS_QUALITY', nearby: 0 };
  if (!Number.isFinite(gps.latitude) || !Number.isFinite(gps.longitude) || Math.abs(gps.latitude!) > 90 || Math.abs(gps.longitude!) > 180 || (gps.latitude === 0 && gps.longitude === 0)) return { available: false, score: null, reason: 'INVALID_GPS_COORDINATES', nearby: 0 };
  return { available: true, score: 0, reason: null, nearby: 0 };
}

export class LocationScorer {
  constructor(readonly radiusMeters = 125) {}
  score(gps: RawTelemetry['gps'], events: ConfirmedLocationEvent[], mode: Mode, now = Date.now()): LocationResult {
    const validity = validateGps(gps, now);
    if (!validity.available) return validity;
    const eligible = events.filter((event) => event.mode === mode && ['confirmed', 'high-score'].includes(event.reviewStatus) &&
      Number.isFinite(event.latitude) && Number.isFinite(event.longitude));
    let density = 0;
    let nearby = 0;
    for (const event of eligible) {
      const ageMs = now - Date.parse(event.timestamp);
      if (ageMs < 0 || ageMs > 90 * 86400000) continue;
      const distance = this.distance(event.latitude, event.longitude, gps.latitude!, gps.longitude!);
      if (distance > this.radiusMeters * 3) continue;
      nearby += distance <= this.radiusMeters ? 1 : 0;
      const distanceDecay = Math.exp(-distance / this.radiusMeters);
      const timeDecay = Math.exp(-ageMs / (30 * 86400000));
      density += distanceDecay * timeDecay * Math.max(0, Math.min(1, event.confidence / 100));
    }
    // Repeated confirmed events or sustained high-score episodes increase historical
    // context. This remains a heuristic location score, not proof of smoking.
    const score = Math.round(Math.min(100, 100 * (1 - Math.exp(-density / 3))));
    return { available: true, score, reason: nearby ? `${nearby} location-history item(s) within ${this.radiusMeters} m` : 'NO_NEARBY_LOCATION_HISTORY', nearby };
  }
  private distance(lat1: number, lon1: number, lat2: number, lon2: number) {
    const rad = Math.PI / 180, dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }
}
