// Safe-speed physics and the deterministic advisory (with bilingual spoken templates).
//
// Stopping distance  d(v) = v·t_r + v² / (2·μ·g)        v in m/s
//   t_r = 2.5 s  (AASHTO design perception–reaction time; fog does not make people faster)
//   μ   = 0.4    (wet / dew-covered asphalt; dry is ~0.7)
//   g   = 9.81 m/s²
// Safe speed is the largest v (rounded DOWN to 5 km/h, clamped 10..100) with d(v) ≤ visibility:
// "stop within the distance you can see". Closed form: v* = μg·(−t_r + √(t_r² + 2·V/(μg))).
//   V = 50 m  → v* = 12.29 m/s = 44.3 km/h → 40 km/h
//   V = 25 m  → v* = 7.31 m/s  = 26.3 km/h → 25 km/h
import type { Advisory, FogCell, LightDetection, VisibilityEstimate } from './types.js';

export const REACTION_S = 2.5;
export const MU_WET = 0.4;
export const G = 9.81;
export const MIN_SAFE_KMH = 10;
export const MAX_SAFE_KMH = 100;

export interface StoppingOpts { reactionS?: number; mu?: number; g?: number }

export function stoppingDistanceM(speedKmh: number, opts: StoppingOpts = {}): number {
  const tr = opts.reactionS ?? REACTION_S, mu = opts.mu ?? MU_WET, g = opts.g ?? G;
  const v = Math.max(0, speedKmh) / 3.6;
  return v * tr + (v * v) / (2 * mu * g);
}

/** Exact (unrounded) max speed in km/h whose stopping distance equals distanceM. */
export function maxSpeedForDistanceKmh(distanceM: number, opts: StoppingOpts = {}): number {
  const tr = opts.reactionS ?? REACTION_S, mu = opts.mu ?? MU_WET, g = opts.g ?? G;
  const D = Math.max(0, distanceM);
  const k = mu * g;
  const v = k * (-tr + Math.sqrt(tr * tr + (2 * D) / k));
  return v * 3.6;
}

export function safeSpeedKmh(visibilityM: number, opts: StoppingOpts = {}): number {
  if (!Number.isFinite(visibilityM)) return MAX_SAFE_KMH;
  let s = Math.floor(maxSpeedForDistanceKmh(visibilityM, opts) / 5 + 1e-9) * 5;
  // guard against floating error at exact boundaries
  while (s > 0 && stoppingDistanceM(s, opts) > visibilityM + 1e-9) s -= 5;
  return Math.max(MIN_SAFE_KMH, Math.min(MAX_SAFE_KMH, s));
}

// ---------------------------------------------------------------------------------------------
// Advisory

export interface AdviseInput {
  onboard: VisibilityEstimate | null;
  cellsAhead: { cell: FogCell; distanceM: number }[];
  lights: LightDetection[];
  speedKmh: number;
}

/** On-board estimates below this confidence are ignored. */
export const MIN_ONBOARD_CONFIDENCE = 0.25;
/** Look-ahead for confirmed / merely reported fog. */
export const AHEAD_CONFIRMED_M = 5000;
export const AHEAD_REPORTED_M = 2000;

type Level = Advisory['level'];

export function levelForVisibility(v: number): Level {
  if (v < 50) return 'severe';
  if (v < 200) return 'danger';
  if (v < 1000) return 'caution';
  return 'clear';
}
const LEVEL_RANK: Record<Level, number> = { clear: 0, caution: 1, danger: 2, severe: 3 };
function maxLevel(a: Level, b: Level): Level { return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b; }

export function roundVisibility(v: number): number {
  if (v < 100) return Math.max(5, Math.round(v / 5) * 5);
  if (v < 1000) return Math.round(v / 10) * 10;
  return Math.round(v / 100) * 100;
}

export function formatDistance(m: number): { en: string; hi: string } {
  if (m >= 950) {
    const km = (Math.round(m / 100) / 10).toFixed(1).replace(/\.0$/, '');
    return { en: `${km} ${km === '1' ? 'kilometre' : 'kilometres'}`, hi: `${km} किलोमीटर` };
  }
  const r = m < 100 ? Math.max(5, Math.round(m / 5) * 5) : Math.round(m / 50) * 50;
  return { en: `${r} metres`, hi: `${r} मीटर` };
}

