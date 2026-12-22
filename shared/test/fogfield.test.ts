import { describe, expect, it } from 'vitest';
import {
  CONFIRM_REPORTERS, EXPIRE_MS, FRESH_MS, FogField, applyReport, cellIdFor, cellsAhead, reduceCell, tickCells,
} from '../src/fogfield.js';
import { pointAlongRoute } from '../src/geo.js';
import { NH44_DELHI_PANIPAT } from '../src/route.js';
import type { FogCell, FogReport, LatLon } from '../src/types.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 5, 1, 30); // a January night
const MURTHAL: LatLon = { lat: 29.0310, lon: 77.0620 };

function rep(carId: string, ts: number, visibilityM: number, extra: Partial<FogReport> = {}): FogReport {
  return { carId, ts, pos: MURTHAL, headingDeg: 340, speedKmh: 40, visibilityM, confidence: 0.8, hazards: [], source: 'camera', ...extra };
}

describe('FogField crowd confirmation', () => {
  it('constants match SPEC', () => {
    expect(FRESH_MS).toBe(10 * MIN);
    expect(EXPIRE_MS).toBe(20 * MIN);
    expect(CONFIRM_REPORTERS).toBe(3);
  });

  it('first fog report creates a reported cell; 3 distinct cars confirm it', () => {
    const f = new FogField();
    const a = f.ingest(rep('car-a', T0, 60), T0);
    expect(a.transition).toMatchObject({ from: null, to: 'reported', cellId: cellIdFor(MURTHAL) });
    expect(a.cell?.status).toBe('reported');
    expect(f.ingest(rep('car-b', T0 + MIN, 40), T0 + MIN).transition).toBeNull();
    const c = f.ingest(rep('car-c', T0 + 2 * MIN, 50), T0 + 2 * MIN);
    expect(c.transition).toMatchObject({ from: 'reported', to: 'confirmed' });
    expect(c.cell).toMatchObject({ status: 'confirmed', reporters: 3, visibilityM: 50, confirmedAt: T0 + 2 * MIN, firstSeen: T0 });
  });

  it('the same car repeating itself never confirms', () => {
    const f = new FogField();
    for (let i = 0; i < 10; i++) f.ingest(rep('car-a', T0 + i * 20_000, 40), T0 + i * 20_000);
    expect(f.cells()[0]).toMatchObject({ status: 'reported', reporters: 1 });
  });

  it('clear-air reports do not create cells and low-confidence reports do not vote', () => {
    const f = new FogField();
    expect(f.ingest(rep('car-a', T0, 900), T0)).toEqual({ cell: null, transition: null });
    expect(f.ingest(rep('car-a', T0, 50, { confidence: 0.05 }), T0).cell).toBeNull();
    f.ingest(rep('car-a', T0, 50), T0);
    f.ingest(rep('car-b', T0, 50), T0);
    f.ingest(rep('car-c', T0, 50, { confidence: 0.1 }), T0);
    expect(f.cells()[0].status).toBe('reported');
    f.ingest(rep('car-d', T0, 50), T0);
    expect(f.cells()[0].status).toBe('confirmed');
  });

  it('only reports inside the freshness window count', () => {
    const f = new FogField();
    f.ingest(rep('a', T0, 50), T0);
    f.ingest(rep('b', T0 + 5 * MIN, 50), T0 + 5 * MIN);
    // a is now 11 min old → stale; b, c fresh → only 2
    expect(f.ingest(rep('c', T0 + 11 * MIN, 50), T0 + 11 * MIN).cell?.status).toBe('reported');
    expect(f.ingest(rep('d', T0 + 12 * MIN, 50), T0 + 12 * MIN).transition).toMatchObject({ to: 'confirmed' });
    // a report that is itself older than FRESH_MS is ignored
    const g = new FogField();
    expect(g.ingest(rep('x', T0 - 11 * MIN, 50), T0).cell).toBeNull();
  });

  it('confirmed → clearing needs 2 distinct cars seeing ≥ 400 m; fresh fog re-confirms', () => {
    const f = new FogField();
    for (const id of ['a', 'b', 'c']) f.ingest(rep(id, T0, 40), T0);
    expect(f.ingest(rep('d', T0 + MIN, 600), T0 + MIN).transition).toBeNull();          // one clear car
    expect(f.ingest(rep('d', T0 + 2 * MIN, 700), T0 + 2 * MIN).transition).toBeNull();  // same car again
    expect(f.ingest(rep('e', T0 + 3 * MIN, 450), T0 + 3 * MIN).transition).toMatchObject({ from: 'confirmed', to: 'clearing' });
    // the original three fog reports are older than the clearing → they do not flip it back
    expect(f.ingest(rep('a', T0 + 4 * MIN, 40), T0 + 4 * MIN).transition).toBeNull();
    f.ingest(rep('f', T0 + 5 * MIN, 30), T0 + 5 * MIN);
    expect(f.ingest(rep('g', T0 + 6 * MIN, 35), T0 + 6 * MIN).transition).toMatchObject({ from: 'clearing', to: 'confirmed' });
  });

  it('a car that drove out of the fog counts with its latest report', () => {
    const f = new FogField();
    for (const id of ['a', 'b', 'c']) f.ingest(rep(id, T0, 40), T0);
    f.ingest(rep('a', T0 + MIN, 500), T0 + MIN);
    expect(f.ingest(rep('b', T0 + 2 * MIN, 800), T0 + 2 * MIN).transition).toMatchObject({ to: 'clearing' });
  });

  it('expires after EXPIRE_MS without any report, and revives as reported', () => {
    const f = new FogField();
    for (const id of ['a', 'b', 'c']) f.ingest(rep(id, T0, 40), T0);
    expect(f.tick(T0 + 19 * MIN)).toEqual([]);
    expect(f.cells()[0].reporters).toBe(0); // all reports stale after 10 min
    expect(f.cells()[0].status).toBe('confirmed');
    const tr = f.tick(T0 + 20 * MIN);
    expect(tr).toEqual([{ cellId: cellIdFor(MURTHAL), from: 'confirmed', to: 'expired', at: T0 + 20 * MIN }]);
    expect(f.tick(T0 + 30 * MIN)).toEqual([]); // no repeated transition
    const t = T0 + 31 * MIN;
    const r = f.ingest(rep('z', t, 80), t);
    expect(r.transition).toMatchObject({ from: 'expired', to: 'reported' });
    expect(r.cell).toMatchObject({ reporters: 1, firstSeen: t, confirmedAt: null });
    expect(f.gc(t + 2 * 60 * MIN)).toBe(0); // not expired any more
  });

  it('aggregates median visibility, distinct reporters and hazards', () => {
    const f = new FogField();
    f.ingest(rep('a', T0, 30, { hazards: ['stopped-vehicle'] }), T0);
    f.ingest(rep('b', T0, 90), T0);
    f.ingest(rep('c', T0, 60, { hazards: ['animal', 'stopped-vehicle'] }), T0);
    expect(f.cells()[0]).toMatchObject({ visibilityM: 60, reporters: 3, hazards: ['animal', 'stopped-vehicle'] });
  });

  it('round-trips through JSON and keeps going', () => {
    const f = new FogField();
    f.ingest(rep('a', T0, 50), T0);
    f.ingest(rep('b', T0 + MIN, 50), T0 + MIN);
    const json = JSON.stringify(f);
    const g = FogField.fromJSON(json);
    expect(g.cells()).toEqual(f.cells());
    expect(JSON.parse(JSON.stringify(g))).toEqual(JSON.parse(json));
    expect(g.ingest(rep('b', T0 + 2 * MIN, 50), T0 + 2 * MIN).transition).toBeNull(); // b again: still 2 cars
    expect(g.ingest(rep('c', T0 + 3 * MIN, 50), T0 + 3 * MIN).transition).toMatchObject({ to: 'confirmed' });
    expect(() => FogField.fromJSON('{"version":2}')).toThrow();
  });

  it('reduceCell is pure (does not mutate its input record)', () => {
    const r1 = reduceCell(null, rep('a', T0, 50), T0).record!;
    const snapshot = JSON.stringify(r1);
    reduceCell(r1, rep('b', T0, 50), T0);
    reduceCell(r1, rep('c', T0, 50), T0);
    expect(JSON.stringify(r1)).toBe(snapshot);
    expect(() => reduceCell(r1, rep('d', T0, 50, { pos: { lat: 28.8, lon: 77.11 } }), T0)).toThrow();
  });

  it('applyReport / tickCells work on a plain Map<string, FogCell>', () => {
    const cells = new Map<string, FogCell>();
    expect(applyReport(cells, rep('a', T0, 50), T0).transition).toMatchObject({ from: null, to: 'reported' });
    applyReport(cells, rep('b', T0, 50), T0);
    applyReport(cells, rep('a', T0, 50), T0);
    expect(applyReport(cells, rep('c', T0, 50), T0).transition).toMatchObject({ from: 'reported', to: 'confirmed' });
    expect(cells.get(cellIdFor(MURTHAL))?.status).toBe('confirmed');
    expect(tickCells(cells, T0 + EXPIRE_MS)).toHaveLength(1);
    expect(cells.get(cellIdFor(MURTHAL))?.status).toBe('expired');
  });
});

