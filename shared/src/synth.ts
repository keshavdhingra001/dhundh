// Synthetic fog-frame renderer. Pure TS (no DOM), deterministic (seeded).
//
// Renders a flat textured ground plane (asphalt road with lane markings, soil shoulders, random dark
// patches), optional vehicles (rear faces, with emissive tail lights), and a sky or a distant tree line,
// through the same flat-ground pinhole model the estimator uses, then applies Koschmieder's law
//     I = J·t + A·(1 − t),   t = exp(−β·d)
// per sample, with 4× vertical supersampling (pixels integrate over their footprint), sensor noise and
// 8-bit quantisation. Used by the tests and by the web app's self-test page.
import type { CameraModel, GrayOrRgbaImage } from './types.js';

export interface SynthVehicle {
  distanceM: number;          // ground distance to the rear face
  lateralM?: number;          // centre offset, + is right
  widthM?: number;            // default 1.8 (car); trucks ~2.5
  heightM?: number;           // default 1.5
  color?: [number, number, number]; // albedo of the body
  tailLights?: boolean;       // default true
  lightSpacingM?: number;     // centre-to-centre, default 1.5
  lightHeightM?: number;      // above ground, default 0.9
  lightSizeM?: [number, number]; // w,h default [0.22, 0.14]
  lightRadiance?: [number, number, number]; // emissive, unclamped, default [1400, 70, 50]
}

export interface SynthOptions {
  width?: number; height?: number;
  cam?: CameraModel;
  visibilityM: number;        // meteorological optical range; β = 3.912/visibilityM
  airlight?: number | [number, number, number]; // default [205, 208, 212] (daytime fog)
  illumination?: number;      // scales ground/vehicle albedo (1 = day, ~0.15 = night)
  noiseSigma?: number;        // per-channel gaussian noise, default 2
  seed?: number;
  sky?: boolean;              // true: open sky above horizon; false: tree line / buildings
  treeDistanceM?: number;     // when sky=false, default 150
  roadHalfWidthM?: number;    // default 3.6 (two lanes)
  darkObjectDensity?: number; // probability per 4×4 m ground cell of a dark patch, default 0.04
  textureContrast?: number;   // multiplies ground texture amplitude, default 1
  vehicles?: SynthVehicle[];
}

export interface SynthFrame {
  image: GrayOrRgbaImage;
  cam: CameraModel;
  truth: { visibilityM: number; beta: number; airlight: [number, number, number] };
  /** Ground-truth tail-light pair centres (pixel coordinates) for the rendered vehicles. */
  lights: { x: number; y: number; distanceM: number }[];
}

export const DEFAULT_SYNTH_CAM: CameraModel = { horizonRow: 72, focalPx: 260, cameraHeightM: 1.3 };

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul(iz | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function valueNoise(x: number, z: number, seed: number): number {
  const ix = Math.floor(x), iz = Math.floor(z);
  const fx = x - ix, fz = z - iz;
  const sx = fx * fx * (3 - 2 * fx), sz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz, seed), b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed), d = hash2(ix + 1, iz + 1, seed);
  return a + (b - a) * sx + (c - a) * sz + (a - b - c + d) * sx * sz;
}