const HAZARD_TEXT: Record<string, { en: string; hi: string }> = {
  'stopped-vehicle': { en: 'Stopped vehicle reported.', hi: 'आगे रुकी हुई गाड़ी की ख़बर।' },
  'no-reflectors': { en: 'Vehicle without reflectors reported.', hi: 'बिना रिफ़्लेक्टर की गाड़ी की ख़बर।' },
  pedestrian: { en: 'People on the road reported.', hi: 'सड़क पर लोग होने की ख़बर।' },
  animal: { en: 'Animals on the road reported.', hi: 'सड़क पर जानवर होने की ख़बर।' },
};

function hazardSuffix(hz: string[]): { en: string; hi: string } {
  const known = hz.filter((h) => HAZARD_TEXT[h]).slice(0, 2);
  return {
    en: known.map((h) => ' ' + HAZARD_TEXT[h].en).join(''),
    hi: known.map((h) => ' ' + HAZARD_TEXT[h].hi).join(''),
  };
}

interface Candidate { reasonCode: string; safe: number; level: Level; vis: number; distanceAheadM: number | null; priority: number; text: { en: string; hi: string } }

/** Template texts. Exported so the server can render an advisory in one language. */
export const TEMPLATES = {
  FOG_AHEAD_CONFIRMED: (d: string, dh: string, n: number, v: number, s: number) => ({
    en: `Confirmed fog in ${d}. ${n} cars reported it. Visibility ${v} metres. Slow to ${s}.`,
    hi: `${dh} आगे घना कोहरा, ${n} गाड़ियों ने बताया। दृश्यता ${v} मीटर। रफ़्तार ${s} करें।`,
  }),
  FOG_AHEAD_REPORTED: (d: string, dh: string, v: number, s: number) => ({
    en: `Fog reported in ${d}, not yet confirmed. Visibility about ${v} metres. Be ready to slow to ${s}.`,
    hi: `${dh} आगे कोहरे की ख़बर, अभी पक्की नहीं। दृश्यता लगभग ${v} मीटर। रफ़्तार ${s} तक लाने को तैयार रहें।`,
  }),
  FOG_HERE: (v: number, s: number) => ({
    en: `Fog. Visibility ${v} metres. Keep below ${s}.`,
    hi: `कोहरा है। दृश्यता ${v} मीटर। रफ़्तार ${s} से कम रखें।`,
  }),
  FOG_HERE_DENSE: (v: number, s: number) => ({
    en: `Dense fog. Visibility ${v} metres. Slow to ${s}. Low beam on, no overtaking.`,
    hi: `बहुत घना कोहरा। दृश्यता ${v} मीटर। रफ़्तार ${s} करें। लो बीम जलाएँ, ओवरटेक न करें।`,
  }),
  VEHICLE_CLOSE: (d: number, s: number) => ({
    en: `Vehicle ahead at ${d} metres. Slow to ${s}.`,
    hi: `आगे गाड़ी, ${d} मीटर पर। रफ़्तार ${s} करें।`,
  }),
  FOG_CLEARING_AHEAD: (d: string, dh: string) => ({
    en: `Fog clearing in ${d}, reported by cars ahead.`,
    hi: `${dh} आगे कोहरा छँट रहा है, आगे की गाड़ियों ने बताया।`,
  }),
  CLEAR: () => ({ en: 'Road clear. Visibility good.', hi: 'रास्ता साफ़ है। दृश्यता अच्छी है।' }),
};

