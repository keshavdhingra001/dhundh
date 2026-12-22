// Visibility (meteorological optical range) from one camera frame.
//
// Physics. Koschmieder: a ground point at distance d with fog-free radiance J is seen as
//     I = J·t + A·(1 − t),  t = exp(−β·d),  visibility V = 3.912/β (2 % contrast threshold, as in SPEC).
// Geometry. Flat-ground pinhole camera: image row y below the horizon sees ground at d(y) = f·h/(y − y_h).
//
// Method ("dark-channel ground fit"):
//  1. Dark channel: per-pixel min(R,G,B), then a 1×3 horizontal min-filter (He et al. 2009 use a square
//     patch; a vertical extent would mix rows that lie hundreds of metres apart near the horizon).
//  2. Per image row, the MEDIAN dark value inside a ground strip of constant METRIC width (±5 m about the
//     vanishing column). Because the strip is metric, the road/shoulder/marking mix is the same at every row,
//     so the fog-free level is statistically row-independent; the median ignores anything covering < ½ strip.
//     Rows are weighted by √(ground depth they cover): near rows all look at the same few cm of asphalt.
//  3. Fit the row profile  D(y) = A + (J − A)·⟨exp(−β·d)⟩_y  (⟨·⟩ = average over the pixel's footprint, 4
//     sub-rows near the horizon). For fixed β it is linear in (A, J), so β comes from a 1-D profile search
//     (log grid + golden section) wrapped in IRLS with Tukey biweights. Unlike the textbook ratio
//     −ln(1 − D/A)/d this neither assumes black ground (asphalt is not) nor needs the sky: A is fitted.
//  4. Sky anchor: a uniform band above the horizon at least as bright as the farthest ground is added as
//     rows with t = 0, unless the ground disagrees. This pins A in light fog, where A and β trade off.
//     With A pinned, rows breaking the physically required monotone J→A trend (everything behind a vehicle
//     ahead) are dropped. Callers can also pass vehicle boxes (occlusionBoxes from lights.ts) to `exclude`.
//  5. Texture veto: if the fit says "dense fog" but the rows it calls saturated still show ground texture,
//     the fit is the degenerate clear-air twin (uniform ground mistaken for airlight); β is then bounded by
//     the texture horizon and confidence cut.
//  6. Confidence: profile-likelihood interval of β (ΔSSE = σ², σ² inflated for row-to-row residual
//     correlation), contrast-to-noise against the pixel noise (Immerkær), informative rows, inlier fraction.
//
// Cost: one pass over the frame + a few hundred profile evaluations over ~100 rows: ≈ 4 ms for 320×180 in Node.
import type { CameraModel, GrayOrRgbaImage, VisibilityEstimate } from './types.js';

export const MOR_CONTRAST = 3.912; // −ln(0.02): Koschmieder's 2 % contrast threshold, as in SPEC (WMO's 5 % would be 2.996)
export const VIS_MIN_M = 5;
export const VIS_MAX_M = 2000;

export interface VisibilityOptions {
  /** Column range of the ground strip at the bottom row; it converges to its centre at the horizon. */
  roi?: { x0: number; x1: number };
  /** Metric half-width of the ground strip when roi is not given (default 5 m). */
  stripHalfWidthM?: number;
  /** Ignore rows at/after this one (e.g. the bonnet of the car). Default: image height. */
  maxRow?: number;
  /** Dark-channel patch half-width (default 1 → 1×3, horizontal only). */
  patchRadius?: number;
  /** Rows above the horizon used as the sky band (default 10). */
  skyRows?: number;
  /** Pixel boxes to leave out of the ground strip, e.g. vehicles found by detectTailLights (see occlusionBoxes). */
  exclude?: { x: number; y: number; w: number; h: number }[];
}

const clampVis = (v: number) => Math.max(VIS_MIN_M, Math.min(VIS_MAX_M, v));
const BETA_LO = MOR_CONTRAST / 40000; // effectively clear
const BETA_HI = MOR_CONTRAST / 2;

