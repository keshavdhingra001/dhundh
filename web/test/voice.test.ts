import { describe, it, expect } from 'vitest';
import { Deduper, adviceKey, shouldSpeak } from '../src/voice';
import { egoLane } from '../src/lanes';
import type { Advisory } from '../../shared/src/types';

const adv = (o: Partial<Advisory>): Advisory => ({ level: 'danger', safeSpeedKmh: 25, distanceAheadM: null, visibilityM: 40, reasonCode: 'FOG_HERE', text: { en: 'x', hi: 'y' }, ...o });

describe('voice de-duplication', () => {
  it('never repeats the same advice within 20 s', () => {
    const d = new Deduper(20_000);
    const k = adviceKey(adv({}));
    expect(d.allow(k, 0)).toBe(true);
    expect(d.allow(k, 5_000)).toBe(false);
    expect(d.allow(k, 19_999)).toBe(false);
    expect(d.allow(k, 20_001)).toBe(true);
  });
  it('treats small distance changes as the same message, big ones as new', () => {
    expect(adviceKey(adv({ reasonCode: 'FOG_AHEAD_CONFIRMED', distanceAheadM: 2010 }))).toBe(adviceKey(adv({ reasonCode: 'FOG_AHEAD_CONFIRMED', distanceAheadM: 2090 })));
    expect(adviceKey(adv({ reasonCode: 'FOG_AHEAD_CONFIRMED', distanceAheadM: 2000 }))).not.toBe(adviceKey(adv({ reasonCode: 'FOG_AHEAD_CONFIRMED', distanceAheadM: 900 })));
  });
  it('announces "clear" only after fog', () => {
    expect(shouldSpeak(adv({ reasonCode: 'CLEAR', level: 'clear' }), null)).toBe(false);
    expect(shouldSpeak(adv({ reasonCode: 'CLEAR', level: 'clear' }), adv({}))).toBe(true);
  });
});

describe('ego-lane filter', () => {
  const cam = { horizonRow: 89.5, focalPx: 193, cameraHeightM: 1.3 };
  it('keeps a pair dead ahead and drops one in the next lane', () => {
    const ahead = { x: 150, y: 95, w: 20, h: 4, distanceM: 30, kind: 'tail-light-pair' as const };
    const left = { x: 100, y: 95, w: 20, h: 4, distanceM: 20, kind: 'tail-light-pair' as const }; // 50 px · 20 m / 193 ≈ 5 m left
    expect(egoLane([ahead, left], cam, 320)).toEqual([ahead]);
  });
});

describe('tail-light plausibility', () => {
  const cam = { horizonRow: 89.5, focalPx: 193, cameraHeightM: 1.3 };
  it('rejects bright red things far above the lamp band (dhaba bulbs, signs)', () => {
    // a lamp 0.9 m high at 20 m sits ~3.9 px below the horizon
    const lamp = { x: 150, y: 92, w: 20, h: 3, distanceM: 20, kind: 'tail-light-pair' as const };
    const bulbs = { x: 150, y: 60, w: 20, h: 3, distanceM: 20, kind: 'tail-light-pair' as const };
    expect(egoLane([lamp, bulbs], cam, 320)).toEqual([lamp]);
  });
});

describe('light tracker', () => {
  it('confirms a steady pair after 3 frames and ignores a flicker', async () => {
    const { LightTracker } = await import('../src/lanes');
    const t = new LightTracker(3);
    const pair = (d: number, x = 150) => ({ x, y: 92, w: 20, h: 3, distanceM: d, kind: 'tail-light-pair' as const });
    expect(t.update([pair(30)])).toEqual([]);
    expect(t.update([pair(29), pair(12, 40)])).toEqual([]);
    expect(t.update([pair(28)]).length).toBe(1);
    expect(t.update([pair(12, 40)])).toEqual([]);
  });
});