export function advise(input: AdviseInput): Advisory {
  const cands: Candidate[] = [];
  const onboardVis = input.onboard && input.onboard.confidence >= MIN_ONBOARD_CONFIDENCE ? input.onboard.visibilityM : null;
  const live = input.cellsAhead.filter((c) => c.cell.status !== 'expired').sort((a, b) => a.distanceM - b.distanceM);
  const hereCell = live.find((c) => c.distanceM <= 0 && (c.cell.status === 'confirmed' || c.cell.status === 'reported'));

  // 1) fog where we are: camera first; a confirmed cell around us fills in if the camera is unsure
  let hereVis: number | null = onboardVis;
  if (hereVis === null && hereCell?.cell.status === 'confirmed') hereVis = hereCell.cell.visibilityM;
  if (hereVis !== null && hereVis < 1000) {
    const v = roundVisibility(hereVis), s = safeSpeedKmh(hereVis);
    const level = levelForVisibility(hereVis);
    const hz = hazardSuffix(hereCell?.cell.hazards ?? []);
    const t = level === 'severe' ? TEMPLATES.FOG_HERE_DENSE(v, s) : TEMPLATES.FOG_HERE(v, s);
    cands.push({ reasonCode: 'FOG_HERE', safe: s, level, vis: hereVis, distanceAheadM: hereCell ? 0 : null, priority: 2,
      text: { en: t.en + hz.en, hi: t.hi + hz.hi } });
  }

  // 2) fog ahead from the crowd
  const ahead = live.find((c) => c.distanceM > 0 && c.cell.visibilityM < 1000 && (
    (c.cell.status === 'confirmed' && c.distanceM <= AHEAD_CONFIRMED_M) ||
    (c.cell.status === 'reported' && c.distanceM <= AHEAD_REPORTED_M)));
  if (ahead) {
    const { cell, distanceM } = ahead;
    const v = roundVisibility(cell.visibilityM), s = safeSpeedKmh(cell.visibilityM);
    const d = formatDistance(distanceM);
    const hz = hazardSuffix(cell.hazards);
    const confirmed = cell.status === 'confirmed';
    const t = confirmed ? TEMPLATES.FOG_AHEAD_CONFIRMED(d.en, d.hi, cell.reporters, v, s) : TEMPLATES.FOG_AHEAD_REPORTED(d.en, d.hi, v, s);
    let level = levelForVisibility(cell.visibilityM);
    // fog that is still kilometres away is a heads-up, not yet a danger
    if (distanceM > 2000) level = level === 'clear' ? 'clear' : 'caution';
    if (!confirmed) level = level === 'clear' ? 'clear' : 'caution';
    cands.push({ reasonCode: confirmed ? 'FOG_AHEAD_CONFIRMED' : 'FOG_AHEAD_REPORTED', safe: s, level, vis: cell.visibilityM,
      distanceAheadM: distanceM, priority: 1, text: { en: t.en + hz.en, hi: t.hi + hz.hi } });
  }

  // 3) a vehicle closer than our stopping distance
  const pairs = input.lights.filter((l) => l.kind === 'tail-light-pair' && l.distanceM !== null && l.distanceM > 0)
    .sort((a, b) => (a.distanceM as number) - (b.distanceM as number));
  if (pairs.length) {
    const dv = pairs[0].distanceM as number;
    if (dv < stoppingDistanceM(input.speedKmh)) {
      const s = safeSpeedKmh(dv);
      const dr = dv < 100 ? Math.max(5, Math.round(dv / 5) * 5) : Math.round(dv / 10) * 10;
      cands.push({ reasonCode: 'VEHICLE_CLOSE', safe: s, level: dv < stoppingDistanceM(input.speedKmh) * 0.6 ? 'severe' : 'danger',
        vis: onboardVis ?? dv, distanceAheadM: null, priority: 3, text: TEMPLATES.VEHICLE_CLOSE(dr, s) });
    }
  }

  const fogDist = ahead?.distanceM ?? (hereCell ? 0 : null);
  if (!cands.length) {
    const clearing = live.find((c) => c.cell.status === 'clearing' && c.distanceM <= AHEAD_CONFIRMED_M);
    if (clearing) {
      const d = formatDistance(clearing.distanceM);
      return { level: 'clear', safeSpeedKmh: MAX_SAFE_KMH, distanceAheadM: clearing.distanceM, visibilityM: onboardVis ?? 2000,
        reasonCode: 'FOG_CLEARING_AHEAD', text: TEMPLATES.FOG_CLEARING_AHEAD(d.en, d.hi) };
    }
    return { level: 'clear', safeSpeedKmh: MAX_SAFE_KMH, distanceAheadM: fogDist, visibilityM: onboardVis ?? 2000,
      reasonCode: 'CLEAR', text: TEMPLATES.CLEAR() };
  }
  // most restrictive speed wins; ties go to the more immediate reason
  cands.sort((a, b) => a.safe - b.safe || b.priority - a.priority);
  const best = cands[0];
  // severity reflects the chosen reason plus anything happening right here (fog around us, a vehicle close)
  const level = cands.filter((c) => c.priority >= 2).reduce<Level>((l, c) => maxLevel(l, c.level), best.level);
  return {
    level,
    safeSpeedKmh: best.safe,
    distanceAheadM: best.distanceAheadM ?? fogDist,
    visibilityM: Math.round(best.vis),
    reasonCode: best.reasonCode,
    text: best.text,
  };
}