// reusable scratch buffers (frames are processed sequentially)
let scratchA = new Uint8Array(0), scratchB = new Uint8Array(0);
const hist = new Uint32Array(256);

/** Interpolated median of hist (count n). */
function histMedian(n: number): number {
  const half = n / 2;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    const c = hist[v];
    if (acc + c >= half) return v - 0.5 + (c ? (half - acc) / c : 0.5);
    acc += c;
  }
  return 255;
}

interface Row { D: number; w: number; dists: number[]; sky: boolean; y: number; iqr?: number; n?: number }

/** Basis value ⟨exp(−β d)⟩ over a row's footprint. */
function basis(r: Row, beta: number): number {
  if (r.sky) return 0;
  const ds = r.dists;
  if (ds.length === 1) return Math.exp(-beta * ds[0]);
  let s = 0;
  for (let k = 0; k < ds.length; k++) s += Math.exp(-beta * ds[k]);
  return s / ds.length;
}

interface FitAt { sse: number; a: number; b: number }

/** Weighted LS of D = a + b·e for fixed β. */
function fitAt(rows: Row[], wts: Float64Array, beta: number, e: Float64Array): FitAt {
  let sw = 0, se = 0, see = 0, sd = 0, sed = 0;
  for (let i = 0; i < rows.length; i++) {
    const w = wts[i];
    if (w <= 0) { e[i] = 0; continue; }
    const ei = basis(rows[i], beta);
    e[i] = ei;
    const D = rows[i].D;
    sw += w; se += w * ei; see += w * ei * ei; sd += w * D; sed += w * ei * D;
  }
  const det = sw * see - se * se;
  let a: number, b: number;
  if (sw <= 0) return { sse: Infinity, a: 0, b: 0 };
  if (Math.abs(det) < 1e-9 * Math.max(1, sw * see)) { a = sd / sw; b = 0; } // e constant → only the mean
  else { b = (sw * sed - se * sd) / det; a = (sd - b * se) / sw; }
  // physically meaningful parameters only: airlight and fog-free ground level are grey levels
  if (a < -5 || a > 270 || a + b < -15 || a + b > 270) return { sse: Infinity, a, b };
  let sse = 0;
  for (let i = 0; i < rows.length; i++) {
    const w = wts[i];
    if (w <= 0) continue;
    const r = rows[i].D - a - b * e[i];
    sse += w * r * r;
  }
  return { sse, a, b };
}

interface Profile { beta: number; fit: FitAt; grid: { lb: number; sse: number }[] }

function profileSearch(rows: Row[], wts: Float64Array, e: Float64Array, nGrid: number, betaHi: number): Profile {
  const lLo = Math.log(BETA_LO), lHi = Math.log(betaHi);
  const grid: { lb: number; sse: number }[] = [];
  let bi = 0;
  for (let k = 0; k < nGrid; k++) {
    const lb = lLo + ((lHi - lLo) * k) / (nGrid - 1);
    const sse = fitAt(rows, wts, Math.exp(lb), e).sse;
    grid.push({ lb, sse });
    if (sse < grid[bi].sse) bi = k;
  }
  // golden-section refine in log β within the bracketing grid cells
  let lo = grid[Math.max(0, bi - 1)].lb, hi = grid[Math.min(nGrid - 1, bi + 1)].lb;
  const gr = (Math.sqrt(5) - 1) / 2;
  let c = hi - gr * (hi - lo), d = lo + gr * (hi - lo);
  let fc = fitAt(rows, wts, Math.exp(c), e).sse, fd = fitAt(rows, wts, Math.exp(d), e).sse;
  for (let it = 0; it < 24; it++) {
    if (fc < fd) { hi = d; d = c; fd = fc; c = hi - gr * (hi - lo); fc = fitAt(rows, wts, Math.exp(c), e).sse; }
    else { lo = c; c = d; fc = fd; d = lo + gr * (hi - lo); fd = fitAt(rows, wts, Math.exp(d), e).sse; }
  }
  let beta = Math.exp((lo + hi) / 2);
  let fit = fitAt(rows, wts, beta, e);
  if (grid[bi].sse < fit.sse) { beta = Math.exp(grid[bi].lb); fit = fitAt(rows, wts, beta, e); }
  return { beta, fit, grid };
}

