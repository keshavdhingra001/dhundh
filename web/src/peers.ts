// Simulated peer cars: they drive the corridor ahead of (and behind) you, sample the TRUE fog
// field with sensor noise, and post FogReports with source 'simulated-peer'. Pure logic, testable.
import type { FogReport, LatLon } from '../../shared/src/types';

export interface Peer {
  id: string;
  alongM: number;
  cruiseKmh: number;
  speedKmh: number;
  nextReportS: number;
  reportEveryS: number;
  lastVisM: number;
}

export type Rand = () => number;

/** Standard normal from a uniform RNG (Box–Muller). */
export function gauss(rand: Rand): number {
  const u = Math.max(1e-9, rand()), v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Speed an attentive driver keeps for a given visibility (stop within what you can see, t_r 2.5 s, mu 0.4). */
export function prudentKmh(visM: number, cruiseKmh: number): number {
  const k = 0.4 * 9.81, tr = 2.5;
  const v = k * (-tr + Math.sqrt(tr * tr + (2 * Math.max(5, visM)) / k)) * 3.6;
  return Math.max(10, Math.min(cruiseKmh, v));
}

export function makePeers(sessionTag: string, alongs: number[], rand: Rand): Peer[] {
  return alongs.map((a, i) => ({
    id: `peer-${sessionTag}-${i + 1}`,
    alongM: a,
    cruiseKmh: 55 + rand() * 25,
    speedKmh: 50,
    nextReportS: 0.8 + i * 0.9 + rand() * 0.4,
    reportEveryS: 4 + rand() * 2,
    lastVisM: 2000,
  }));
}

/** Advance peers; vehicles slow in fog exactly as the advice would ask. */
export function stepPeers(peers: Peer[], dtS: number, visAt: (alongM: number) => number, routeLenM: number) {
  for (const p of peers) {
    const vis = visAt(p.alongM);
    const target = prudentKmh(vis, p.cruiseKmh);
    const dv = target - p.speedKmh;
    p.speedKmh += Math.sign(dv) * Math.min(Math.abs(dv), (dv > 0 ? 4 : 10) * dtS);
    p.alongM = Math.min(routeLenM - 5, p.alongM + (p.speedKmh / 3.6) * dtS);
  }
}

/** Reports due at sim time tS. Visibility gets log-normal noise (~15%) like a real camera estimate. */
export function duePeerReports(
  peers: Peer[], tS: number, nowMs: number, visAt: (alongM: number) => number,
  pointAt: (alongM: number) => { pos: LatLon; headingDeg: number }, rand: Rand,
): FogReport[] {
  const out: FogReport[] = [];
  for (const p of peers) {
    if (tS < p.nextReportS) continue;
    p.nextReportS = tS + p.reportEveryS;
    const truth = visAt(p.alongM);
    const vis = Math.max(5, Math.min(2000, truth * Math.exp(0.15 * gauss(rand))));
    p.lastVisM = vis;
    const { pos, headingDeg } = pointAt(p.alongM);
    out.push({
      carId: p.id, ts: Math.round(nowMs), pos, headingDeg: ((headingDeg % 360) + 360) % 360,
      speedKmh: Math.round(p.speedKmh * 10) / 10, visibilityM: Math.round(vis), confidence: 0.55 + rand() * 0.35,
      hazards: [], source: 'simulated-peer',
    });
  }
  return out;
}
