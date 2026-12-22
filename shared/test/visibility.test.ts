import { describe, expect, it } from 'vitest';
import { estimateVisibility, smoothVisibility } from '../src/visibility.js';
import { detectTailLights, occlusionBoxes } from '../src/lights.js';
import { syntheticFogFrame, type SynthOptions } from './synth.js';
import type { VisibilityEstimate } from '../src/types.js';

const SEEDS = [1, 2, 3, 4, 5, 6];
const run = (o: SynthOptions) => { const fr = syntheticFogFrame(o); return estimateVisibility(fr.image, fr.cam); };
const relErr = (est: number, truth: number) => est / truth - 1;

// Measured accuracy, estimate/true − 1 (320×180, f = 260 px, camera 1.3 m, horizon row 72, σ = 2 noise; 6 random
// scenes each: textured asphalt, lane markings, soil shoulders, random dark patches). Re-printed on every run.
//
//   vis_m  scene          seed1   seed2   seed3   seed4   seed5   seed6   worst
//      25  sky            -4.4%   -0.4%    6.0%   -5.2%    0.0%   -6.4%    6.4%
//      25  treeline       -6.4%   -2.4%    3.2%   -6.8%   -2.4%   -8.0%    8.0%
//      25  sky+car20m     -4.8%   -0.4%    5.6%   -5.6%   -0.4%   -6.8%    6.8%
//      50  sky            -3.8%   -0.6%    5.2%   -4.6%    0.4%   -5.6%    5.6%
//      50  treeline       -5.4%   -2.0%    3.6%   -6.0%   -1.4%   -6.8%    6.8%
//      50  sky+car20m     -4.8%   -1.4%    4.6%   -5.2%   -0.2%   -6.4%    6.4%
//     100  sky            -2.3%   -2.5%    3.5%   -4.3%   -0.3%   -5.2%    5.2%
//     100  treeline       -4.4%   -4.5%    1.3%   -6.5%   -2.5%   -7.2%    7.2%
//     100  sky+car20m     -4.0%   -3.4%    3.3%   -5.4%   -0.7%   -6.9%    6.9%
//     200  sky            -0.5%   -3.7%    2.6%   -4.3%   -1.7%   -5.0%    5.0%
//     200  treeline       -0.8%   -3.7%    5.0%   -5.9%   -0.7%   -7.6%    7.6%
//     200  sky+car20m     -1.8%   -3.3%    4.3%   -3.8%   -0.7%   -5.8%    5.8%
//     400  sky             0.8%   -4.6%    3.0%   -4.2%   -3.4%   -6.2%    6.2%
//     400  treeline        3.2%   -5.7%    6.5%   -5.0%   -1.6%   -9.0%    9.0%
//     400  sky+car20m      3.2%    0.4%   13.0%   -1.0%    4.0%   -4.4%   13.0%
//   (sky+car20m: a car 20 m ahead in the ground strip, masked with the boxes from its detected tail lights)
//   clear air (2000 m, 10 000 m) with sky: ≥ 1900 m.   Night (A = 40, σ = 4) 25–100 m: within ±10 %.

