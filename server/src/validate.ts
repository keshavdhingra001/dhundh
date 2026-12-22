// Strict input validation. Every field of every request body is checked; unknown shapes are rejected
// with a precise, machine-readable error. No coercion: a string "40" is not a visibility.
import type { Advisory, FogReport } from '../../shared/src/types.js';
import type { Lang } from './describe.js';

export class ValidationError extends Error {
  constructor(public readonly field: string, message: string) {
    super(`${field}: ${message}`);
  }
}

export const LIMITS = {
  maxBodyBytes: 64 * 1024,
  maxBatch: 50,
  carIdRe: /^[A-Za-z0-9_.:-]{1,64}$/,
  /** Reports older than this (or further in the future than maxFutureMs) are rejected. */
  maxAgeMs: 10 * 60 * 1000,
  maxFutureMs: 2 * 60 * 1000,
  minVisibilityM: 5,
  maxVisibilityM: 2000,
  maxSpeedKmh: 200,
  maxHazards: 8,
  maxTextChars: 300,
  maxRadiusKm: 200,
} as const;

export const HAZARDS = new Set(['vehicle-ahead', 'stopped-vehicle', 'no-reflectors', 'pedestrian', 'animal']);
export const HAZARD_CODE_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SOURCES = new Set(['camera', 'simulated-peer']);
const LEVELS = new Set(['clear', 'caution', 'danger', 'severe']);

/** Service area. Default: India's bounding box (incl. A&N islands). Override with DHUNDH_BBOX="minLat,minLon,maxLat,maxLon". */
export interface BBox { minLat: number; minLon: number; maxLat: number; maxLon: number }
export const INDIA_BBOX: BBox = { minLat: 6, minLon: 68, maxLat: 37.5, maxLon: 97.5 };

export function parseBBox(s: string | undefined): BBox {
  if (!s) return INDIA_BBOX;
  const p = s.split(',').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isFinite(n))) throw new Error(`DHUNDH_BBOX invalid: ${s}`);
  const [minLat, minLon, maxLat, maxLon] = p as [number, number, number, number];
  if (!(minLat < maxLat && minLon < maxLon && minLat >= -90 && maxLat <= 90 && minLon >= -180 && maxLon <= 180)) {
    throw new Error(`DHUNDH_BBOX out of range: ${s}`);
  }
  return { minLat, minLon, maxLat, maxLon };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function num(v: unknown, field: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ValidationError(field, 'must be a finite number');
  if (v < min || v > max) throw new ValidationError(field, `must be in [${min}, ${max}]`);
  return v;
}

function str(v: unknown, field: string, maxLen: number): string {
  if (typeof v !== 'string') throw new ValidationError(field, 'must be a string');
  if (v.length === 0 || v.length > maxLen) throw new ValidationError(field, `length must be 1..${maxLen}`);
  return v;
}

function onlyKeys(o: Record<string, unknown>, allowed: string[], field: string) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new ValidationError(`${field}.${k}`, 'unknown field');
}

export function validateLatLon(v: unknown, field: string, bbox: BBox): { lat: number; lon: number } {
  if (!isObj(v)) throw new ValidationError(field, 'must be an object {lat, lon}');
  onlyKeys(v, ['lat', 'lon'], field);
  const lat = num(v.lat, `${field}.lat`, -90, 90);
  const lon = num(v.lon, `${field}.lon`, -180, 180);
  if (lat < bbox.minLat || lat > bbox.maxLat || lon < bbox.minLon || lon > bbox.maxLon) {
    throw new ValidationError(field, 'outside the service area');
  }
  return { lat, lon };
}

export function validateReport(v: unknown, field: string, now: number, bbox: BBox): FogReport {
  if (!isObj(v)) throw new ValidationError(field, 'must be an object');
  // Unknown fields are dropped (the report is rebuilt field by field below), not stored.
  const carId = str(v.carId, `${field}.carId`, 64);
  if (!LIMITS.carIdRe.test(carId)) throw new ValidationError(`${field}.carId`, 'must match [A-Za-z0-9_.:-]{1,64}');
  const ts = num(v.ts, `${field}.ts`, now - LIMITS.maxAgeMs, now + LIMITS.maxFutureMs);
  if (!Number.isInteger(ts)) throw new ValidationError(`${field}.ts`, 'must be integer epoch ms');
  const pos = validateLatLon(isObj(v.pos) ? { lat: v.pos.lat, lon: v.pos.lon } : v.pos, `${field}.pos`, bbox);
  const headingDeg = num(v.headingDeg, `${field}.headingDeg`, 0, 360);
  const speedKmh = num(v.speedKmh, `${field}.speedKmh`, 0, LIMITS.maxSpeedKmh);
  const visibilityM = num(v.visibilityM, `${field}.visibilityM`, LIMITS.minVisibilityM, LIMITS.maxVisibilityM);
  const confidence = num(v.confidence, `${field}.confidence`, 0, 1);
  if (!Array.isArray(v.hazards)) throw new ValidationError(`${field}.hazards`, 'must be an array');
  if (v.hazards.length > LIMITS.maxHazards) throw new ValidationError(`${field}.hazards`, `at most ${LIMITS.maxHazards}`);
  const hazards = [...new Set(v.hazards.map((h, i) => {
    // Known codes are listed in HAZARDS; other short kebab-case codes are accepted so clients can add new ones.
    if (typeof h !== 'string' || !HAZARD_CODE_RE.test(h)) throw new ValidationError(`${field}.hazards[${i}]`, 'must be a short kebab-case code');
    return h;
  }))];
  if (typeof v.source !== 'string' || !SOURCES.has(v.source)) throw new ValidationError(`${field}.source`, "must be 'camera' or 'simulated-peer'");
  return { carId, ts, pos, headingDeg, speedKmh, visibilityM, confidence, hazards, source: v.source as FogReport['source'] };
}

