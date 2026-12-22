import { describe, expect, it } from 'vitest';
import {
  advise, formatDistance, maxSpeedForDistanceKmh, roundVisibility, safeSpeedKmh, stoppingDistanceM,
} from '../src/speed.js';
import type { FogCell, LightDetection, VisibilityEstimate } from '../src/types.js';

const est = (visibilityM: number, confidence = 0.9): VisibilityEstimate => ({
  visibilityM, beta: 3.912 / visibilityM, confidence, airlight: 200, rowsUsed: 80, method: 'dark-channel-ground-fit',
});
const cell = (visibilityM: number, status: FogCell['status'] = 'confirmed', reporters = 3, hazards: string[] = []): FogCell => ({
  cellId: 'ttnfv2', center: { lat: 29.03, lon: 77.06 }, status, visibilityM, reporters,
  firstSeen: 0, lastSeen: 0, confirmedAt: status === 'confirmed' ? 0 : null, hazards,
});
const pair = (distanceM: number): LightDetection => ({ x: 150, y: 80, w: 12, h: 3, distanceM, kind: 'tail-light-pair' });

describe('stopping distance d = v·t_r + v²/(2μg), t_r 2.5 s, μ 0.4', () => {
  it('matches hand-computed values', () => {
    // 50 km/h = 13.889 m/s: 34.72 m reaction + 13.889²/7.848 = 24.58 m braking
    expect(stoppingDistanceM(50)).toBeCloseTo(59.30, 2);
    expect(stoppingDistanceM(25)).toBeCloseTo(17.361 + 6.145, 2);
    expect(stoppingDistanceM(100)).toBeCloseTo(69.444 + 98.319, 2);
    expect(stoppingDistanceM(0)).toBe(0);
    expect(stoppingDistanceM(50, { mu: 0.7, reactionS: 1.5 })).toBeCloseTo(20.833 + 14.05, 2);
  });
  it('closed-form inverse is exact', () => {
    for (const d of [10, 37, 50, 120, 400]) expect(stoppingDistanceM(maxSpeedForDistanceKmh(d))).toBeCloseTo(d, 6);
  });
});

describe('safeSpeedKmh', () => {
  it('derived values: 50 m → 40, 25 m → 25, 40 m → 35, 100 m → 70, 200 m → 100 (clamp), 5 m → 10 (floor)', () => {
    // 50 m: v* = μg(−t_r + √(t_r² + 2V/(μg))) = 3.924·(−2.5 + √(6.25 + 25.484)) = 12.29 m/s = 44.3 km/h → 40
    expect(maxSpeedForDistanceKmh(50)).toBeCloseTo(44.26, 1);
    expect(safeSpeedKmh(50)).toBe(40);
    expect(safeSpeedKmh(25)).toBe(25);
    expect(safeSpeedKmh(40)).toBe(35);
    expect(safeSpeedKmh(100)).toBe(70);
    expect(safeSpeedKmh(200)).toBe(100);
    expect(safeSpeedKmh(5)).toBe(10);
    expect(safeSpeedKmh(Infinity)).toBe(100);
  });
  it('is the largest multiple of 5 that stops within the visibility (within the clamp)', () => {
    for (let v = 12; v <= 160; v += 1.7) {
      const s = safeSpeedKmh(v);
      expect(s % 5).toBe(0);
      if (s > 10) expect(stoppingDistanceM(s)).toBeLessThanOrEqual(v);
      if (s < 100) expect(stoppingDistanceM(s + 5)).toBeGreaterThan(v);
      expect(safeSpeedKmh(v + 10)).toBeGreaterThanOrEqual(s);
    }
  });
});

describe('formatting', () => {
  it('distances and visibilities are rounded for speech', () => {
    expect(formatDistance(1234)).toEqual({ en: '1.2 kilometres', hi: '1.2 किलोमीटर' });
    expect(formatDistance(2000)).toEqual({ en: '2 kilometres', hi: '2 किलोमीटर' });
    expect(formatDistance(980)).toEqual({ en: '1 kilometre', hi: '1 किलोमीटर' });
    expect(formatDistance(430)).toEqual({ en: '450 metres', hi: '450 मीटर' });
    expect(roundVisibility(43)).toBe(45);
    expect(roundVisibility(137)).toBe(140);
    expect(roundVisibility(1260)).toBe(1300);
  });
});

