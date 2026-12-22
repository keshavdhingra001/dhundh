// Time-varying extinction field beta(alongM, t) for the simulator.
// Pure module: no DOM, no three.js, so it is unit-testable and the worker / peers can share it.
// Visibility (meteorological optical range) V = 3.912 / beta (Koschmieder, 2% contrast).

export const KOSCHMIEDER = 3.912;
export const visToBeta = (visM: number) => KOSCHMIEDER / Math.max(1, visM);
export const betaToVis = (beta: number) => KOSCHMIEDER / Math.max(1e-6, beta);

/** Light pre-dawn haze outside the banks (~2.4 km visibility). */
export const BETA_CLEAR = visToBeta(2400);

export interface FogBank {
  id: string;
  centerM: number;     // along-route centre at t = 0
  halfWidthM: number;  // plateau half width
  edgeM: number;       // soft edge length (density ramps over 2*edgeM)
  coreVisM: number;    // visibility inside the plateau
  driftMps: number;    // banks drift slowly with the wind
  /** Optional density multiplier over time (sunrise burn-off etc.). */
  strength?: (tS: number) => number;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

export class FogBanks {
  banks: FogBank[];
  tS = 0;
  constructor(banks: FogBank[]) { this.banks = banks; }

  step(dtS: number) { this.tS += dtS; }

  bankCenter(b: FogBank, tS = this.tS) { return b.centerM + b.driftMps * tS; }

  /** Extinction coefficient (1/m) at an along-route position. */
  betaAt(alongM: number, tS = this.tS): number {
    let beta = BETA_CLEAR;
    for (const b of this.banks) {
      const s = Math.abs(alongM - this.bankCenter(b, tS));
      const reach = b.halfWidthM + b.edgeM;
      if (s > reach) continue;
      const w = 1 - smoothstep(b.halfWidthM - b.edgeM, reach, s);
      const k = b.strength ? Math.max(0, b.strength(tS)) : 1;
      // gentle wisps inside the bank so it never looks like a CG slab
      const wisp = 1 + 0.12 * Math.sin(alongM * 0.021 + tS * 0.3) * Math.sin(alongM * 0.0053 - tS * 0.11);
      beta += Math.max(0, visToBeta(b.coreVisM) - BETA_CLEAR) * w * k * wisp;
    }
    return beta;
  }

  visAt(alongM: number, tS = this.tS) { return Math.min(2000, betaToVis(this.betaAt(alongM, tS))); }

  /**
   * Cumulative optical depth table C(z) = integral_0^z beta(origin + z') dz' sampled every stepM
   * from z0 (relative to origin) — fed to the fog shader so attenuation is exp(-integral beta ds)
   * along each eye ray, exact for a field that only varies along the road.
   */
  cumulative(originM: number, z0: number, stepM: number, n: number, out: Float32Array): Float32Array {
    // integrate from z0 with trapezoid rule, then shift so C(0) = 0
    let acc = 0;
    let prev = this.betaAt(originM + z0);
    out[0] = 0;
    for (let i = 1; i < n; i++) {
      const b = this.betaAt(originM + z0 + i * stepM);
      acc += 0.5 * (prev + b) * stepM;
      out[i] = acc;
      prev = b;
    }
    const i0 = -z0 / stepM;
    const lo = Math.max(0, Math.min(n - 2, Math.floor(i0)));
    const f = i0 - lo;
    const c0 = out[lo] * (1 - f) + out[lo + 1] * f;
    for (let i = 0; i < n; i++) out[i] -= c0;
    return out;
  }
}

/** Optical depth along a straight eye ray to a point at forward distance zf and eye distance dist. */
export function opticalDepthFromTable(cum: ArrayLike<number>, z0: number, stepM: number, zf: number, dist: number, betaHere: number): number {
  const n = cum.length;
  const C = (z: number) => {
    const fi = (z - z0) / stepM;
    if (fi <= 0) return cum[0] + (z - z0) * betaHere;
    if (fi >= n - 1) return cum[n - 1] + (fi - (n - 1)) * stepM * ((cum[n - 1] - cum[n - 2]) / stepM);
    const i = Math.floor(fi); const f = fi - i;
    return cum[i] * (1 - f) + cum[i + 1] * f;
  };
  if (Math.abs(zf) < 1) return betaHere * dist;
  return dist * (C(zf) - C(0)) / zf;
}
