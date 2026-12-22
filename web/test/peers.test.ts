import { describe, it, expect } from 'vitest';
import { makePeers, stepPeers, duePeerReports, prudentKmh } from '../src/peers';
import { FogBanks, visToBeta, betaToVis, opticalDepthFromTable, BETA_CLEAR } from '../src/sim/fogbanks';

const seeded = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

describe('fog banks', () => {
  const banks = new FogBanks([{ id: 'x', centerM: 5000, halfWidthM: 300, edgeM: 100, coreVisM: 40, driftMps: 0 }]);
  it('is dense in the core and clear outside', () => {
    expect(banks.visAt(5000)).toBeGreaterThan(34);
    expect(banks.visAt(5000)).toBeLessThan(46);
    expect(banks.visAt(1000)).toBe(Math.min(2000, betaToVis(BETA_CLEAR)));
  });
  it('optical-depth table integrates beta along the ray', () => {
    const z0 = -100, step = 10, n = 256;
    const cum = banks.cumulative(4800, z0, step, n, new Float32Array(n));
    // ray from 4800 to 4900 lies inside the plateau: od ≈ beta·d
    const od = opticalDepthFromTable(cum, z0, step, 100, 100, banks.betaAt(4800));
    expect(Math.abs(od / (visToBeta(40) * 100) - 1)).toBeLessThan(0.15); // ±12 % wisps
    // from just outside: a ray into the bank collects less than a ray wholly inside
    const cumOut = banks.cumulative(4400, z0, step, n, new Float32Array(n));
    expect(opticalDepthFromTable(cumOut, z0, step, 100, 100, banks.betaAt(4400))).toBeLessThan(od);
  });
  it('drifts with the wind', () => {
    const b = new FogBanks([{ id: 'y', centerM: 1000, halfWidthM: 100, edgeM: 50, coreVisM: 50, driftMps: 2 }]);
    b.step(100);
    expect(b.visAt(1200)).toBeLessThan(80);
    expect(b.visAt(1000)).toBeGreaterThan(1000);
  });
});

describe('simulated peers', () => {
  it('slow down in fog like the advice says', () => {
    expect(prudentKmh(40, 80)).toBeLessThan(40);
    expect(prudentKmh(2000, 80)).toBe(80);
  });

  it('report the true field with noise, as simulated-peer, at their own cadence', () => {
    const rand = seeded(42);
    const banks = new FogBanks([{ id: 'x', centerM: 3000, halfWidthM: 400, edgeM: 100, coreVisM: 60, driftMps: 0 }]);
    const peers = makePeers('t', [3000, 9000], rand);
    const reports = [];
    for (let t = 0; t < 30; t += 0.5) {
      stepPeers(peers, 0.5, (a) => banks.visAt(a), 70000);
      reports.push(...duePeerReports(peers, t, 1_700_000_000_000 + t * 1000, (a) => banks.visAt(a), () => ({ pos: { lat: 29, lon: 77 }, headingDeg: -5 }), rand));
    }
    expect(reports.length).toBeGreaterThan(6);
    expect(reports.every((r) => r.source === 'simulated-peer' && r.headingDeg >= 0 && r.headingDeg < 360)).toBe(true);
    const inFog = reports.filter((r) => r.carId.endsWith('-1'));
    const med = inFog.map((r) => r.visibilityM).sort((a, b) => a - b)[Math.floor(inFog.length / 2)];
    expect(med).toBeGreaterThan(40); expect(med).toBeLessThan(110);
    const clear = reports.filter((r) => r.carId.endsWith('-2'));
    expect(Math.min(...clear.map((r) => r.visibilityM))).toBeGreaterThan(400);
  });
});
