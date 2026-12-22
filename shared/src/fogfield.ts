// The crowd-confirmation state machine. Pure, deterministic, serialisable.
//
//            fog report (vis ≤ 200)                ≥3 distinct cars with fog in FRESH_MS
//   (none) ───────────────────────────► reported ───────────────────────────────────► confirmed
//                                         │  ▲                                          │   ▲
//      ≥2 distinct clear cars (vis ≥ 400) │  │ new fog report                           │   │ ≥3 distinct cars report fog
//      and they outnumber the fog cars    ▼  │                                          ▼   │ again after clearing began
//                                       clearing ◄────────────────────────────── ≥2 distinct clear cars
//
//   any state ──(no report at all for EXPIRE_MS)──► expired ──(new fog report)──► reported
//
// "Distinct cars" counts each carId once, using that car's LATEST fresh report: a car that drove in
// fog and later out into clear air counts as a clear car, and one car repeating itself never confirms.
import type { CellStatus, FogCell, FogReport, LatLon, Transition } from './types.js';
import { geohashDecode, geohashEncode, pointAlongRoute, projectOnRoute } from './geo.js';

export const FRESH_MS = 10 * 60_000;
export const CONFIRM_REPORTERS = 3;
export const CONFIRM_MAX_VIS_M = 200;
export const CLEAR_VIS_M = 400;
export const CLEAR_REPORTERS = 2;
export const EXPIRE_MS = 20 * 60_000;
/** Reports below this confidence refresh lastSeen but do not vote. */
export const MIN_VOTE_CONFIDENCE = 0.2;
/** Reports from more than this far in the future (clock skew) are clamped to now. */
export const MAX_FUTURE_SKEW_MS = 30_000;
export const CELL_PRECISION = 6;
const MAX_REPORTS_PER_CELL = 256;

/** What a cell keeps of each report. */
export interface CellReport { carId: string; ts: number; visibilityM: number; confidence: number; hazards: string[] }

/** Everything needed to continue the state machine for one cell: the unit the DynamoDB store persists. */
export interface CellRecord {
  cell: FogCell;
  reports: CellReport[];      // fresh reports only (pruned on every update)
  clearingSince: number | null;
}

export interface FogFieldJSON { version: 1; records: CellRecord[] }

export type StepResult = { record: CellRecord | null; transition: Transition | null };

export function cellIdFor(p: LatLon): string { return geohashEncode(p, CELL_PRECISION); }