function medianAbs(xs: number[]): number {
  const s = xs.map(Math.abs).sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : 0;
}

interface RobustFit { beta: number; a: number; b: number; wts: Float64Array; s2: number; sigma02: number; neff: number; grid: { lb: number; sse: number }[]; sse: number }

function tukey(u: number): number { return Math.abs(u) >= 1 ? 0 : (1 - u * u) ** 2; }

/** IRLS with Tukey biweights around the full profile search (β limited to ≤ betaHi). */
function robustFit(rows: Row[], baseW: number[], fixed: boolean[] | undefined, betaHi: number): RobustFit {
  const n = rows.length;
  const e = new Float64Array(n);
  const wts = Float64Array.from(baseW);
  let prof = profileSearch(rows, wts, e, 72, betaHi);
  for (let it = 0; it < 4; it++) {
    if (!Number.isFinite(prof.fit.sse)) break;
    const res: number[] = [];
    for (let i = 0; i < n; i++) res.push(rows[i].D - prof.fit.a - prof.fit.b * basis(rows[i], prof.beta));
    const scale = Math.max(0.6, 1.4826 * medianAbs(res.filter((_, i) => wts[i] > 0)));
    const c = 4.685 * scale;
    for (let i = 0; i < n; i++) wts[i] = fixed?.[i] ? baseW[i] : baseW[i] * tukey(res[i] / c);
    prof = profileSearch(rows, wts, e, it === 3 ? 96 : 48, betaHi);
  }
  let sw = 0, sw2 = 0;
  for (let i = 0; i < n; i++) { sw += wts[i]; sw2 += wts[i] * wts[i]; }
  const neff = sw2 > 0 ? (sw * sw) / sw2 : 0;
  let nPos = 0;
  for (let i = 0; i < n; i++) if (wts[i] > 0) nPos++;
  const s2 = prof.fit.sse / Math.max(1e-9, sw);                 // mean squared residual (grey levels²)
  // Residuals of neighbouring rows are correlated (one patch of asphalt spans several rows), so there are fewer
  // independent rows than rows: inflate σ² by the AR(1) variance factor (1+ρ)/(1−ρ) from the lag-1 correlation.
  let c0 = 0, c1 = 0, prevR = NaN;
  for (let i = 0; i < n; i++) {
    if (wts[i] <= 0 || rows[i].sky) { prevR = NaN; continue; }
    const r = rows[i].D - prof.fit.a - prof.fit.b * basis(rows[i], prof.beta);
    c0 += r * r;
    if (!Number.isNaN(prevR)) c1 += r * prevR;
    prevR = r;
  }
  const rho = c0 > 0 ? Math.max(0, Math.min(0.95, c1 / c0)) : 0;
  const sigma02 = (prof.fit.sse / Math.max(1, nPos - 3)) * ((1 + rho) / (1 - rho)); // ΔSSE = σ0² ⇔ Δχ² = 1
  return { beta: prof.beta, a: prof.fit.a, b: prof.fit.b, wts, s2, sigma02, neff, grid: prof.grid, sse: prof.fit.sse };
}

