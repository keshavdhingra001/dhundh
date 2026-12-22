// Step Functions task Lambdas for the crowd-confirmation loop (infra/confirm.asl.json).
// Each is idempotent: re-running a task (Step Functions retry, duplicate execution) never changes the
// outcome. Every task is scoped to one cell *lifecycle* (cellId + firstSeen): if the cell was deleted by
// TTL or revived with a new firstSeen, the task answers 'gone' and this execution ends.
import {
  CONFIRM_REPORTERS, isFogVote, tickCell, type CellRecord,
} from '../shared/src/fogfield.js';
import type { CellStatus } from '../shared/src/types.js';
import { CellRepo, createDocClient } from '../server/src/store.js';

export interface TaskInput { cellId: string; firstSeen: number }
export interface MarkInput extends TaskInput { to: 'confirmed' | 'expired' }

export interface CheckResult extends TaskInput { decision: 'confirm' | 'wait' | 'expire' | 'gone'; reporters: number; status: CellStatus | null }
export interface FreshnessResult extends TaskInput { decision: 'fresh' | 'expire' | 'gone'; status: CellStatus | null }
export interface MarkResult extends TaskInput { status: CellStatus | null; changed: boolean }

function assertInput(e: unknown): asserts e is TaskInput {
  const x = e as Partial<TaskInput> | null;
  if (!x || typeof x.cellId !== 'string' || !/^[0-9b-hjkmnp-z]{6}$/.test(x.cellId) || typeof x.firstSeen !== 'number') {
    throw new Error(`InvalidTaskInput: ${JSON.stringify(e)}`);
  }
}

/** Distinct cars whose latest fresh report is a fog vote (the confirmation rule of shared/src/fogfield.ts). */
export function fogCars(rec: CellRecord): number {
  const latest = new Map<string, CellRecord['reports'][number]>();
  for (const r of rec.reports) {
    const p = latest.get(r.carId);
    if (!p || r.ts >= p.ts) latest.set(r.carId, r);
  }
  return [...latest.values()].filter(isFogVote).length;
}

const sameLifecycle = (rec: CellRecord | null, input: TaskInput): boolean =>
  !!rec && rec.cell.firstSeen === input.firstSeen;

export function createConfirmHandlers(getRepo: () => Promise<CellRepo>, now: () => number = Date.now) {
  return {
    /** After the 60 s wait: is the cell corroborated by enough distinct cars? */
    async checkCorroboration(event: TaskInput): Promise<CheckResult> {
      assertInput(event);
      const repo = await getRepo();
      const cur = await repo.get(event.cellId);
      const base = { cellId: event.cellId, firstSeen: event.firstSeen };
      if (!sameLifecycle(cur?.record ?? null, event)) return { ...base, decision: 'gone', reporters: 0, status: cur?.record.cell.status ?? null };
      const rec = tickCell(cur!.record, now()).record!;
      const s = rec.cell.status;
      const n = fogCars(rec);
      let decision: CheckResult['decision'];
      if (s === 'expired') decision = 'expire';
      else if (s === 'confirmed' || s === 'clearing' || n >= CONFIRM_REPORTERS) decision = 'confirm';
      else decision = 'wait';
      return { ...base, decision, reporters: n, status: s };
    },

    /** Every 10 minutes after confirmation: still receiving reports, or expire? */
    async checkFreshness(event: TaskInput): Promise<FreshnessResult> {
      assertInput(event);
      const repo = await getRepo();
      const cur = await repo.get(event.cellId);
      const base = { cellId: event.cellId, firstSeen: event.firstSeen };
      if (!sameLifecycle(cur?.record ?? null, event)) return { ...base, decision: 'gone', status: cur?.record.cell.status ?? null };
      const rec = tickCell(cur!.record, now()).record!;
      return { ...base, decision: rec.cell.status === 'expired' ? 'expire' : 'fresh', status: rec.cell.status };
    },

    /**
     * Persist a status, but only if the shared rules agree right now (re-verified inside the
     * conditional write). Confirming an already confirmed/clearing cell, or expiring a cell that got
     * fresh reports meanwhile, is a no-op that returns the actual status.
     */
    async markStatus(event: MarkInput): Promise<MarkResult> {
      assertInput(event);
      if (event.to !== 'confirmed' && event.to !== 'expired') throw new Error(`InvalidTaskInput: to=${String(event.to)}`);
      const repo = await getRepo();
      const base = { cellId: event.cellId, firstSeen: event.firstSeen };
      try {
        return await repo.update<MarkResult>(event.cellId, now, (cur, t) => {
          if (!cur || !sameLifecycle(cur, event)) return { record: null, result: { ...base, status: cur ? cur.cell.status : null, changed: false } };
          const rec = tickCell(cur, t).record!; // prune + expiry under the shared rules
          if (event.to === 'confirmed' && rec.cell.status === 'reported' && fogCars(rec) >= CONFIRM_REPORTERS) {
            rec.cell.status = 'confirmed';
            rec.cell.confirmedAt = t;
            rec.clearingSince = null;
          }
          const changed = rec.cell.status !== cur.cell.status;
          // Only write when the status changed: the record otherwise belongs to the request path.
          return { record: changed ? rec : null, result: { ...base, status: rec.cell.status, changed } };
        });
      } catch (err) {
        if ((err as Error).name === 'VersionConflict') {
          const e = new Error((err as Error).message);
          e.name = 'VersionConflict'; // matched by the state machine's Retry
          throw e;
        }
        throw err;
      }
    },
  };
}

// ---- Lambda entry points (lazy client; one per warm container) -------------------------------------
let repoP: Promise<CellRepo> | null = null;
const getRepo = () =>
  (repoP ??= createDocClient(process.env.AWS_REGION ?? 'us-east-1').then(
    (client) => new CellRepo({ tableName: requiredEnv('DHUNDH_TABLE'), client }),
  ));

function requiredEnv(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
}

const handlers = createConfirmHandlers(getRepo);
export const checkCorroboration = (e: TaskInput) => handlers.checkCorroboration(e);
export const checkFreshness = (e: TaskInput) => handlers.checkFreshness(e);
export const markStatus = (e: MarkInput) => handlers.markStatus(e);
