/// <reference lib="webworker" />
// Vision worker: runs the deterministic estimator + tail-light detector off the main thread.
import { estimateVisibility } from '../../shared/src/visibility';
import { detectTailLights } from '../../shared/src/lights';
import type { CameraModel, LightDetection, VisibilityEstimate } from '../../shared/src/types';

export interface VisionRequest {
  id: number;
  width: number; height: number; data: Uint8ClampedArray;
  cam: CameraModel;
  /** Phone frames are sRGB-encoded: undo the gamma so I = J·t + A·(1−t) holds (sim frames are already linear). */
  linearize?: boolean;
  gain?: number;
}
export interface VisionResponse { id: number; est: VisibilityEstimate; lights: LightDetection[]; ms: number; error?: string }

const LUT = new Uint8ClampedArray(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  const lin = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  LUT[i] = Math.round(Math.min(1, lin * 2.2) * 255); // linearise + fixed exposure so airlight lands mid-range
}

export function process(req: VisionRequest): VisionResponse {
  const t0 = performance.now();
  let data = req.data;
  if (req.linearize) {
    const out = new Uint8ClampedArray(data.length);
    for (let i = 0; i < data.length; i += 4) { out[i] = LUT[data[i]]; out[i + 1] = LUT[data[i + 1]]; out[i + 2] = LUT[data[i + 2]]; out[i + 3] = 255; }
    data = out;
  }
  const img = { width: req.width, height: req.height, data };
  const est = estimateVisibility(img, req.cam);
  let lights: LightDetection[] = [];
  try { lights = detectTailLights(img, req.cam); } catch { lights = []; }
  return { id: req.id, est, lights, ms: performance.now() - t0 };
}

const isWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;
if (isWorker) {
  self.onmessage = (e: MessageEvent<VisionRequest>) => {
    try { (self as unknown as Worker).postMessage(process(e.data)); }
    catch (err) { (self as unknown as Worker).postMessage({ id: e.data.id, est: null, lights: [], ms: 0, error: String(err) }); }
  };
}