/** β interval where SSE ≤ SSE_min + Δ (profile likelihood), from the final grid. */
function betaInterval(grid: { lb: number; sse: number }[], sseMin: number, delta: number, betaHat: number, betaHi: number): [number, number] {
  const thr = sseMin + delta;
  const lbHat = Math.log(betaHat);
  let lo = Math.log(BETA_LO), hi = Math.log(betaHi);
  // walk outward from the optimum
  let k0 = 0;
  while (k0 < grid.length - 1 && grid[k0 + 1].lb <= lbHat) k0++;
  for (let k = k0; k >= 0; k--) {
    if (grid[k].sse > thr) {
      const k1 = Math.min(grid.length - 1, k + 1);
      const s0 = grid[k].sse, s1 = Math.min(grid[k1].sse, thr);
      const u = Number.isFinite(s0) && s0 !== s1 ? (s0 - thr) / (s0 - s1) : 1;
      lo = grid[k].lb + u * (grid[k1].lb - grid[k].lb);
      break;
    }
  }
  for (let k = k0 + 1; k < grid.length; k++) {
    if (grid[k].sse > thr) {
      const k1 = k - 1;
      const s0 = grid[k].sse, s1 = Math.min(grid[k1].sse, thr);
      const u = Number.isFinite(s0) && s0 !== s1 ? (s0 - thr) / (s0 - s1) : 1;
      hi = grid[k].lb - u * (grid[k].lb - grid[k1].lb);
      break;
    }
  }
  return [Math.exp(Math.min(lo, lbHat)), Math.exp(Math.max(hi, lbHat))];
}

function failure(airlight: number): VisibilityEstimate {
  return { visibilityM: VIS_MAX_M, beta: MOR_CONTRAST / VIS_MAX_M, confidence: 0, airlight, rowsUsed: 0, method: 'dark-channel-ground-fit' };
}