describe('estimateVisibility on synthetic Koschmieder frames', () => {
  it('recovers visibility 25–400 m within ±25 % (prints the error table)', () => {
    const table: string[] = ['vis_m  scene       ' + SEEDS.map((s) => `seed${s}`.padStart(8)).join('') + '   worst'];
    const failures: string[] = [];
    for (const vis of [25, 50, 100, 200, 400]) {
      for (const scene of ['sky', 'treeline', 'sky+car20m'] as const) {
        const errs = SEEDS.map((seed) => {
          const fr = syntheticFogFrame({ visibilityM: vis, seed, sky: scene !== 'treeline',
            vehicles: scene === 'sky+car20m' ? [{ distanceM: 20, lateralM: -0.5 }] : [] });
          const exclude = scene === 'sky+car20m' ? occlusionBoxes(detectTailLights(fr.image, fr.cam), fr.cam, fr.image.height) : undefined;
          const e = estimateVisibility(fr.image, fr.cam, { exclude });
          const err = relErr(e.visibilityM, vis);
          if (!(Math.abs(err) < 0.25)) failures.push(`${vis} m ${scene} seed ${seed}: ${(err * 100).toFixed(1)}%`);
          return err;
        });
        const worst = Math.max(...errs.map(Math.abs));
        table.push(`${String(vis).padStart(5)}  ${scene.padEnd(12)}` +
          errs.map((e) => `${(e * 100).toFixed(1)}%`.padStart(8)).join('') + `${(worst * 100).toFixed(1).padStart(7)}%`);
      }
    }
    console.log('\nVisibility estimator accuracy (estimate/true − 1), 320×180 synthetic frames:\n' + table.join('\n') + '\n');
    expect(failures).toEqual([]);
  });

  it('stays within ±25 % at night (airlight 40, illumination 0.15, σ = 4)', () => {
    for (const vis of [25, 50, 100]) {
      for (const seed of [1, 2, 3]) {
        const e = run({ visibilityM: vis, seed, airlight: 40, illumination: 0.15, noiseSigma: 4 });
        expect(Math.abs(relErr(e.visibilityM, vis))).toBeLessThan(0.25);
      }
    }
  });

  it('occlusion: a car 24 m ahead in 400 m fog hides the far ground; tail-light boxes fix it', () => {
    const fr = syntheticFogFrame({ visibilityM: 400, seed: 3, vehicles: [{ distanceM: 24, lateralM: -1 }] });
    const lights = detectTailLights(fr.image, fr.cam);
    expect(lights[0]).toMatchObject({ kind: 'tail-light-pair' });
    const e = estimateVisibility(fr.image, fr.cam, { exclude: occlusionBoxes(lights, fr.cam, fr.image.height) });
    expect(Math.abs(relErr(e.visibilityM, 400))).toBeLessThan(0.25);
  });

  it('clear air returns ≥ 800 m (sky in view)', () => {
    for (const vis of [2000, 10000]) {
      for (const seed of SEEDS) {
        const e = run({ visibilityM: vis, seed });
        expect(e.visibilityM).toBeGreaterThanOrEqual(800);
      }
    }
  });

  it('clear air without a sky never claims dense fog with confidence', () => {
    for (const vis of [2000, 10000]) {
      for (const seed of SEEDS) {
        const e = run({ visibilityM: vis, sky: false, seed, vehicles: seed % 3 === 0 ? [{ distanceM: 15 + seed * 3, lateralM: -1 }] : [] });
        expect(e.visibilityM >= 300 || e.confidence < 0.35).toBe(true);
      }
    }
  });

  it('confidence drops for noisy, low-contrast (night) and unidentifiable frames', () => {
    const clean = run({ visibilityM: 50, seed: 1 });
    const noisy = run({ visibilityM: 50, seed: 1, noiseSigma: 14 });
    const night = run({ visibilityM: 50, seed: 1, airlight: 40, illumination: 0.15, noiseSigma: 4 });
    const flat = run({ visibilityM: 100, seed: 1, airlight: 90, illumination: 1.2, noiseSigma: 6, textureContrast: 0.3 });
    expect(clean.confidence).toBeGreaterThan(0.9);
    expect(noisy.confidence).toBeLessThan(clean.confidence - 0.2);
    expect(night.confidence).toBeLessThan(clean.confidence - 0.2);
    expect(flat.confidence).toBeLessThan(clean.confidence - 0.2);
    const blank = estimateVisibility({ width: 320, height: 180, data: new Uint8ClampedArray(320 * 180 * 4).fill(128) },
      { horizonRow: 72, focalPx: 260, cameraHeightM: 1.3 });
    expect(blank.confidence).toBeLessThan(0.1);
  });

  it('reports a sane airlight, interval and metadata', () => {
    const e = run({ visibilityM: 100, seed: 2 });
    expect(e.method).toBe('dark-channel-ground-fit');
    expect(e.airlight).toBeGreaterThan(190); expect(e.airlight).toBeLessThan(215); // synthetic A ≈ 205
    expect(3.912 / e.beta).toBeCloseTo(e.visibilityM, 0);
    expect(e.rowsUsed).toBeGreaterThan(30);
    expect(e.skyUsed).toBe(true);
    const [lo, hi] = e.visibilityRangeM!;
    expect(lo).toBeLessThanOrEqual(e.visibilityM + 0.5); expect(hi).toBeGreaterThanOrEqual(e.visibilityM - 0.5);
  });

  it('degenerate inputs fail safe (confidence 0)', () => {
    const cam = { horizonRow: 72, focalPx: 260, cameraHeightM: 1.3 };
    expect(estimateVisibility({ width: 4, height: 4, data: new Uint8Array(64) }, cam).confidence).toBe(0);
    const fr = syntheticFogFrame({ visibilityM: 50 });
    expect(estimateVisibility(fr.image, { ...cam, horizonRow: 178 }).confidence).toBe(0);
    expect(estimateVisibility(fr.image, { ...cam, focalPx: 0 }).confidence).toBe(0);
  });

  it('is fast: 320×180 in < 8 ms (median, warm)', () => {
    const frames = [25, 100, 400, 2000].map((v) => syntheticFogFrame({ visibilityM: v, vehicles: [{ distanceM: 20 }] }));
    for (let i = 0; i < 10; i++) for (const f of frames) estimateVisibility(f.image, f.cam);
    const ts: number[] = [];
    for (let i = 0; i < 15; i++) for (const f of frames) { const t0 = performance.now(); estimateVisibility(f.image, f.cam); ts.push(performance.now() - t0); }
    ts.sort((a, b) => a - b);
    const med = ts[ts.length >> 1];
    console.log(`estimateVisibility 320×180: median ${med.toFixed(2)} ms, p90 ${ts[Math.floor(ts.length * 0.9)].toFixed(2)} ms`);
    expect(med).toBeLessThan(8);
  });
});