describe('advise', () => {
  const numbersIn = (s: string) => (s.match(/\d+(\.\d+)?/g) ?? []).map(Number);

  it('clear road', () => {
    const a = advise({ onboard: est(2000), cellsAhead: [], lights: [], speedKmh: 80 });
    expect(a).toMatchObject({ level: 'clear', safeSpeedKmh: 100, reasonCode: 'CLEAR', distanceAheadM: null });
    expect(a.text.hi).toMatch(/[\u0900-\u097F]/);
  });

  it('confirmed fog 1.2 km ahead (the SPEC example)', () => {
    const a = advise({ onboard: est(1500), cellsAhead: [{ cell: cell(40), distanceM: 1200 }], lights: [], speedKmh: 80 });
    expect(a.reasonCode).toBe('FOG_AHEAD_CONFIRMED');
    expect(a.safeSpeedKmh).toBe(35);
    expect(a.distanceAheadM).toBe(1200);
    expect(a.level).toBe('severe');
    expect(a.text.en).toBe('Confirmed fog in 1.2 kilometres. 3 cars reported it. Visibility 40 metres. Slow to 35.');
    expect(a.text.hi).toBe('1.2 किलोमीटर आगे घना कोहरा, 3 गाड़ियों ने बताया। दृश्यता 40 मीटर। रफ़्तार 35 करें।');
  });

  it('far confirmed fog is a caution; merely reported fog only counts within 2 km', () => {
    expect(advise({ onboard: null, cellsAhead: [{ cell: cell(40), distanceM: 4000 }], lights: [], speedKmh: 80 }).level).toBe('caution');
    const r = advise({ onboard: null, cellsAhead: [{ cell: cell(60, 'reported', 1), distanceM: 3000 }], lights: [], speedKmh: 80 });
    expect(r.reasonCode).toBe('CLEAR');
    const r2 = advise({ onboard: null, cellsAhead: [{ cell: cell(60, 'reported', 1), distanceM: 1500 }], lights: [], speedKmh: 80 });
    expect(r2).toMatchObject({ reasonCode: 'FOG_AHEAD_REPORTED', level: 'caution', safeSpeedKmh: safeSpeedKmh(60) });
    expect(r2.text.en).toContain('not yet confirmed');
  });

  it('fog here from the camera, dense → severe with lights/overtaking advice', () => {
    const a = advise({ onboard: est(38), cellsAhead: [], lights: [], speedKmh: 60 });
    expect(a).toMatchObject({ reasonCode: 'FOG_HERE', level: 'severe', safeSpeedKmh: 35, visibilityM: 38 });
    expect(a.text.en).toBe('Dense fog. Visibility 40 metres. Slow to 35. Low beam on, no overtaking.');
    const b = advise({ onboard: est(150), cellsAhead: [], lights: [], speedKmh: 60 });
    expect(b).toMatchObject({ reasonCode: 'FOG_HERE', level: 'danger', safeSpeedKmh: safeSpeedKmh(150) });
  });

  it('ignores a low-confidence camera; a confirmed cell around us fills in, with its hazards', () => {
    const a = advise({ onboard: est(30, 0.1), cellsAhead: [{ cell: cell(70, 'confirmed', 4, ['stopped-vehicle']), distanceM: 0 }], lights: [], speedKmh: 60 });
    expect(a).toMatchObject({ reasonCode: 'FOG_HERE', safeSpeedKmh: safeSpeedKmh(70), distanceAheadM: 0 });
    expect(a.text.en).toContain('Stopped vehicle reported.');
    expect(a.text.hi).toContain('रुकी हुई गाड़ी');
  });

  it('a vehicle inside our stopping distance wins', () => {
    const a = advise({ onboard: est(120), cellsAhead: [], lights: [pair(22)], speedKmh: 60 });
    expect(a.reasonCode).toBe('VEHICLE_CLOSE');
    expect(a.safeSpeedKmh).toBe(safeSpeedKmh(22));
    expect(a.text.en).toBe(`Vehicle ahead at 20 metres. Slow to ${safeSpeedKmh(22)}.`);
    // same vehicle, but we are crawling: no alarm
    expect(advise({ onboard: est(1500), cellsAhead: [], lights: [pair(22)], speedKmh: 15 }).reasonCode).toBe('CLEAR');
  });

  it('most restrictive speed wins across reasons', () => {
    const a = advise({ onboard: est(150), cellsAhead: [{ cell: cell(35), distanceM: 800 }], lights: [], speedKmh: 70 });
    expect(a.reasonCode).toBe('FOG_AHEAD_CONFIRMED');
    expect(a.safeSpeedKmh).toBe(safeSpeedKmh(35));
    expect(a.level).toBe('severe');
  });

  it('clearing ahead is announced', () => {
    const a = advise({ onboard: est(1500), cellsAhead: [{ cell: cell(500, 'clearing'), distanceM: 1500 }], lights: [], speedKmh: 70 });
    expect(a).toMatchObject({ reasonCode: 'FOG_CLEARING_AHEAD', level: 'clear' });
  });

  it('every number spoken is backed by a field of the advisory (what /api/describe checks)', () => {
    const cases = [
      advise({ onboard: est(1500), cellsAhead: [{ cell: cell(40, 'confirmed', 5), distanceM: 1700 }], lights: [], speedKmh: 80 }),
      advise({ onboard: est(55), cellsAhead: [], lights: [], speedKmh: 80 }),
      advise({ onboard: est(300), cellsAhead: [], lights: [pair(31)], speedKmh: 70 }),
    ];
    for (const a of cases) {
      const allowed = new Set([a.safeSpeedKmh, roundVisibility(a.visibilityM), a.visibilityM, 5, 3, 1.7, 30, 31, 40, 55]);
      for (const n of [...numbersIn(a.text.en), ...numbersIn(a.text.hi)]) expect(allowed.has(n)).toBe(true);
    }
  });
});