export function estimateVisibility(img: GrayOrRgbaImage, cam: CameraModel, opts: VisibilityOptions = {}): VisibilityEstimate {
  const W = img.width | 0, H = img.height | 0;
  const px = asRgba(img);
  const { horizonRow: hr, focalPx: f, cameraHeightM: hc } = cam;
  const maxRow = Math.min(H, opts.maxRow ?? H);
  const pr = opts.patchRadius ?? 1;
  const skyRows = opts.skyRows ?? 10;
  if (W < 8 || H < 8 || !(f > 0) || !(hc > 0) || px.length < W * H * 4) return failure(0);

  // rows we touch: sky band through bottom (plus patch margin)
  const yTop = Math.max(0, Math.floor(hr) - skyRows - pr - 1);
  const yBot = maxRow - 1;
  if (yBot - Math.ceil(hr + 1) < 6) return failure(0);

  // 1. dark channel (min RGB) then separable min filter
  const N = W * H;
  if (scratchA.length < N) { scratchA = new Uint8Array(N); scratchB = new Uint8Array(N); }
  const dk = scratchA, tmp = scratchB;
  for (let y = yTop; y <= yBot; y++) {
    let o = y * W, i4 = o * 4;
    for (let x = 0; x < W; x++, o++, i4 += 4) {
      const r = px[i4], g = px[i4 + 1], b = px[i4 + 2];
      dk[o] = r < g ? (r < b ? r : b) : (g < b ? g : b);
    }
  }
  if (pr > 0) {
    // horizontal-only min filter: a vertical patch would mix rows at very different ground distances near
    // the horizon (one row there spans hundreds of metres) and bias the far rows dark
    for (let y = yTop; y <= yBot; y++) {
      const o = y * W;
      for (let x = 0; x < W; x++) {
        let m = 255;
        const xa = x - pr < 0 ? 0 : x - pr, xb = x + pr >= W ? W - 1 : x + pr;
        for (let k = xa; k <= xb; k++) { const v = dk[o + k]; if (v < m) m = v; }
        tmp[o + x] = m;
      }
    }
    dk.set(tmp.subarray(yTop * W, (yBot + 1) * W), yTop * W);
  }

  // Spec-compatible airlight prior: brightest 0.1 % of dark-channel pixels in the band around the horizon.
  const bandA = Math.max(0, Math.floor(hr) - skyRows), bandB = Math.min(yBot, Math.ceil(hr) + 3);
  hist.fill(0);
  let nb = 0;
  for (let y = bandA; y <= bandB; y++) for (let x = 0; x < W; x++) { hist[dk[y * W + x]]++; nb++; }
  let aBright = 0;
  { let acc = 0; const k = Math.max(1, Math.round(nb * 0.001)); for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= k) { aBright = v; break; } } }

  // pixel noise: robust Immerkær estimate on the green channel below the horizon (texture inflates it a bit)
  const noiseSigma = estimateNoise(px, W, Math.max(0, Math.ceil(hr + 2)), yBot);

  // 2. per-row medians in a metric ground strip
  const bottomOff = yBot - hr;
  const roi = opts.roi;
  const halfM = opts.stripHalfWidthM ?? 5;
  const vx = roi ? (roi.x0 + roi.x1) / 2 : W / 2;
  const rows: Row[] = [];
  const baseW: number[] = [];
  const ex = opts.exclude ?? [];
  const yStart = Math.max(Math.ceil(hr + 1 - 1e-9), yTop);
  for (let y = yStart; y <= yBot; y++) {
    const off = y - hr;
    const half = roi ? Math.max(2, ((roi.x1 - roi.x0) / 2) * (off / bottomOff)) : Math.max(2, (halfM * off) / hc);
    const xa = Math.max(0, Math.round(vx - half)), xb = Math.min(W - 1, Math.round(vx + half));
    if (xb - xa + 1 < 3) continue;
    hist.fill(0);
    const o = y * W;
    let n = 0;
    if (ex.length) {
      for (let x = xa; x <= xb; x++) {
        let skip = false;
        for (const b of ex) if (y >= b.y && y < b.y + b.h && x >= b.x && x < b.x + b.w) { skip = true; break; }
        if (!skip) { hist[dk[o + x]]++; n++; }
      }
      if (n < 3) continue;
    } else {
      for (let x = xa; x <= xb; x++) hist[dk[o + x]]++;
      n = xb - xa + 1;
    }
    const D = histMedian(n);
    let q1 = 0, q3 = 255;
    { let acc = 0; for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.25) { q1 = v; break; } } }
    { let acc = 0; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.25) { q3 = v; break; } } }
    const dists: number[] = [];
    if (off < 6) for (let s = 0; s < 4; s++) dists.push((f * hc) / (off + (s + 0.5) / 4 - 0.5));
    else dists.push((f * hc) / off);
    rows.push({ D, w: 0, dists, sky: false, y, iqr: q3 - q1, n });
    // Row weight. Pixel count matters little (the median of n px is precise); what limits a row is the
    // ground albedo of the patch it happens to see. A near row sees a sliver of road a few cm deep, a far row
    // tens of metres, so near rows share the same few patches. Weighting by √(depth covered) (≈ 1/row offset)
    // stops the near-field patch from dominating the fit; it cut the worst error on random scenes 36 % → 9 %.
    const depthM = (f * hc) / (off * off);
    baseW.push((n / (n + 12)) * Math.min(1, Math.sqrt(depthM / 30)));
  }
  if (rows.length < 6) return failure(aBright);

  // sky band rows (candidate A anchors)
  const skyCand: Row[] = [];
  const skyMads: number[] = [];
  for (let y = Math.floor(hr) - 1; y >= Math.max(yTop + pr, Math.floor(hr) - skyRows); y--) {
    if (y < 0 || y >= hr) continue;
    hist.fill(0);
    const o = y * W, xa = Math.floor(W * 0.15), xb = Math.ceil(W * 0.85);
    for (let x = xa; x < xb; x++) hist[dk[o + x]]++;
    const n = xb - xa;
    const med = histMedian(n);
    // spread: 30th–70th percentile range (robust to a vehicle roof or a pole covering part of the band)
    let acc = 0, q1 = 0, q3 = 255;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.3) { q1 = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.3) { q3 = v; break; } }
    skyCand.push({ D: med, w: 0, dists: [], sky: true, y });
    skyMads.push(q3 - q1);
  }

  // 3. sky anchor candidate: uniform band above the horizon that is at least as bright as the farthest ground
  //    (ground tends to A from below; a fogged tree line or wall is a finite distance away and is darker)
  let skyMed = NaN, skyOk = false;
  {
    // keep the band rows that are individually uniform (vehicle roofs, poles and trees break uniformity)
    const keep: Row[] = [];
    for (let k = 0; k < skyCand.length; k++) if (skyMads[k] <= Math.max(4, 0.04 * skyCand[k].D)) keep.push(skyCand[k]);
    skyCand.length = 0; skyCand.push(...keep);
  }
  if (skyCand.length >= 2) {
    const meds = skyCand.map((r) => r.D);
    skyMed = [...meds].sort((a, b) => a - b)[meds.length >> 1];
    const spread = Math.max(...meds) - Math.min(...meds);
    const uniform = spread <= Math.max(5, 0.05 * skyMed);
    const farD = Math.max(...rows.slice(0, 3).map((r) => r.D));
    skyOk = uniform && skyMed >= farD - Math.max(3, 2 * noiseSigma);
  }
  if (skyOk) flagOccludedRows(rows, baseW, skyMed);
  if (baseW.filter((w) => w > 0).length < 6) return failure(aBright);

  // 4. fit without the sky (A free), then with it; keep the anchor unless the ground disagrees with it
  const skyW = skyCand.map(() => 3);
  const fitAll = (betaCap: number): { best: RobustFit; skyUsed: boolean } => {
    const free = robustFit(rows, baseW, undefined, betaCap);
    let best = free;
    let skyUsed = false;
    if (skyOk) {
      const sRows = [...rows, ...skyCand];
      const sW = [...baseW, ...skyW];
      const anchored = robustFit(sRows, sW, sRows.map((r) => r.sky), betaCap);
      const rmsOf = (f: RobustFit, n: number) => {
        let sse = 0, sw = 0;
        for (let i = 0; i < n; i++) {
          const r = rows[i].D - f.a - f.b * basis(rows[i], f.beta);
          sse += f.wts[i] * r * r; sw += f.wts[i];
        }
        return { rms: Math.sqrt(sse / Math.max(1e-9, sw)), sw };
      };
      const fa = rmsOf(anchored, rows.length), ff = rmsOf(free, rows.length);
      if (Number.isFinite(anchored.sse) && (!Number.isFinite(free.sse) ||
          (fa.rms <= ff.rms * 1.5 + 1 && fa.sw >= 0.7 * ff.sw))) { best = anchored; skyUsed = true; }
    }
    return { best, skyUsed };
  };
  let betaCap = BETA_HI;
  let { best, skyUsed } = fitAll(betaCap);
  if (Number.isFinite(best.sse) && textureVeto(rows, best.wts, best.beta, noiseSigma)) {
    // only take the texture-bounded fit if it explains the ground about as well: in clear air the unbounded
    // "dense fog" fit is a degenerate twin of the right answer; in real fog the bounded one is far worse
    const cap = textureBetaCap(rows, noiseSigma);
    const alt = fitAll(cap);
    const rms = (f: RobustFit) => Math.sqrt(f.sse / Math.max(1e-9, sumW(f.wts)));
    if (Number.isFinite(alt.best.sse) && rms(alt.best) <= rms(best) * 3 + 1) { betaCap = cap; ({ best, skyUsed } = alt); }
  }
  if (!Number.isFinite(best.sse)) return failure(aBright);

  // 5. outputs + confidence
  const beta = best.beta;
  const [bLo, bHi] = betaInterval(best.grid, best.sse, best.sigma02, beta, betaCap);
  const visHat = clampVis(MOR_CONTRAST / beta);
  const visLo = clampVis(MOR_CONTRAST / bHi), visHi = clampVis(MOR_CONTRAST / bLo);
  const width = Math.log(visHi / visLo);
  const confIdent = 1 / (1 + (width / 0.45) ** 2);
  const s = Math.sqrt(Math.max(1e-6, best.s2));
  const snr = Math.abs(best.b) / s;
  // contrast-to-noise against the PIXEL noise (row medians average noise away, the driver's eye does not)
  const cnr = Math.abs(best.b) / Math.max(0.5, noiseSigma);
  const confSnr = (1 - Math.exp(-cnr / 12)) * (1 - Math.exp(-snr / 6));
  // rows that actually carry information (fitted transmission in [0.05, 0.95])
  let informative = 0;
  for (let i = 0; i < rows.length; i++) {
    if (best.wts[i] <= 0) continue;
    const t = basis(rows[i], beta);
    if (t >= 0.05 && t <= 0.95) informative++;
  }
  // the fit ran into the texture bound: we only know "visibility ≥ this", so say so and lower confidence
  const capped = betaCap < BETA_HI && beta >= betaCap * 0.95;
  const clearAndAnchored = visLo >= VIS_MAX_M * 0.999;
  const confRows = clearAndAnchored ? 1 : Math.min(1, informative / 15);
  const inlierFrac = sumW(best.wts) / Math.max(1e-9, sumArr(skyUsed ? [...baseW, ...skyW] : baseW));
  const confidence = Math.max(0, Math.min(1, confIdent * confSnr * confRows * Math.min(1, 0.3 + inlierFrac) * (capped ? 0.25 : 1)));
  return {
    visibilityM: Math.round(visHat * 10) / 10,
    beta,
    confidence: Math.round(confidence * 1000) / 1000,
    airlight: Math.max(0, Math.min(255, best.a)),
    rowsUsed: informative,
    method: 'dark-channel-ground-fit',
    visibilityRangeM: [Math.round(visLo), capped ? VIS_MAX_M : Math.round(visHi)],
    groundLevel: Math.max(0, Math.min(255, best.a + best.b)),
    skyUsed,
  };
}

