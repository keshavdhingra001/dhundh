import { describe, expect, it } from 'vitest';
import { detectTailLights, occlusionBoxes } from '../src/lights.js';
import { syntheticFogFrame, type SynthVehicle } from './synth.js';

const pairs = (vis: number, vehicles: SynthVehicle[], extra: object = {}) => {
  const fr = syntheticFogFrame({ visibilityM: vis, vehicles, ...extra });
  return { fr, det: detectTailLights(fr.image, fr.cam) };
};

describe('detectTailLights', () => {
  it('finds a car ahead at 10 / 20 / 30 m in clear air with distance within 15 %', () => {
    for (const d of [10, 20, 30]) {
      const { det } = pairs(2000, [{ distanceM: d }]);
      const p = det.filter((l) => l.kind === 'tail-light-pair');
      expect(p).toHaveLength(1);
      expect(Math.abs(p[0].distanceM! / d - 1)).toBeLessThan(0.15);
    }
  });

  it('separates two cars side by side and a truck in the next lane (no cross-pairing)', () => {
    const { det, fr } = pairs(150, [{ distanceM: 20 }, { distanceM: 20, lateralM: 3.5 }, { distanceM: 14, lateralM: -3.5, widthM: 2.5, heightM: 3.2, lightSpacingM: 1.5 }]);
    const p = det.filter((l) => l.kind === 'tail-light-pair');
    expect(p).toHaveLength(3);
    const dists = p.map((l) => l.distanceM!).sort((a, b) => a - b);
    expect(Math.abs(dists[0] / 14 - 1)).toBeLessThan(0.15);
    expect(Math.abs(dists[1] / 20 - 1)).toBeLessThan(0.15);
    expect(Math.abs(dists[2] / 20 - 1)).toBeLessThan(0.15);
    // each box contains the true centre of one vehicle's lamp pair
    for (const t of fr.lights) {
      expect(p.some((l) => t.x >= l.x - 1 && t.x <= l.x + l.w + 1 && t.y >= l.y - 2 && t.y <= l.y + l.h + 2)).toBe(true);
    }
  });

  it('sees fog-dimmed lights inside the visibility, not beyond it (honest about fog)', () => {
    // 50 m fog: a car at 25 m (t = 0.14) is found; one at 90 m (t = 0.001) has vanished into the airlight
    const { det } = pairs(50, [{ distanceM: 25 }, { distanceM: 90, lateralM: 3.5 }]);
    const p = det.filter((l) => l.kind === 'tail-light-pair');
    expect(p).toHaveLength(1);
    expect(Math.abs(p[0].distanceM! / 25 - 1)).toBeLessThan(0.15);
  });

  it('works at night (dark airlight)', () => {
    const { det } = pairs(100, [{ distanceM: 18 }, { distanceM: 35, lateralM: 3.5 }], { airlight: 40, illumination: 0.15, noiseSigma: 4 });
    const p = det.filter((l) => l.kind === 'tail-light-pair').map((l) => l.distanceM!).sort((a, b) => a - b);
    expect(p).toHaveLength(2);
    expect(Math.abs(p[0] / 18 - 1)).toBeLessThan(0.15);
    expect(Math.abs(p[1] / 35 - 1)).toBeLessThan(0.2);
  });

  it('a lone lamp (motorcycle) is a single light with a ground-model distance', () => {
    const { det } = pairs(300, [{ distanceM: 15, widthM: 0.7, heightM: 1.2, lightSpacingM: 0.001, lightSizeM: [0.15, 0.12] }]);
    expect(det.filter((l) => l.kind === 'tail-light-pair')).toHaveLength(0);
    const s = det.filter((l) => l.kind === 'single-light');
    expect(s.length).toBeGreaterThanOrEqual(1);
    expect(s[0].distanceM).not.toBeNull();
    expect(Math.abs(s[0].distanceM! / 15 - 1)).toBeLessThan(0.3);
  });

  it('no false positives on empty fog, clear road or white headlights', () => {
    for (const vis of [30, 100, 2000]) for (const seed of [1, 2, 3]) {
      expect(pairs(vis, [], { seed }).det).toEqual([]);
    }
    const white = pairs(100, [{ distanceM: 15, lightRadiance: [1400, 1400, 1300] }]).det;
    expect(white).toEqual([]);
  });

  it('occlusionBoxes cover the vehicle body', () => {
    const { det, fr } = pairs(200, [{ distanceM: 20 }]);
    const [box] = occlusionBoxes(det, fr.cam, fr.image.height);
    const pxPerM = fr.cam.focalPx / 20;
    expect(box.w).toBeGreaterThan(1.8 * pxPerM);
    expect(box.y + box.h).toBeGreaterThanOrEqual(Math.floor(fr.cam.horizonRow + 1.3 * pxPerM));
    expect(box.y).toBeLessThanOrEqual(fr.cam.horizonRow - 0.2 * pxPerM);
  });

  it('is fast (< 2 ms for 320×180)', () => {
    const { fr } = pairs(100, [{ distanceM: 20 }, { distanceM: 30, lateralM: 3.5 }]);
    for (let i = 0; i < 20; i++) detectTailLights(fr.image, fr.cam);
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) detectTailLights(fr.image, fr.cam);
    expect((performance.now() - t0) / 50).toBeLessThan(2);
  });
});
