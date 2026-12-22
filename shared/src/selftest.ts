// In-app self-test: renders synthetic Koschmieder frames and runs the estimator on them, so the web app can show
// "this is how accurate the engine is" live in the browser (same code path as the unit tests).
import { syntheticFogFrame, type SynthOptions } from './synth.js';
import { estimateVisibility } from './visibility.js';
import { detectTailLights, occlusionBoxes } from './lights.js';

export interface SelfTestRow {
  visibilityM: number; scene: 'sky' | 'treeline' | 'sky+car20m' | 'night'; seed: number;
  estimateM: number; errorPct: number; confidence: number; ms: number;
}

export interface SelfTestResult { rows: SelfTestRow[]; worstAbsErrorPct: number; medianMs: number; passed: boolean }

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Default: 36 frames (5 visibilities × 3 day scenes × 2 seeds, plus night at 25/50/100 m × 2), ~0.3 s. Pass = all within ±25 %. */
export function runVisibilitySelfTest(opts: { visibilities?: number[]; seeds?: number[]; width?: number; height?: number } = {}): SelfTestResult {
  const vis = opts.visibilities ?? [25, 50, 100, 200, 400];
  const seeds = opts.seeds ?? [1, 2];
  const scenes: SelfTestRow['scene'][] = ['sky', 'treeline', 'sky+car20m', 'night'];
  const rows: SelfTestRow[] = [];
  for (const v of vis) for (const scene of scenes) for (const seed of seeds) {
    if (scene === 'night' && v > 100) continue;
    const o: SynthOptions = { visibilityM: v, seed, width: opts.width, height: opts.height, sky: scene !== 'treeline' };
    if (scene === 'sky+car20m') o.vehicles = [{ distanceM: 20, lateralM: -0.5 }];
    if (scene === 'night') Object.assign(o, { airlight: 40, illumination: 0.15, noiseSigma: 4 });
    const fr = syntheticFogFrame(o);
    const t0 = now();
    const exclude = scene === 'sky+car20m' ? occlusionBoxes(detectTailLights(fr.image, fr.cam), fr.cam, fr.image.height) : undefined;
    const e = estimateVisibility(fr.image, fr.cam, { exclude });
    const ms = now() - t0;
    rows.push({ visibilityM: v, scene, seed, estimateM: e.visibilityM, errorPct: Math.round((e.visibilityM / v - 1) * 1000) / 10, confidence: e.confidence, ms: Math.round(ms * 100) / 100 });
  }
  const worst = Math.max(...rows.map((r) => Math.abs(r.errorPct)));
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  return { rows, worstAbsErrorPct: worst, medianMs: ms[ms.length >> 1], passed: worst < 25 };
}