describe('cellsAhead', () => {
  const route = NH44_DELHI_PANIPAT;
  const fieldAt = (alongs: number[]) => {
    const f = new FogField();
    alongs.forEach((s, i) => {
      const pos = pointAlongRoute(route, s).pos;
      for (const id of ['a', 'b', 'c']) f.ingest(rep(`${id}${i}`, T0, 40 + i, { pos }), T0);
    });
    return f;
  };

  it('orders fog cells by distance along the route and respects the horizon', () => {
    const f = fieldAt([20_000, 12_000, 30_000]);
    const ahead = f.cellsAhead(route, 10_000, 25_000);
    expect(ahead.map((c) => c.cell.visibilityM)).toEqual([41, 40, 42]);
    expect(ahead[0].distanceM).toBeGreaterThan(1500); expect(ahead[0].distanceM).toBeLessThan(2600);
    for (let i = 1; i < ahead.length; i++) expect(ahead[i].distanceM).toBeGreaterThan(ahead[i - 1].distanceM);
    expect(f.cellsAhead(route, 10_000, 5_000)).toHaveLength(1);
    expect(f.cellsAhead(route, 25_000, 10_000).map((c) => c.cell.visibilityM)).toEqual([42]); // cells behind are dropped
  });

  it('the cell the car is in has distance 0; expired cells are skipped; far-off cells are off-route', () => {
    const f = fieldAt([20_000]);
    expect(f.cellsAhead(route, 20_000, 5_000)[0].distanceM).toBe(0);
    f.tick(T0 + EXPIRE_MS);
    expect(f.cellsAhead(route, 15_000, 10_000)).toEqual([]);
    const off = new FogField();
    for (const id of ['a', 'b', 'c']) off.ingest(rep(id, T0, 40, { pos: { lat: 29.0, lon: 77.2 } }), T0); // ~13 km east
    expect(cellsAhead(off.cells(), route, 0, 70_000)).toEqual([]);
  });
});