/** Ground albedo (0..255 per channel) at lateral X, forward Z (metres). Writes into out. */
function groundAlbedo(X: number, Z: number, roadHalf: number, darkDensity: number, tc: number, seed: number, out: Float64Array): void {
  const ax = Math.abs(X);
  // random dark patches (oil, potholes, shadows, debris)
  const cx = Math.floor(X / 4), cz = Math.floor(Z / 4);
  if (hash2(cx, cz, seed + 11) < darkDensity) {
    const ox = (cx + 0.2 + 0.6 * hash2(cx, cz, seed + 12)) * 4, oz = (cz + 0.2 + 0.6 * hash2(cx, cz, seed + 13)) * 4;
    const r = 0.4 + 0.8 * hash2(cx, cz, seed + 14);
    if ((X - ox) ** 2 + (Z - oz) ** 2 < r * r) { out[0] = 18; out[1] = 17; out[2] = 16; return; }
  }
  if (ax < roadHalf) {
    // lane markings: dashed centre line (3 m on, 6 m off), solid edge lines
    if (ax < 0.08 && ((Z % 9) + 9) % 9 < 3) { out[0] = 215; out[1] = 215; out[2] = 205; return; }
    if (ax > roadHalf - 0.18) { out[0] = 205; out[1] = 205; out[2] = 195; return; }
    const g = 72 + tc * (34 * (valueNoise(X / 0.6, Z / 0.6, seed) - 0.5) + 14 * (valueNoise(X / 0.12, Z / 0.12, seed + 3) - 0.5)
      + 20 * (valueNoise(X / 5, Z / 5, seed + 7) - 0.5));
    out[0] = g * 1.02; out[1] = g; out[2] = g * 0.96;
    return;
  }
  // soil / dry grass shoulders
  const k = 0.75 + tc * 0.5 * valueNoise(X / 1.5, Z / 1.5, seed + 5);
  const grassy = valueNoise(X / 7, Z / 7, seed + 9);
  out[0] = (105 - 25 * grassy) * k; out[1] = (92 + 5 * grassy) * k; out[2] = (62 - 10 * grassy) * k;
}

