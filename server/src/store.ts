// Fog cell persistence. Two implementations of one interface:
//   MemoryStore — the shared FogField in process memory (local dev, tests).
//   DynamoStore — one DynamoDB item per cell holding the serialised CellRecord (cell + its fresh reports),
//                 optimistic concurrency on a numeric `version` attribute, bounded retry on conflict, TTL.
// Both run the exact same pure state machine (shared/src/fogfield.ts reduceCell/tickCell), so local and
// cloud behave identically.
import type { FogCell, FogReport, Transition } from '../../shared/src/types.js';
import {
  EXPIRE_MS, FogField, cellIdFor, reduceCell, tickCell, type CellRecord,
} from '../../shared/src/fogfield.js';

export interface FogStore {
  getCells(): Promise<FogCell[]>;
  ingest(r: FogReport[]): Promise<Transition[]>;
}

// ---------------------------------------------------------------------------------------------
// MemoryStore
// ---------------------------------------------------------------------------------------------

export class MemoryStore implements FogStore {
  readonly field = new FogField();
  constructor(private now: () => number = Date.now) {}

  async ingest(reports: FogReport[]): Promise<Transition[]> {
    return this.field.ingestMany(reports, this.now());
  }

  async getCells(): Promise<FogCell[]> {
    // Read-time view (prune + expiry evaluated now) without mutating: state changes only through ingest()
    // and tick(), so every transition reaches the SSE bus exactly once.
    const now = this.now();
    return this.field.toJSON().records.map((rec) => tickCell(rec, now).record!.cell);
  }

  /** Advance time: expiry + garbage collection. The local server calls this on an interval. */
  tick(): Transition[] {
    const now = this.now();
    const t = this.field.tick(now);
    this.field.gc(now);
    return t;
  }
}

// ---------------------------------------------------------------------------------------------
// DynamoDB cell repository (shared by DynamoStore and the Step Functions task Lambdas)
// ---------------------------------------------------------------------------------------------

/** Anything with the DynamoDBDocumentClient `send` shape. Injected in tests. */
export interface DocClientLike {
  send(command: any): Promise<any>;
}

export interface CellItem {
  cellId: string;
  version: number;
  record: string;        // JSON CellRecord
  status: string;
  firstSeen: number;
  lastSeen: number;
  reporters: number;
  visibilityM: number;
  lat: number;
  lon: number;
  updatedAt: number;
  expiresAt: number;     // epoch SECONDS (DynamoDB TTL)
}

/** Expired cells stay readable for this long after their last report, then DynamoDB TTL deletes them. */
export const TTL_GRACE_MS = 60 * 60_000;

export class VersionConflictError extends Error {
  override name = 'VersionConflict';
  constructor(cellId: string, attempts: number) {
    super(`version conflict on cell ${cellId} after ${attempts} attempts`);
  }
}

type Commands = { GetCommand: any; PutCommand: any; ScanCommand: any };

let commandsP: Promise<Commands> | null = null;
function loadCommands(): Promise<Commands> {
  return (commandsP ??= import('@aws-sdk/lib-dynamodb').then((m) => ({
    GetCommand: m.GetCommand, PutCommand: m.PutCommand, ScanCommand: m.ScanCommand,
  })));
}

export async function createDocClient(region: string): Promise<DocClientLike> {
  const [{ DynamoDBClient }, { DynamoDBDocumentClient }] = await Promise.all([
    import('@aws-sdk/client-dynamodb'),
    import('@aws-sdk/lib-dynamodb'),
  ]);
  return DynamoDBDocumentClient.from(new DynamoDBClient({ region }), {
    marshallOptions: { removeUndefinedValues: true },
  });
}

export function recordToItem(rec: CellRecord, version: number, now: number): CellItem {
  const c = rec.cell;
  return {
    cellId: c.cellId,
    version,
    record: JSON.stringify(rec),
    status: c.status,
    firstSeen: c.firstSeen,
    lastSeen: c.lastSeen,
    reporters: c.reporters,
    visibilityM: c.visibilityM,
    lat: c.center.lat,
    lon: c.center.lon,
    updatedAt: now,
    expiresAt: Math.ceil((c.lastSeen + EXPIRE_MS + TTL_GRACE_MS) / 1000),
  };
}

export interface StoredRecord { record: CellRecord; version: number }