export function validateReports(body: unknown, now: number, bbox: BBox): FogReport[] {
  const arr = Array.isArray(body) ? body : [body];
  if (arr.length === 0) throw new ValidationError('body', 'empty batch');
  if (arr.length > LIMITS.maxBatch) throw new ValidationError('body', `batch larger than ${LIMITS.maxBatch}`);
  return arr.map((r, i) => validateReport(r, Array.isArray(body) ? `body[${i}]` : 'body', now, bbox));
}

export function validateLang(v: unknown, field = 'lang'): Lang {
  if (v !== 'en' && v !== 'hi') throw new ValidationError(field, "must be 'en' or 'hi'");
  return v;
}

export function validateAdvisory(v: unknown, field = 'advisory'): Advisory {
  if (!isObj(v)) throw new ValidationError(field, 'must be an object');
  if (typeof v.level !== 'string' || !LEVELS.has(v.level)) throw new ValidationError(`${field}.level`, 'invalid level');
  const safeSpeedKmh = num(v.safeSpeedKmh, `${field}.safeSpeedKmh`, 0, LIMITS.maxSpeedKmh);
  const visibilityM = num(v.visibilityM, `${field}.visibilityM`, 0, 100_000);
  const distanceAheadM = v.distanceAheadM === null || v.distanceAheadM === undefined ? null : num(v.distanceAheadM, `${field}.distanceAheadM`, 0, 1_000_000);
  const reasonCode = str(v.reasonCode, `${field}.reasonCode`, 64);
  if (!/^[A-Z0-9_]+$/.test(reasonCode)) throw new ValidationError(`${field}.reasonCode`, 'must be UPPER_SNAKE');
  if (!isObj(v.text)) throw new ValidationError(`${field}.text`, 'must be {en, hi}');
  const en = str(v.text.en, `${field}.text.en`, LIMITS.maxTextChars);
  const hi = str(v.text.hi, `${field}.text.hi`, LIMITS.maxTextChars);
  return { level: v.level as Advisory['level'], safeSpeedKmh, visibilityM, distanceAheadM, reasonCode, text: { en, hi } };
}

export function validateSpeak(body: unknown): { text: string; lang: Lang } {
  if (!isObj(body)) throw new ValidationError('body', 'must be an object');
  onlyKeys(body, ['text', 'lang'], 'body');
  const text = str(body.text, 'text', LIMITS.maxTextChars).trim();
  if (!text) throw new ValidationError('text', 'must not be blank');
  // Speech is only ever an advisory: refuse control characters and SSML-looking input.
  if (/[\u0000-\u001f<>]/.test(text)) throw new ValidationError('text', 'contains control characters or markup');
  return { text, lang: validateLang(body.lang) };
}

export function validateFogQuery(q: URLSearchParams, bbox: BBox): { lat: number; lon: number; radiusKm: number } | null {
  const has = ['lat', 'lon', 'radiusKm'].filter((k) => q.has(k));
  if (has.length === 0) return null;
  if (!q.has('lat') || !q.has('lon')) throw new ValidationError('query', 'lat and lon must be given together');
  const parse = (k: string) => {
    const s = q.get(k)!;
    if (!/^-?\d+(\.\d+)?$/.test(s)) throw new ValidationError(k, 'must be a decimal number');
    return Number(s);
  };
  const pos = validateLatLon({ lat: parse('lat'), lon: parse('lon') }, 'query', bbox);
  const radiusKm = q.has('radiusKm') ? num(parse('radiusKm'), 'radiusKm', 0.1, LIMITS.maxRadiusKm) : 25;
  return { ...pos, radiusKm };
}