/**
 * Occlusion test from physics: in homogeneous fog the ground's apparent level moves MONOTONICALLY from J
 * (near) towards the airlight A (far). Walking from the nearest row outwards, a row whose 5-row median level
 * falls back from the running extreme by a large fraction of the J→A contrast cannot be ground: it is a
 * vehicle, wall or tree standing in the strip (typically: everything beyond a vehicle ahead). Only used when
 * A is known from the sky, which fixes the direction. Flagged rows get zero weight; returns how many.
 */
function flagOccludedRows(rows: Row[], baseW: number[], skyA: number): number {
  const n = rows.length;
  if (n < 12) return 0;
  const sm = new Float64Array(n);
  const win: number[] = [];
  for (let i = 0; i < n; i++) {
    win.length = 0;
    for (let k = Math.max(0, i - 2); k <= Math.min(n - 1, i + 2); k++) win.push(rows[k].D);
    win.sort((a, b) => a - b);
    sm[i] = win[win.length >> 1];
  }
  const near = Array.from(sm.subarray(n - 10)).sort((a, b) => a - b)[5];
  const contrast = skyA - near;
  if (Math.abs(contrast) < 10) return 0;
  const sgn = contrast > 0 ? 1 : -1;
  const tol = Math.max(6, 0.2 * Math.abs(contrast));
  let ext = -Infinity, flagged = 0;
  for (let i = n - 1; i >= 0; i--) {
    const v = sgn * sm[i];
    if (v > ext) ext = v;
    else if (v < ext - tol) { baseW[i] = 0; flagged++; }
  }
  return flagged;
}

