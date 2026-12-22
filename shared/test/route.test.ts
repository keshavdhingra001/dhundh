import { describe, expect, it } from 'vitest';
import { NH44_DELHI_PANIPAT, NH44_LANDMARKS } from '../src/route.js';
import { haversineM, projectOnRoute, routeLengthM } from '../src/geo.js';

describe('NH-44 Delhi (Singhu) → Panipat corridor', () => {
  const r = NH44_DELHI_PANIPAT;
  it('has 30–40 points from Singhu border to Panipat', () => {
    expect(r.length).toBeGreaterThanOrEqual(30);
    expect(r.length).toBeLessThanOrEqual(45);
    expect(haversineM(r[0], { lat: 28.8, lon: 77.11 })).toBeLessThan(2000);
    expect(haversineM(r[r.length - 1], { lat: 29.39, lon: 76.97 })).toBeLessThan(2000);
  });
  it('is 60–70 km long', () => {
    const km = routeLengthM(r) / 1000;
    expect(km).toBeGreaterThan(60);
    expect(km).toBeLessThan(70);
  });
  it('runs steadily north with no jumps or kinks', () => {
    for (let i = 1; i < r.length; i++) {
      expect(r[i].lat).toBeGreaterThan(r[i - 1].lat);
      const seg = haversineM(r[i - 1], r[i]);
      expect(seg).toBeGreaterThan(500);
      expect(seg).toBeLessThan(3000);
    }
  });
  it('passes the named towns in order', () => {
    const names = NH44_LANDMARKS.map((l) => l.name);
    expect(names).toEqual(['Singhu border', 'Kundli', 'Rai', 'Bahalgarh', 'Murthal', 'Ganaur', 'Samalkha', 'Panipat']);
    let prev = -1;
    for (const l of NH44_LANDMARKS) {
      const p = projectOnRoute(r, l.pos);
      expect(p.offsetM).toBeLessThan(50);
      expect(p.alongM).toBeGreaterThan(prev);
      prev = p.alongM;
      expect(l.nameHi).toMatch(/[\u0900-\u097F]/);
    }
  });
});