export function isFogVote(r: { visibilityM: number; confidence: number }): boolean {
  return r.confidence >= MIN_VOTE_CONFIDENCE && r.visibilityM <= CONFIRM_MAX_VIS_M;
}
export function isClearVote(r: { visibilityM: number; confidence: number }): boolean {
  return r.confidence >= MIN_VOTE_CONFIDENCE && r.visibilityM >= CLEAR_VIS_M;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n === 0 ? NaN : n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** Latest fresh report per car. */
function latestPerCar(reports: CellReport[]): CellReport[] {
  const m = new Map<string, CellReport>();
  for (const r of reports) {
    const p = m.get(r.carId);
    if (!p || r.ts >= p.ts) m.set(r.carId, r);
  }
  return [...m.values()];
}

function cloneRecord(rec: CellRecord): CellRecord {
  return {
    cell: { ...rec.cell, center: { ...rec.cell.center }, hazards: [...rec.cell.hazards] },
    reports: rec.reports.map((r) => ({ ...r, hazards: [...r.hazards] })),
    clearingSince: rec.clearingSince,
  };
}

/** Recompute derived fields (visibility, reporters, hazards) from the fresh reports. */
function refreshAggregates(rec: CellRecord): void {
  const latest = latestPerCar(rec.reports);
  rec.cell.reporters = latest.length;
  const voting = latest.filter((r) => r.confidence >= MIN_VOTE_CONFIDENCE);
  if (voting.length) rec.cell.visibilityM = Math.round(median(voting.map((r) => r.visibilityM)));
  const hz = new Set<string>();
  for (const r of latest) for (const h of r.hazards) hz.add(h);
  rec.cell.hazards = [...hz].sort();
}

function prune(rec: CellRecord, now: number): void {
  rec.reports = rec.reports.filter((r) => now - r.ts < FRESH_MS);
  if (rec.reports.length > MAX_REPORTS_PER_CELL) rec.reports = rec.reports.slice(-MAX_REPORTS_PER_CELL);
}

/** Decide the next status from the record's current votes. */
function nextStatus(rec: CellRecord): CellStatus {
  const s = rec.cell.status;
  const latest = latestPerCar(rec.reports);
  const fogCars = latest.filter(isFogVote).length;
  const clearCars = latest.filter(isClearVote).length;
  switch (s) {
    case 'expired':
      return fogCars > 0 ? 'reported' : 'expired'; // (revival is handled in reduceCell)
    case 'reported':
      if (fogCars >= CONFIRM_REPORTERS) return 'confirmed';
      if (clearCars >= CLEAR_REPORTERS && clearCars > fogCars) return 'clearing';
      return 'reported';
    case 'confirmed':
      return clearCars >= CLEAR_REPORTERS ? 'clearing' : 'confirmed';
    case 'clearing': {
      const since = rec.clearingSince ?? -Infinity;
      const freshFog = latest.filter((r) => isFogVote(r) && r.ts >= since).length;
      return freshFog >= CONFIRM_REPORTERS ? 'confirmed' : 'clearing';
    }
  }
}

function setStatus(rec: CellRecord, to: CellStatus, now: number): Transition | null {
  const from = rec.cell.status;
  if (from === to) return null;
  rec.cell.status = to;
  if (to === 'confirmed') { rec.cell.confirmedAt = now; rec.clearingSince = null; }
  if (to === 'clearing') rec.clearingSince = now;
  if (to === 'reported') { rec.cell.confirmedAt = null; rec.clearingSince = null; }
  return { cellId: rec.cell.cellId, from, to, at: now };
}

/**
 * Pure step: fold one report into a cell record. Never mutates its input.
 * Returns record null (and no transition) when a non-fog report lands in a cell that does not exist:
 * clear air is not stored.
 */
export function reduceCell(prev: CellRecord | null, r: FogReport, now: number): StepResult {
  const cellId = cellIdFor(r.pos);
  if (prev && prev.cell.cellId !== cellId) throw new Error(`report for ${cellId} applied to cell ${prev.cell.cellId}`);
  const ts = Math.min(r.ts, now + MAX_FUTURE_SKEW_MS);
  const rep: CellReport = {
    carId: r.carId, ts,
    visibilityM: Math.max(0, r.visibilityM),
    confidence: Math.max(0, Math.min(1, r.confidence)),
    hazards: [...new Set(r.hazards ?? [])],
  };
  const stale = now - ts >= FRESH_MS;

  if (!prev || prev.cell.status === 'expired') {
    if (stale || !isFogVote(rep)) return { record: prev ? cloneRecord(prev) : null, transition: null };
    const rec: CellRecord = prev ? cloneRecord(prev) : {
      cell: {
        cellId, center: geohashDecode(cellId), status: 'reported', visibilityM: rep.visibilityM,
        reporters: 0, firstSeen: ts, lastSeen: ts, confirmedAt: null, hazards: [],
      },
      reports: [], clearingSince: null,
    };
    const from = prev ? prev.cell.status : null;
    rec.reports = [rep];
    rec.cell.status = 'reported';
    rec.cell.firstSeen = ts; rec.cell.lastSeen = ts; rec.cell.confirmedAt = null; rec.clearingSince = null;
    refreshAggregates(rec);
    // A single report can never confirm (CONFIRM_REPORTERS ≥ 2), so a new cell is always 'reported'.
    return { record: rec, transition: { cellId, from, to: 'reported', at: now } };
  }

  const rec = cloneRecord(prev);
  if (stale) return { record: rec, transition: null };
  if (!rec.reports.some((x) => x.carId === rep.carId && x.ts === rep.ts)) rec.reports.push(rep);
  rec.reports.sort((a, b) => a.ts - b.ts);
  prune(rec, now);
  rec.cell.lastSeen = Math.max(rec.cell.lastSeen, ts);
  refreshAggregates(rec);
  const transition = setStatus(rec, nextStatus(rec), now);
  return { record: rec, transition };
}

/** Pure step: advance time (pruning and expiry). */
export function tickCell(prev: CellRecord, now: number): StepResult {
  const rec = cloneRecord(prev);
  prune(rec, now);
  refreshAggregates(rec);
  let transition: Transition | null = null;
  if (rec.cell.status !== 'expired' && now - rec.cell.lastSeen >= EXPIRE_MS) {
    transition = setStatus(rec, 'expired', now);
  }
  return { record: rec, transition };
}

export interface CellAhead { cell: FogCell; distanceM: number }

/**
 * Fog cells on the route ahead of a car at `alongM`, nearest first. The cell the car is in has distance 0.
 * Expired cells are skipped. A cell counts as "on the route" if its centre is within maxOffsetM of it.
 */
export function cellsAhead(
  cells: Iterable<FogCell>, route: LatLon[], alongM: number, horizonM: number,
  opts: { maxOffsetM?: number; includeExpired?: boolean } = {},
): CellAhead[] {
  const maxOff = opts.maxOffsetM ?? 1000;
  const here = cellIdFor(pointAlongRoute(route, alongM).pos);
  const out: CellAhead[] = [];
  for (const cell of cells) {
    if (cell.status === 'expired' && !opts.includeExpired) continue;
    if (cell.cellId === here) { out.push({ cell, distanceM: 0 }); continue; }
    const pr = projectOnRoute(route, cell.center);
    if (pr.offsetM > maxOff) continue;
    const d = pr.alongM - alongM;
    if (d > 0 && d <= horizonM) out.push({ cell, distanceM: d });
  }
  out.sort((a, b) => a.distanceM - b.distanceM || a.cell.cellId.localeCompare(b.cell.cellId));
  return out;
}

/** In-memory field of cells. Thin stateful wrapper over reduceCell/tickCell. */
export class FogField {
  private recs = new Map<string, CellRecord>();

  ingest(r: FogReport, now: number): { cell: FogCell | null; transition: Transition | null } {
    const id = cellIdFor(r.pos);
    const { record, transition } = reduceCell(this.recs.get(id) ?? null, r, now);
    if (record) this.recs.set(id, record);
    return { cell: record ? { ...record.cell } : null, transition };
  }

  ingestMany(rs: FogReport[], now: number): Transition[] {
    const out: Transition[] = [];
    for (const r of [...rs].sort((a, b) => a.ts - b.ts)) {
      const t = this.ingest(r, now).transition;
      if (t) out.push(t);
    }
    return out;
  }

  tick(now: number): Transition[] {
    const out: Transition[] = [];
    for (const [id, rec] of this.recs) {
      const { record, transition } = tickCell(rec, now);
      if (record) this.recs.set(id, record);
      if (transition) out.push(transition);
    }
    return out;
  }

  /** Drop expired cells whose last report is older than keepMs. */
  gc(now: number, keepMs = 60 * 60_000): number {
    let n = 0;
    for (const [id, rec] of this.recs) {
      if (rec.cell.status === 'expired' && now - rec.cell.lastSeen > keepMs) { this.recs.delete(id); n++; }
    }
    return n;
  }

  get(cellId: string): FogCell | undefined { const r = this.recs.get(cellId); return r ? { ...r.cell } : undefined; }
  getRecord(cellId: string): CellRecord | undefined { const r = this.recs.get(cellId); return r ? cloneRecord(r) : undefined; }
  putRecord(rec: CellRecord): void { this.recs.set(rec.cell.cellId, cloneRecord(rec)); }

  cells(): FogCell[] { return [...this.recs.values()].map((r) => ({ ...r.cell, hazards: [...r.cell.hazards] })); }

  cellsAhead(route: LatLon[], alongM: number, horizonM: number, opts?: { maxOffsetM?: number }): CellAhead[] {
    return cellsAhead(this.cells(), route, alongM, horizonM, opts);
  }

  toJSON(): FogFieldJSON { return { version: 1, records: [...this.recs.values()].map(cloneRecord) }; }

  static fromJSON(json: FogFieldJSON | string): FogField {
    const j: FogFieldJSON = typeof json === 'string' ? JSON.parse(json) : json;
    if (!j || j.version !== 1 || !Array.isArray(j.records)) throw new Error('bad FogField JSON');
    const f = new FogField();
    for (const r of j.records) f.recs.set(r.cell.cellId, cloneRecord({ ...r, clearingSince: r.clearingSince ?? null }));
    return f;
  }
}

// Functional API from SPEC: applyReport on a plain Map<string, FogCell>. The per-cell report history is kept
// in a side table bound to the map instance, so the map itself stays plain FogCell values.
const sideTables = new WeakMap<Map<string, FogCell>, Map<string, CellRecord>>();

export function applyReport(
  cells: Map<string, FogCell>, r: FogReport, now: number,
): { cell: FogCell | null; transition: null | { from: CellStatus | null; to: CellStatus; cellId: string; at: number } } {
  let side = sideTables.get(cells);
  if (!side) { side = new Map(); sideTables.set(cells, side); }
  const id = cellIdFor(r.pos);
  let prev = side.get(id) ?? null;
  const existing = cells.get(id);
  if (existing && (!prev || prev.cell !== existing)) {
    // map was edited/loaded externally: adopt its cell, keep any reports we have
    prev = { cell: existing, reports: prev?.reports ?? [], clearingSince: prev?.clearingSince ?? null };
  }
  const { record, transition } = reduceCell(prev, r, now);
  if (record) { side.set(id, record); cells.set(id, record.cell); }
  return { cell: record ? record.cell : null, transition };
}

/** Companion of applyReport: expire stale cells in the map. */
export function tickCells(cells: Map<string, FogCell>, now: number): Transition[] {
  const side = sideTables.get(cells) ?? new Map<string, CellRecord>();
  sideTables.set(cells, side);
  const out: Transition[] = [];
  for (const [id, cell] of cells) {
    const prev = side.get(id);
    const rec = prev && prev.cell === cell ? prev : { cell, reports: prev?.reports ?? [], clearingSince: prev?.clearingSince ?? null };
    const { record, transition } = tickCell(rec, now);
    if (record) { side.set(id, record); cells.set(id, record.cell); }
    if (transition) out.push(transition);
  }
  return out;
}