export interface CellRepoOptions {
  tableName: string;
  client: DocClientLike;
  maxAttempts?: number;
  /** Backoff base in ms (full jitter). Tests pass 0. */
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export class CellRepo {
  readonly maxAttempts: number;
  conflicts = 0;
  private backoffMs: number;
  private sleep: (ms: number) => Promise<void>;
  private random: () => number;

  constructor(private opts: CellRepoOptions) {
    this.maxAttempts = opts.maxAttempts ?? 6;
    this.backoffMs = opts.backoffMs ?? 15;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = opts.random ?? Math.random;
  }

  async get(cellId: string): Promise<StoredRecord | null> {
    const { GetCommand } = await loadCommands();
    const res = await this.opts.client.send(new GetCommand({ TableName: this.opts.tableName, Key: { cellId }, ConsistentRead: true }));
    const item = res?.Item as CellItem | undefined;
    if (!item) return null;
    return { record: JSON.parse(item.record) as CellRecord, version: Number(item.version) };
  }

  /** Conditional write: succeeds only if the stored version is still `expected` (null ⇒ item must not exist). */
  async put(rec: CellRecord, expected: number | null, now: number): Promise<boolean> {
    const { PutCommand } = await loadCommands();
    const next = (expected ?? 0) + 1;
    try {
      await this.opts.client.send(new PutCommand({
        TableName: this.opts.tableName,
        Item: recordToItem(rec, next, now),
        ...(expected === null
          ? { ConditionExpression: 'attribute_not_exists(cellId)' }
          : { ConditionExpression: '#v = :expected', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':expected': expected } }),
      }));
      return true;
    } catch (err) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  }

  /**
   * Read-modify-write with optimistic concurrency. `fn` is pure: given the current record (or null) it
   * returns the record to store (or null to write nothing) plus a result. Retries on version conflict
   * with full-jitter exponential backoff; throws VersionConflictError when attempts run out.
   */
  async update<T>(cellId: string, now: () => number, fn: (cur: CellRecord | null, t: number) => { record: CellRecord | null; result: T }): Promise<T> {
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const cur = await this.get(cellId);
      const t = now();
      const { record, result } = fn(cur?.record ?? null, t);
      if (!record || (cur && JSON.stringify(record) === JSON.stringify(cur.record))) return result;
      if (await this.put(record, cur?.version ?? null, t)) return result;
      this.conflicts++;
      if (attempt < this.maxAttempts && this.backoffMs > 0) {
        await this.sleep(this.random() * this.backoffMs * 2 ** (attempt - 1));
      }
    }
    throw new VersionConflictError(cellId, this.maxAttempts);
  }

  async scanAll(): Promise<CellRecord[]> {
    const { ScanCommand } = await loadCommands();
    const out: CellRecord[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const res = await this.opts.client.send(new ScanCommand({
        TableName: this.opts.tableName,
        ProjectionExpression: '#r',
        ExpressionAttributeNames: { '#r': 'record' },
        ExclusiveStartKey,
      }));
      for (const it of (res?.Items ?? []) as Pick<CellItem, 'record'>[]) out.push(JSON.parse(it.record) as CellRecord);
      ExclusiveStartKey = res?.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out;
  }
}

// ---------------------------------------------------------------------------------------------
// DynamoStore
// ---------------------------------------------------------------------------------------------

export interface DynamoStoreOptions extends Omit<CellRepoOptions, 'client'> {
  client?: DocClientLike;
  region?: string;
  now?: () => number;
  /** Memoise getCells for this long (absorbs 1.5 s polling from many clients). 0 disables. */
  readCacheMs?: number;
}

export class DynamoStore implements FogStore {
  private repoP: Promise<CellRepo>;
  private now: () => number;
  private readCacheMs: number;
  private cache: { at: number; cells: Promise<FogCell[]> } | null = null;

  constructor(opts: DynamoStoreOptions) {
    this.now = opts.now ?? Date.now;
    this.readCacheMs = opts.readCacheMs ?? 1000;
    const clientP = opts.client ? Promise.resolve(opts.client) : createDocClient(opts.region ?? 'us-east-1');
    this.repoP = clientP.then((client) => new CellRepo({ ...opts, client }));
  }

  repo(): Promise<CellRepo> { return this.repoP; }

  async ingest(reports: FogReport[]): Promise<Transition[]> {
    const repo = await this.repoP;
    const byCell = new Map<string, FogReport[]>();
    for (const r of reports) {
      const id = cellIdFor(r.pos);
      const list = byCell.get(id);
      if (list) list.push(r); else byCell.set(id, [r]);
    }
    const perCell = await Promise.all([...byCell].map(([cellId, rs]) => {
      const sorted = [...rs].sort((a, b) => a.ts - b.ts);
      return repo.update(cellId, this.now, (cur, t) => {
        let rec = cur;
        const transitions: Transition[] = [];
        for (const r of sorted) {
          const step = reduceCell(rec, r, t);
          rec = step.record;
          if (step.transition) transitions.push(step.transition);
        }
        return { record: rec, result: transitions };
      });
    }));
    this.cache = null;
    return perCell.flat().sort((a, b) => a.at - b.at || a.cellId.localeCompare(b.cellId));
  }

  async getCells(): Promise<FogCell[]> {
    const t = this.now();
    if (this.cache && t - this.cache.at < this.readCacheMs) return this.cache.cells;
    const cells = this.repoP
      .then((repo) => repo.scanAll())
      // Read-time view: prune + expiry evaluated now, without writing. The Step Functions loop persists expiry.
      .then((recs) => recs.map((rec) => tickCell(rec, t).record!.cell));
    this.cache = { at: t, cells };
    cells.catch(() => { if (this.cache?.cells === cells) this.cache = null; });
    return cells;
  }
}