/**
 * Texture horizon → upper bound on β. Ground texture (asphalt grain, markings, patches) is attenuated by t
 * like everything else; where a row's interquartile spread is clearly above the noise floor, we are still
 * seeing the ground, so t there cannot be tiny. Take the farthest run of 3 textured rows at distance d_tex and
 * require t(d_tex) ≥ 0.05, i.e. β ≤ 3/d_tex (visibility ≥ 1.3·d_tex).
 * Used only as a veto (see textureVeto): uniform-looking clear ground fitted as "airlight" is the classic
 * failure without a sky (a 5 m "fog" in clear air).
 */
function textureBetaCap(rows: Row[], noiseSigma: number): number {
  const thr = Math.max(4, 2.2 * noiseSigma);
  const n = rows.length;
  const tMin = 0.05;
  for (let i = 0; i + 2 < n; i++) {
    let ok = true;
    for (let k = 0; k < 3; k++) { const r = rows[i + k]; if ((r.n ?? 0) < 8 || (r.iqr ?? 0) < thr) { ok = false; break; } }
    if (ok) {
      const dTex = rows[i].dists.reduce((a, b) => a + b, 0) / rows[i].dists.length;
      return Math.max(MOR_CONTRAST / 400, Math.min(BETA_HI, -Math.log(tMin) / dTex));
    }
  }
  return BETA_HI;
}

