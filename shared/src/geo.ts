// Geodesy helpers: geohash, great-circle distance, route projection.
// Pure TS. Distances in metres, angles in degrees.
import type { LatLon } from './types.js';

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
const BASE32_INDEX: Record<string, number> = Object.fromEntries([...BASE32].map((c, i) => [c, i]));

export const EARTH_RADIUS_M = 6371008.8;
const RAD = Math.PI / 180;

/** Standard geohash (Niemeyer). Precision 6 ≈ 1.2 km × 0.6 km. */
export function geohashEncode(p: LatLon, precision = 6): string {
  let latLo = -90, latHi = 90, lonLo = -180, lonHi = 180;
  let hash = '';
  let bit = 0, ch = 0, even = true;
  while (hash.length < precision) {
    if (even) {
      const mid = (lonLo + lonHi) / 2;
      if (p.lon >= mid) { ch = (ch << 1) | 1; lonLo = mid; } else { ch = ch << 1; lonHi = mid; }
    } else {
      const mid = (latLo + latHi) / 2;
      if (p.lat >= mid) { ch = (ch << 1) | 1; latLo = mid; } else { ch = ch << 1; latHi = mid; }
    }
    even = !even;
    if (++bit === 5) { hash += BASE32[ch]; bit = 0; ch = 0; }
  }
  return hash;
}

/** Bounding box of a geohash cell. */
export function geohashBounds(hash: string): { minLat: number; maxLat: number; minLon: number; maxLon: number } {
  let latLo = -90, latHi = 90, lonLo = -180, lonHi = 180;
  let even = true;
  for (const c of hash.toLowerCase()) {
    const v = BASE32_INDEX[c];
    if (v === undefined) throw new Error(`invalid geohash character '${c}' in '${hash}'`);
    for (let b = 4; b >= 0; b--) {
      const bitSet = (v >> b) & 1;
      if (even) {
        const mid = (lonLo + lonHi) / 2;
        if (bitSet) lonLo = mid; else lonHi = mid;
      } else {
        const mid = (latLo + latHi) / 2;
        if (bitSet) latLo = mid; else latHi = mid;
      }
      even = !even;
    }
  }
  return { minLat: latLo, maxLat: latHi, minLon: lonLo, maxLon: lonHi };
}

/** Centre of a geohash cell. */
export function geohashDecode(hash: string): LatLon {
  const b = geohashBounds(hash);
  return { lat: (b.minLat + b.maxLat) / 2, lon: (b.minLon + b.maxLon) / 2 };
}

/** The 8 neighbours of a geohash cell (same precision), N, NE, E, SE, S, SW, W, NW. */
export function geohashNeighbors(hash: string): string[] {
  const b = geohashBounds(hash);
  const dLat = b.maxLat - b.minLat, dLon = b.maxLon - b.minLon;
  const c = { lat: (b.minLat + b.maxLat) / 2, lon: (b.minLon + b.maxLon) / 2 };
  const offs: [number, number][] = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  return offs.map(([a, o]) => geohashEncode({ lat: c.lat + a * dLat, lon: c.lon + o * dLon }, hash.length));
}

/** Great-circle distance (haversine), metres. */
export function haversineM(a: LatLon, b: LatLon): number {
  const dLat = (b.lat - a.lat) * RAD, dLon = (b.lon - a.lon) * RAD;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Initial bearing a→b, degrees clockwise from north in [0, 360). */
export function bearingDeg(a: LatLon, b: LatLon): number {
  const φ1 = a.lat * RAD, φ2 = b.lat * RAD, dλ = (b.lon - a.lon) * RAD;
  const y = Math.sin(dλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(dλ);
  return ((Math.atan2(y, x) / RAD) + 360) % 360;
}

/** Smallest absolute difference between two headings, degrees in [0, 180]. */
export function headingDiffDeg(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
}

export function routeLengthM(route: LatLon[]): number {
  let s = 0;
  for (let i = 1; i < route.length; i++) s += haversineM(route[i - 1], route[i]);
  return s;
}

/** Cumulative along-route distance at each vertex (cached per route array). */
const cumCache = new WeakMap<LatLon[], Float64Array>();
export function routeCumulativeM(route: LatLon[]): Float64Array {
  let c = cumCache.get(route);
  if (c && c.length === route.length) return c;
  c = new Float64Array(route.length);
  for (let i = 1; i < route.length; i++) c[i] = c[i - 1] + haversineM(route[i - 1], route[i]);
  cumCache.set(route, c);
  return c;
}

/**
 * Project a point onto a polyline route. Uses a local equirectangular frame per segment
 * (exact enough for segments of a few km). Returns along-route distance of the foot point,
 * perpendicular offset (always ≥ 0) and the index of the segment (i → i+1).
 */
export function projectOnRoute(route: LatLon[], p: LatLon): { alongM: number; offsetM: number; segIndex: number } {
  if (route.length === 0) return { alongM: 0, offsetM: NaN, segIndex: -1 };
  if (route.length === 1) return { alongM: 0, offsetM: haversineM(route[0], p), segIndex: 0 };
  const cum = routeCumulativeM(route);
  let best = { alongM: 0, offsetM: Infinity, segIndex: 0 };
  for (let i = 0; i < route.length - 1; i++) {
    const a = route[i], b = route[i + 1];
    const kx = Math.cos(((a.lat + b.lat) / 2) * RAD) * RAD * EARTH_RADIUS_M;
    const ky = RAD * EARTH_RADIUS_M;
    const bx = (b.lon - a.lon) * kx, by = (b.lat - a.lat) * ky;
    const px = (p.lon - a.lon) * kx, py = (p.lat - a.lat) * ky;
    const L2 = bx * bx + by * by;
    let u = L2 > 0 ? (px * bx + py * by) / L2 : 0;
    u = Math.max(0, Math.min(1, u));
    const dx = px - u * bx, dy = py - u * by;
    const off = Math.hypot(dx, dy);
    if (off < best.offsetM) {
      const segLen = cum[i + 1] - cum[i];
      best = { alongM: cum[i] + u * segLen, offsetM: off, segIndex: i };
    }
  }
  return best;
}

/** Position and heading at a given along-route distance (clamped to the route ends). */
export function pointAlongRoute(route: LatLon[], alongM: number): { pos: LatLon; headingDeg: number } {
  if (route.length === 0) throw new Error('empty route');
  if (route.length === 1) return { pos: { ...route[0] }, headingDeg: 0 };
  const cum = routeCumulativeM(route);
  const total = cum[cum.length - 1];
  const s = Math.max(0, Math.min(total, alongM));
  // binary search for the segment
  let lo = 0, hi = route.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= s) lo = mid; else hi = mid;
  }
  const a = route[lo], b = route[lo + 1];
  const segLen = cum[lo + 1] - cum[lo];
  const u = segLen > 0 ? (s - cum[lo]) / segLen : 0;
  return {
    pos: { lat: a.lat + (b.lat - a.lat) * u, lon: a.lon + (b.lon - a.lon) * u },
    headingDeg: bearingDeg(a, b),
  };
}