export function syntheticFogFrame(o: SynthOptions): SynthFrame {
  const W = o.width ?? 320, H = o.height ?? 180;
  const cam = o.cam ?? DEFAULT_SYNTH_CAM;
  const beta = 3.912 / o.visibilityM;
  const A: [number, number, number] = typeof o.airlight === 'number' ? [o.airlight, o.airlight, o.airlight] : (o.airlight ?? [205, 208, 212]);
  const illum = o.illumination ?? 1;
  const sigma = o.noiseSigma ?? 2;
  const seed = o.seed ?? 1;
  const sky = o.sky ?? true;
  const treeD = o.treeDistanceM ?? 150;
  const roadHalf = o.roadHalfWidthM ?? 3.6;
  const darkDensity = o.darkObjectDensity ?? 0.04;
  const tc = o.textureContrast ?? 1;
  const vehicles = [...(o.vehicles ?? [])].sort((a, b) => b.distanceM - a.distanceM); // far → near (painter)
  const { horizonRow: hr, focalPx: f, cameraHeightM: hc } = cam;
  const cx0 = W / 2;
  const rad = new Float64Array(W * H * 3); // linear radiance after fog
  const alb = new Float64Array(3);
  const SS = 4;

  // --- ground / sky / tree line, 4× vertical supersampling
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0;
      for (let s = 0; s < SS; s++) {
        const yy = y + (s + 0.5) / SS - 0.5;
        const dy = yy - hr;
        if (dy > 0) {
          const d = (f * hc) / dy;
          const X = ((x - cx0) * d) / f;
          groundAlbedo(X, d, roadHalf, darkDensity, tc, seed, alb);
          const t = Math.exp(-beta * d);
          r += alb[0] * illum * t + A[0] * (1 - t);
          g += alb[1] * illum * t + A[1] * (1 - t);
          b += alb[2] * illum * t + A[2] * (1 - t);
        } else if (sky) {
          // fog-filled sky: airlight, very slightly brighter with elevation
          const k = 1 + 0.0006 * Math.min(60, -dy);
          r += A[0] * k; g += A[1] * k; b += A[2] * k;
        } else {
          // tree line / buildings at treeD up to a ragged top, then sky
          const top = hr - (f * (8 + 6 * valueNoise(x / 9, 0, seed + 21)) / treeD);
          if (yy > top) {
            const t = Math.exp(-beta * treeD);
            const v = (22 + 26 * valueNoise(x / 2.5, yy / 2.5, seed + 23)) * illum;
            r += v * 0.9 * t + A[0] * (1 - t); g += v * t + A[1] * (1 - t); b += v * 0.8 * t + A[2] * (1 - t);
          } else { r += A[0]; g += A[1]; b += A[2]; }
        }
      }
      const i = (y * W + x) * 3;
      rad[i] = r / SS; rad[i + 1] = g / SS; rad[i + 2] = b / SS;
    }
  }

  // --- vehicles: rear faces as rectangles, area-weighted coverage, then tail lights (emissive)
  const lights: SynthFrame['lights'] = [];
  const paintRect = (x0: number, x1: number, y0: number, y1: number, col: [number, number, number]) => {
    const xa = Math.max(0, Math.floor(x0)), xb = Math.min(W - 1, Math.ceil(x1));
    const ya = Math.max(0, Math.floor(y0)), yb = Math.min(H - 1, Math.ceil(y1));
    for (let y = ya; y <= yb; y++) {
      const cy = Math.max(0, Math.min(y + 0.5, y1) - Math.max(y - 0.5, y0));
      if (cy <= 0) continue;
      for (let x = xa; x <= xb; x++) {
        const cxv = Math.max(0, Math.min(x + 0.5, x1) - Math.max(x - 0.5, x0));
        const cov = cxv * cy;
        if (cov <= 0) continue;
        const i = (y * W + x) * 3;
        for (let c = 0; c < 3; c++) rad[i + c] = rad[i + c] * (1 - cov) + col[c] * cov;
      }
    }
  };
  for (const v of vehicles) {
    const d = v.distanceM, lat = v.lateralM ?? 0, wv = v.widthM ?? 1.8, hv = v.heightM ?? 1.5;
    const t = Math.exp(-beta * d);
    const body = v.color ?? [30, 32, 36];
    const col: [number, number, number] = [0, 1, 2].map((c) => body[c] * illum * t + A[c] * (1 - t)) as [number, number, number];
    const px = (m: number) => cx0 + (f * m) / d;
    const py = (heightAbove: number) => hr + (f * (hc - heightAbove)) / d;
    paintRect(px(lat - wv / 2), px(lat + wv / 2), py(hv), py(0), col);
    if (v.tailLights ?? true) {
      const sp = v.lightSpacingM ?? 1.5, lh = v.lightHeightM ?? 0.9;
      const [lw, lhh] = v.lightSizeM ?? [0.22, 0.14];
      const E = v.lightRadiance ?? [1400, 70, 50];
      const lc: [number, number, number] = [0, 1, 2].map((c) => E[c] * t + A[c] * (1 - t)) as [number, number, number];
      // forward-scattered glow: a faint halo ~3× the lamp size
      const halo: [number, number, number] = [0, 1, 2].map((c) => col[c] + (E[c] * t * 0.08)) as [number, number, number];
      for (const sgn of [-1, 1]) {
        const lx = lat + (sgn * sp) / 2;
        paintRect(px(lx - lw * 1.5), px(lx + lw * 1.5), py(lh + lhh * 1.5), py(lh - lhh * 1.5), halo);
        paintRect(px(lx - lw / 2), px(lx + lw / 2), py(lh + lhh / 2), py(lh - lhh / 2), lc);
      }
      lights.push({ x: px(lat), y: py(lh), distanceM: d });
    }
  }

  // --- noise + quantisation
  const rnd = mulberry32(seed * 7919 + 17);
  let spare: number | null = null;
  const gauss = () => {
    if (spare !== null) { const s = spare; spare = null; return s; }
    let u = 0, v = 0, s = 0;
    do { u = rnd() * 2 - 1; v = rnd() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
    const m = Math.sqrt((-2 * Math.log(s)) / s);
    spare = v * m; return u * m;
  };
  const data = new Uint8ClampedArray(W * H * 4);
  for (let p = 0, i = 0; p < W * H; p++, i += 3) {
    const o4 = p * 4;
    data[o4] = rad[i] + (sigma ? sigma * gauss() : 0);
    data[o4 + 1] = rad[i + 1] + (sigma ? sigma * gauss() : 0);
    data[o4 + 2] = rad[i + 2] + (sigma ? sigma * gauss() : 0);
    data[o4 + 3] = 255;
  }
  return { image: { width: W, height: H, data }, cam, truth: { visibilityM: o.visibilityM, beta, airlight: A }, lights };
}
