// Tail-light detection: red emissive blobs, paired by geometry.
//
// 1. Mask: R high and R ≫ max(G, B). Fog adds grey airlight to everything, so the test is on the red EXCESS
//    (R − max(G,B)) and ratio, not on hue alone; lights beyond the visibility distance fade into the
//    airlight and are (correctly) not found — the camera cannot see through fog, and we never pretend to.
// 2. 8-connected components → blobs (bbox, area, intensity-weighted centroid).
// 3. Pairing: two blobs on (nearly) the same row, similar size, separated by dx pixels. A car's lamps are
//    ~1.5 m apart, so d = f·1.5/dx. Geometric consistency check: with that d, the lamps' row implies a lamp
//    height h = H_cam − (y − y_h)·d/f, which must be plausible (−0.3 … 2.2 m). The pair whose implied height
//    is closest to a typical 0.9 m wins first (resolves cross-pairings of two cars side by side).
// 4. Unpaired blobs are reported as 'single-light' (motorcycles, a lamp hidden by fog/dirt) with a distance
//    from the ground model assuming the lamp is 0.9 m above the road, or null if too close to the horizon.
import type { CameraModel, GrayOrRgbaImage, LightDetection } from './types.js';

export const LIGHT_SPACING_M = 1.5;
export const LIGHT_HEIGHT_M = 0.9;

export interface LightOptions {
  minRed?: number;      // minimum R (default 110)
  minExcess?: number;   // minimum R − max(G,B) (default 25)
  minRatio?: number;    // minimum R / max(G,B) (default 1.2)
  maxResults?: number;  // default 16
}

interface Blob { x0: number; y0: number; x1: number; y1: number; area: number; sx: number; sy: number; sw: number; peak: number }

let maskBuf = new Uint8Array(0);
let labelBuf = new Int32Array(0);

