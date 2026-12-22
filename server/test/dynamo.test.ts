import { describe, expect, it } from 'vitest';
import { CellRepo, DynamoStore, VersionConflictError, TTL_GRACE_MS } from '../src/store.js';
import { EXPIRE_MS, cellIdFor } from '../../shared/src/fogfield.js';
import { FakeDocClient } from './fakeDynamo.js';
import { Clock, MURTHAL, report } from './helpers.js';

const mk = (client: FakeDocClient, clock: Clock, maxAttempts = 6) =>
  new DynamoStore({ tableName: 'Fog', client, now: clock.now, backoffMs: 0, readCacheMs: 0, maxAttempts });

describe('DynamoStore', () => {
  it('stores one item per cell with version, TTL and the serialised record; three cars confirm', async () => {
    const db = new FakeDocClient();
    const clock = new Clock();
    const store = mk(db, clock);
    expect(await store.ingest([report({ carId: 'a' })])).toMatchObject([{ to: 'reported', from: null }]);
    const id = cellIdFor(MURTHAL);
    const item = db.items.get(id)!;
    expect(item).toMatchObject({ cellId: id, version: 1, status: 'reported', reporters: 1 });
    expect(item.expiresAt).toBe(Math.ceil((clock.t + EXPIRE_MS + TTL_GRACE_MS) / 1000));
    expect(JSON.parse(item.record).reports).toHaveLength(1);

    clock.advance(1000);
    const t = await store.ingest([report({ carId: 'b', ts: clock.t }), report({ carId: 'c', ts: clock.t + 1 })]);
    expect(t).toMatchObject([{ from: 'reported', to: 'confirmed' }]);
    expect(db.items.get(id)!.version).toBe(2); // one conditional write per cell per batch
    const cells = await store.getCells();
    expect(cells).toMatchObject([{ cellId: id, status: 'confirmed', reporters: 3 }]);
  });

  it('retries on a version conflict and loses no report', async () => {
    const db = new FakeDocClient();
    const clock = new Clock();
    const store = mk(db, clock);
    await store.ingest([report({ carId: 'a' })]);
    // A concurrent writer (another Lambda) slips in car 'b' just before our first conditional put.
    let injected = false;
    db.beforePut = () => {
      if (injected) return;
      injected = true;
      db.beforePut = undefined;
      const item = db.items.get(cellIdFor(MURTHAL))!;
      const rec = JSON.parse(item.record);
      rec.reports.push({ carId: 'b', ts: clock.t, visibilityM: 50, confidence: 0.9, hazards: [] });
      item.record = JSON.stringify(rec);
      item.version += 1;
    };
    const t = await store.ingest([report({ carId: 'c', ts: clock.t + 1 })]);
    const repo = await store.repo();
    expect(repo.conflicts).toBe(1);
    const rec = JSON.parse(db.items.get(cellIdFor(MURTHAL))!.record);
    expect(rec.reports.map((r: { carId: string }) => r.carId).sort()).toEqual(['a', 'b', 'c']);
    expect(rec.cell.status).toBe('confirmed');
    expect(t).toMatchObject([{ to: 'confirmed' }]);
  });

  it('parallel writers on the same cell all land (optimistic concurrency)', async () => {
    const db = new FakeDocClient();
    const clock = new Clock();
    const stores = Array.from({ length: 8 }, () => mk(db, clock, 20));
    await Promise.all(stores.map((s, i) => s.ingest([report({ carId: `car-${i}`, ts: clock.t + i })])));
    const rec = JSON.parse(db.items.get(cellIdFor(MURTHAL))!.record);
    expect(new Set(rec.reports.map((r: { carId: string }) => r.carId)).size).toBe(8);
    expect(rec.cell.status).toBe('confirmed');
    const conflicts = (await Promise.all(stores.map((s) => s.repo()))).reduce((n, r) => n + r.conflicts, 0);
    expect(conflicts).toBeGreaterThan(0);
  });

  it('gives up with VersionConflictError after maxAttempts', async () => {
    const db = new FakeDocClient();
    const clock = new Clock();
    const store = mk(db, clock, 3);
    await store.ingest([report({ carId: 'a' })]);
    db.beforePut = () => { db.items.get(cellIdFor(MURTHAL))!.version += 1; };
    await expect(store.ingest([report({ carId: 'b' })])).rejects.toBeInstanceOf(VersionConflictError);
  });

  it('writes nothing for clear air or a duplicate report (idempotent)', async () => {
    const db = new FakeDocClient();
    const clock = new Clock();
    const store = mk(db, clock);
    await store.ingest([report({ visibilityM: 1500 })]);
    expect(db.items.size).toBe(0);
    await store.ingest([report({ carId: 'a' })]);
    const before = db.calls.filter((c) => c === 'PutCommand').length;
    await store.ingest([report({ carId: 'a' })]); // exact retry of the same report
    expect(db.calls.filter((c) => c === 'PutCommand').length).toBe(before);
    expect(db.items.get(cellIdFor(MURTHAL))!.version).toBe(1);
  });

  it('getCells paginates the scan and evaluates expiry at read time', async () => {
    const db = new FakeDocClient();
    const clock = new Clock();
    const store = mk(db, clock);
    const pts = [MURTHAL, { lat: 29.13, lon: 77.02 }, { lat: 29.2, lon: 76.99 }, { lat: 28.85, lon: 77.1 }, { lat: 29.39, lon: 76.97 }];
    await store.ingest(pts.map((pos, i) => report({ carId: `c${i}`, pos })));
    expect(await store.getCells()).toHaveLength(5);
    clock.advance(EXPIRE_MS);
    expect((await store.getCells()).every((c) => c.status === 'expired')).toBe(true);
    expect(db.items.get(cellIdFor(MURTHAL))!.status).toBe('reported'); // reads never write
  });

  it('CellRepo.update skips the write when fn returns null', async () => {
    const db = new FakeDocClient();
    const repo = new CellRepo({ tableName: 'Fog', client: db, backoffMs: 0 });
    expect(await repo.update('ttnfv2', () => 1, () => ({ record: null, result: 'noop' }))).toBe('noop');
    expect(db.calls).toEqual(['GetCommand']);
  });
});