/** True when ≥ 8 rows the fit calls saturated (t < 0.05) still show ground texture, and they are the majority. */
function textureVeto(rows: Row[], wts: Float64Array, beta: number, noiseSigma: number): boolean {
  const thr = Math.max(4, 2.2 * noiseSigma);
  let sat = 0, tex = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (wts[i] <= 0 || (r.n ?? 0) < 8 || basis(r, beta) >= 0.05) continue; // outlier rows: vehicles etc.
    sat++;
    if ((r.iqr ?? 0) >= thr) tex++;
  }
  return tex >= 8 && tex > 0.5 * sat;
}

/** σ ≈ median|L|/(0.6745·6) with L the 3×3 Laplacian-difference kernel [1 −2 1; −2 4 −2; 1 −2 1]. */
function estimateNoise(px: Uint8Array | Uint8ClampedArray, W: number, y0: number, y1: number): number {
  const vals: number[] = [];
  const xa = Math.floor(W * 0.2), xb = Math.ceil(W * 0.8);
  for (let y = Math.max(1, y0); y < y1; y += 2) {
    for (let x = Math.max(1, xa); x < Math.min(W - 1, xb); x += 2) {
      const g = (yy: number, xx: number) => px[(yy * W + xx) * 4 + 1];
      const L = g(y - 1, x - 1) - 2 * g(y - 1, x) + g(y - 1, x + 1)
        - 2 * g(y, x - 1) + 4 * g(y, x) - 2 * g(y, x + 1)
        + g(y + 1, x - 1) - 2 * g(y + 1, x) + g(y + 1, x + 1);
      vals.push(Math.abs(L));
    }
  }
  if (!vals.length) return 1;
  vals.sort((a, b) => a - b);
  return vals[vals.length >> 1] / (0.6745 * 6);
}

let grayExpand = new Uint8Array(0);
/** RGBA data as-is; a 1-byte-per-pixel grey image is expanded (the type's name allows grey input). */
function asRgba(img: GrayOrRgbaImage): Uint8Array | Uint8ClampedArray {
  const N = (img.width | 0) * (img.height | 0);
  if (img.data.length !== N || N === 0) return img.data;
  if (grayExpand.length < N * 4) grayExpand = new Uint8Array(N * 4);
  for (let p = 0; p < N; p++) { const v = img.data[p]; const o = p * 4; grayExpand[o] = v; grayExpand[o + 1] = v; grayExpand[o + 2] = v; grayExpand[o + 3] = 255; }
  return grayExpand;
}

function sumW(w: Float64Array): number { let s = 0; for (let i = 0; i < w.length; i++) s += w[i]; return s; }
function sumArr(w: number[]): number { let s = 0; for (const x of w) s += x; return s; }

/**
 * Exponential smoothing of visibility in log space (fog changes multiplicatively), time-constant 2 s,
 * scaled by confidence: a 0-confidence frame changes nothing, a 1-confidence frame moves with τ = 2 s.
 */
export const SMOOTH_TAU_S = 2;
export function smoothVisibility(prev: number | null, next: VisibilityEstimate, dtS: number): number {
  const v = clampVis(next.visibilityM);
  if (prev === null || !Number.isFinite(prev) || prev <= 0) return v;
  const c = Math.max(0, Math.min(1, next.confidence));
  if (c === 0 || !(dtS > 0)) return clampVis(prev);
  const alpha = 1 - Math.exp(-(Math.max(0, dtS) * c) / SMOOTH_TAU_S);
  return clampVis(Math.exp(Math.log(prev) + alpha * (Math.log(v) - Math.log(prev))));
}