export function detectTailLights(img: GrayOrRgbaImage, cam: CameraModel, opts: LightOptions = {}): LightDetection[] {
  const W = img.width | 0, H = img.height | 0, px = img.data;
  const minRed = opts.minRed ?? 110, minEx = opts.minExcess ?? 25, minRatio = opts.minRatio ?? 1.2;
  const N = W * H;
  if (N <= 0 || px.length < N * 4) return [];
  if (maskBuf.length < N) { maskBuf = new Uint8Array(N); labelBuf = new Int32Array(N); }
  const mask = maskBuf, label = labelBuf;
  const { horizonRow: hr, focalPx: f, cameraHeightM: hc } = cam;
  // lamps are below ~2.5 m: search from a little above the horizon down
  const yStart = Math.max(0, Math.floor(hr - Math.max(8, H * 0.08)));
  for (let p = 0; p < yStart * W; p++) mask[p] = 0;
  for (let p = yStart * W, i = p * 4; p < N; p++, i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2];
    const m = g > b ? g : b;
    mask[p] = r >= minRed && r - m >= minEx && r >= minRatio * m ? 1 : 0;
  }

  // connected components (8-neighbourhood), iterative flood fill
  label.fill(0, 0, N);
  const blobs: Blob[] = [];
  const stack: number[] = [];
  const maxArea = Math.max(64, N * 0.02);
  for (let p = yStart * W; p < N; p++) {
    if (!mask[p] || label[p]) continue;
    const id = blobs.length + 1;
    const bl: Blob = { x0: W, y0: H, x1: -1, y1: -1, area: 0, sx: 0, sy: 0, sw: 0, peak: 0 };
    label[p] = id; stack.push(p);
    while (stack.length) {
      const q = stack.pop() as number;
      const x = q % W, y = (q - x) / W;
      const i = q * 4;
      const r = px[i], m = px[i + 1] > px[i + 2] ? px[i + 1] : px[i + 2];
      const wgt = r - m + 1;
      bl.area++; bl.sx += x * wgt; bl.sy += y * wgt; bl.sw += wgt;
      if (r > bl.peak) bl.peak = r;
      if (x < bl.x0) bl.x0 = x; if (x > bl.x1) bl.x1 = x;
      if (y < bl.y0) bl.y0 = y; if (y > bl.y1) bl.y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < yStart || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          const qq = yy * W + xx;
          if (mask[qq] && !label[qq]) { label[qq] = id; stack.push(qq); }
        }
      }
    }
    if (bl.area <= maxArea) blobs.push(bl);
    else blobs.push({ ...bl, area: -1 }); // keep ids aligned, mark as rejected (red sign, brake-lit wall…)
  }
  const cand = blobs.filter((b) => b.area > 0).map((b) => ({
    ...b, cx: b.sx / b.sw, cy: b.sy / b.sw, w: b.x1 - b.x0 + 1, h: b.y1 - b.y0 + 1,
  }));

  // candidate pairs
  type C = (typeof cand)[number];
  const pairs: { a: C; b: C; score: number; d: number }[] = [];
  for (let i = 0; i < cand.length; i++) {
    for (let j = i + 1; j < cand.length; j++) {
      const a = cand[i], b = cand[j];
      const dx = Math.abs(a.cx - b.cx);
      const hAvg = (a.h + b.h) / 2, wMax = Math.max(a.w, b.w);
      const dy = Math.abs(a.cy - b.cy);
      if (dx < 2.5 || dy > Math.max(1.5, 0.6 * hAvg)) continue;
      if (wMax > 0.75 * dx) continue;                          // lamps are small relative to their spacing
      const ar = Math.max(a.area, b.area) / Math.min(a.area, b.area);
      if (ar > 4 && Math.max(a.area, b.area) > 6) continue;    // very different sizes: not a pair
      const d = (f * LIGHT_SPACING_M) / dx;
      if (d < 2 || d > 400) continue;
      const yl = (a.cy + b.cy) / 2;
      const hLamp = hc - ((yl - hr) * d) / f;
      if (hLamp < -0.3 || hLamp > 2.2) continue;
      const score = Math.abs(hLamp - LIGHT_HEIGHT_M) + dy / Math.max(1, hAvg) * 0.5 + Math.log(ar) * 0.3;
      pairs.push({ a, b, score, d });
    }
  }
  pairs.sort((p, q) => p.score - q.score);
  const used = new Set<C>();
  const out: LightDetection[] = [];
  for (const p of pairs) {
    if (used.has(p.a) || used.has(p.b)) continue;
    used.add(p.a); used.add(p.b);
    const x0 = Math.min(p.a.x0, p.b.x0), x1 = Math.max(p.a.x1, p.b.x1);
    const y0 = Math.min(p.a.y0, p.b.y0), y1 = Math.max(p.a.y1, p.b.y1);
    out.push({ x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, distanceM: Math.round(p.d * 10) / 10, kind: 'tail-light-pair' });
  }
  for (const c of cand) {
    if (used.has(c)) continue;
    const off = c.cy - hr;
    const d = off >= 1 ? (f * (hc - LIGHT_HEIGHT_M)) / off : null;
    out.push({ x: c.x0, y: c.y0, w: c.w, h: c.h, distanceM: d !== null && d < 400 ? Math.round(d * 10) / 10 : null, kind: 'single-light' });
  }
  out.sort((p, q) => (p.kind === q.kind ? 0 : p.kind === 'tail-light-pair' ? -1 : 1) || (p.distanceM ?? 1e9) - (q.distanceM ?? 1e9));
  return out.slice(0, opts.maxResults ?? 16);
}

/**
 * Vehicle boxes implied by tail-light pairs (lamp pair ≈ 1.5 m apart, body ~1.9 m wide, lamps ~0.9 m above
 * the road, roof ≤ ~3.5 m for trucks). Feed to estimateVisibility({ exclude }) so vehicles ahead do not
 * masquerade as "clear air" in the ground strip.
 */
export function occlusionBoxes(lights: LightDetection[], cam: CameraModel, imgH = Infinity): { x: number; y: number; w: number; h: number }[] {
  const out: { x: number; y: number; w: number; h: number }[] = [];
  for (const l of lights) {
    if (l.kind !== 'tail-light-pair' || !l.distanceM) continue;
    const pxPerM = cam.focalPx / l.distanceM;
    const cx = l.x + l.w / 2;
    const half = 1.1 * pxPerM;
    const yGround = cam.horizonRow + cam.cameraHeightM * pxPerM;
    const yTop = cam.horizonRow + (cam.cameraHeightM - 3.5) * pxPerM;
    out.push({ x: Math.floor(cx - half), y: Math.floor(yTop), w: Math.ceil(2 * half) + 1, h: Math.min(imgH, Math.ceil(yGround + 1)) - Math.floor(yTop) });
  }
  return out;
}