describe('smoothVisibility', () => {
  const e = (v: number, c: number): VisibilityEstimate => ({ visibilityM: v, beta: 3.912 / v, confidence: c, airlight: 200, rowsUsed: 50, method: 'dark-channel-ground-fit' });
  it('starts at the first estimate and ignores zero-confidence frames', () => {
    expect(smoothVisibility(null, e(120, 0.5), 0.2)).toBe(120);
    expect(smoothVisibility(300, e(40, 0), 5)).toBe(300);
  });
  it('moves 1 − 1/e of the way (in log space) after one time constant at full confidence', () => {
    const v = smoothVisibility(400, e(100, 1), 2);
    expect(Math.log(400 / v) / Math.log(400 / 100)).toBeCloseTo(1 - Math.exp(-1), 6);
    // half the confidence → half the rate
    const h = smoothVisibility(400, e(100, 0.5), 4);
    expect(h).toBeCloseTo(v, 6);
  });
  it('converges and clamps', () => {
    let v: number | null = null;
    for (let i = 0; i < 200; i++) v = smoothVisibility(v, e(60, 0.9), 0.2);
    expect(v!).toBeCloseTo(60, 3);
    expect(smoothVisibility(1, e(3, 1), 100)).toBe(5);
  });
});

describe('runVisibilitySelfTest (the web self-test page)', () => {
  it('passes', async () => {
    const { runVisibilitySelfTest } = await import('../src/selftest.js');
    const r = runVisibilitySelfTest();
    expect(r.rows.length).toBe(36);
    expect(r.passed).toBe(true);
    expect(r.worstAbsErrorPct).toBeLessThan(25);
  });
});

describe('grey input', () => {
  it('accepts a 1-byte-per-pixel grey image', () => {
    const fr = syntheticFogFrame({ visibilityM: 80, seed: 2 });
    const n = fr.image.width * fr.image.height;
    const g = new Uint8ClampedArray(n);
    for (let p = 0; p < n; p++) g[p] = Math.min(fr.image.data[p * 4], fr.image.data[p * 4 + 1], fr.image.data[p * 4 + 2]);
    const e = estimateVisibility({ width: fr.image.width, height: fr.image.height, data: g }, fr.cam);
    expect(Math.abs(e.visibilityM / 80 - 1)).toBeLessThan(0.25);
    expect(detectTailLights({ width: fr.image.width, height: fr.image.height, data: g }, fr.cam)).toEqual([]);
  });
});
