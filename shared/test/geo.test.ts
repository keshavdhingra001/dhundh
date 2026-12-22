import { describe, expect, it } from 'vitest';
import {
  bearingDeg, geohashBounds, geohashDecode, geohashEncode, geohashNeighbors, haversineM, headingDiffDeg,
  pointAlongRoute, projectOnRoute, routeLengthM,
} from '../src/geo.js';
import type { LatLon } from '../src/types.js';

describe('geohash', () => {
  it('encodes known reference values', () => {
    expect(geohashEncode({ lat: 42.605, lon: -5.603 }, 5)).toBe('ezs42');           // Wikipedia example
    expect(geohashEncode({ lat: 57.64911, lon: 10.40744 }, 11)).toBe('u4pruydqqvj'); // Niemeyer's example
    expect(geohashEncode({ lat: 0, lon: 0 }, 4)).toBe('s000');
    expect(geohashEncode({ lat: -90, lon: -180 }, 3)).toBe('000');
    expect(geohashEncode({ lat: 28.8, lon: 77.11 })).toHaveLength(6); // default precision 6
  });
  it('decodes to the cell centre', () => {
    const p = geohashDecode('u4pruydqqvj');
    expect(p.lat).toBeCloseTo(57.64911, 5);
    expect(p.lon).toBeCloseTo(10.40744, 5);
    const b = geohashBounds('ezs42');
    expect(b.minLat).toBeLessThan(42.605); expect(b.maxLat).toBeGreaterThan(42.605);
    expect(b.minLon).toBeLessThan(-5.603); expect(b.maxLon).toBeGreaterThan(-5.603);
  });
  it('round-trips and precision-6 cells are ~1.2 km × 0.6 km on NH-44', () => {
    const p = { lat: 29.0310, lon: 77.0620 }; // Murthal
    const h = geohashEncode(p);
    expect(geohashEncode(geohashDecode(h))).toBe(h);
    const b = geohashBounds(h);
    const ew = haversineM({ lat: p.lat, lon: b.minLon }, { lat: p.lat, lon: b.maxLon });
    const ns = haversineM({ lat: b.minLat, lon: p.lon }, { lat: b.maxLat, lon: p.lon });
    expect(ew).toBeGreaterThan(1000); expect(ew).toBeLessThan(1100);
    expect(ns).toBeGreaterThan(580); expect(ns).toBeLessThan(640);
  });
  it('rejects invalid characters and finds 8 distinct neighbours', () => {
    expect(() => geohashDecode('abc')).toThrow(); // 'a' is not in the geohash alphabet
    const n = geohashNeighbors('ttnfv2');
    expect(new Set(n).size).toBe(8);
    expect(n).not.toContain('ttnfv2');
  });
});

describe('distances and bearings', () => {
  it('haversine: London–Paris ≈ 343.5 km, 1° of latitude ≈ 111.2 km', () => {
    expect(haversineM({ lat: 51.5074, lon: -0.1278 }, { lat: 48.8566, lon: 2.3522 }) / 1000).toBeCloseTo(343.5, 0);
    expect(haversineM({ lat: 28, lon: 77 }, { lat: 29, lon: 77 }) / 1000).toBeCloseTo(111.19, 1);
    expect(haversineM({ lat: 28, lon: 77 }, { lat: 28, lon: 77 })).toBe(0);
  });
  it('bearing and heading difference', () => {
    expect(bearingDeg({ lat: 28, lon: 77 }, { lat: 29, lon: 77 })).toBeCloseTo(0, 6);
    expect(bearingDeg({ lat: 28, lon: 77 }, { lat: 28, lon: 78 })).toBeCloseTo(90, 0);
    expect(headingDiffDeg(350, 10)).toBeCloseTo(20);
    expect(headingDiffDeg(90, 270)).toBeCloseTo(180);
  });
});

describe('route projection', () => {
  const route: LatLon[] = [{ lat: 28.8, lon: 77.1 }, { lat: 28.9, lon: 77.1 }, { lat: 28.9, lon: 77.2 }];
  const L = routeLengthM(route);
  it('length is the sum of segments', () => {
    expect(L).toBeCloseTo(haversineM(route[0], route[1]) + haversineM(route[1], route[2]), 6);
  });
  it('projects a point beside the first segment', () => {
    // 0.05° north of the start, ~500 m east of the line
    const p = { lat: 28.85, lon: 77.1 + 500 / (111195 * Math.cos(28.85 * Math.PI / 180)) };
    const r = projectOnRoute(route, p);
    expect(r.segIndex).toBe(0);
    expect(r.alongM).toBeCloseTo(haversineM(route[0], { lat: 28.85, lon: 77.1 }), -1);
    expect(r.offsetM).toBeCloseTo(500, -1);
  });
  it('pointAlongRoute ↔ projectOnRoute round trip, clamped at the ends', () => {
    for (const s of [0, 1234, 11000, 15000, L - 1]) {
      const { pos } = pointAlongRoute(route, s);
      const r = projectOnRoute(route, pos);
      expect(Math.abs(r.alongM - s)).toBeLessThan(1);
      expect(r.offsetM).toBeLessThan(1);
    }
    expect(pointAlongRoute(route, -50).pos).toEqual(route[0]);
    expect(pointAlongRoute(route, L + 50).pos.lon).toBeCloseTo(77.2, 9);
    expect(pointAlongRoute(route, 100).headingDeg).toBeCloseTo(0, 3);
    expect(pointAlongRoute(route, L - 100).headingDeg).toBeCloseTo(90, 0);
  });
});
