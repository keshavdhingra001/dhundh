import { describe, it, expect } from 'vitest';
import { DemoDirector, BEATS, burnOffStrength, type DemoState, type Beat } from '../src/demo';

const base: DemoState = {
  t: 0, truthVisM: 2000, estVisM: 1300, speedKmh: 70, adviceKmh: 100, reason: 'CLEAR', distToBankM: 2000,
  truckGapM: null, truckDetected: false, bankCellStatus: null, bankCellReporters: 0, myReportsInBank: 0,
};

describe('demo director', () => {
  it('fires the intro immediately and then waits for its hold time', () => {
    const d = new DemoDirector();
    expect(d.update({ ...base, t: 0 }).map((b) => b.id)).toEqual(['intro']);
    expect(d.update({ ...base, t: 3, reason: 'FOG_AHEAD_CONFIRMED' })).toEqual([]);
    expect(d.update({ ...base, t: 6.1, reason: 'FOG_AHEAD_CONFIRMED' }).map((b) => b.id)).toEqual(['crowd-warning']);
  });

  it('waits for a trigger, but a timeout keeps the video moving', () => {
    const beats: Beat[] = [
      { id: 'a', holdS: 1, caption: 'a' },
      { id: 'b', holdS: 1, caption: 'b', when: (s) => s.truthVisM < 100, timeoutS: 5 },
    ];
    const d = new DemoDirector(beats);
    d.update({ ...base, t: 0 });
    expect(d.update({ ...base, t: 2 })).toEqual([]);
    expect(d.update({ ...base, t: 5.9 })).toEqual([]);
    expect(d.update({ ...base, t: 6.0 }).map((b) => b.id)).toEqual(['b']);
  });

  it('plays the whole script in order within ~150 s when every trigger is met', () => {
    const d = new DemoDirector();
    const s: DemoState = { ...base, reason: 'FOG_AHEAD_CONFIRMED', distToBankM: 100, truthVisM: 40, estVisM: 42, truckDetected: true, myReportsInBank: 1, bankCellStatus: 'clearing' };
    let t = 0;
    for (; t < 200 && !d.done; t += 0.25) d.update({ ...s, t, truthVisM: d.current?.id === 'sunrise' || d.current?.id === 'clearing' ? 600 : 40 });
    expect(d.fired).toEqual(BEATS.map((b) => b.id));
    const total = t + BEATS[BEATS.length - 1].holdS;
    expect(total).toBeGreaterThan(80);
    expect(total).toBeLessThan(160);
  });

  it('every AWS caption names a real service', () => {
    const aws = BEATS.filter((b) => b.aws).map((b) => b.aws!).join(' | ');
    expect(aws).toMatch(/Step Functions/);
    expect(aws).toMatch(/Polly/);
    expect(aws).toMatch(/Bedrock Nova 2 Lite, guarded/);
  });

  it('burn-off decays smoothly to a small floor', () => {
    expect(burnOffStrength(0)).toBe(1);
    expect(burnOffStrength(11)).toBeCloseTo(0.5, 1);
    expect(burnOffStrength(100)).toBeCloseTo(0.03, 5);
    let prev = 1; for (let t = 0; t < 30; t += 1) { const v = burnOffStrength(t); expect(v).toBeLessThanOrEqual(prev); prev = v; }
  });
});
