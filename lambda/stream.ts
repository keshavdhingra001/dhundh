// DynamoDB stream → Step Functions. Starts one confirmation-loop execution per cell lifecycle:
// when a cell item is created, or revived after expiry (its firstSeen changes).
// Execution name = `${cellId}-${firstSeen}`, so duplicate stream deliveries and retries are no-ops:
// Standard workflows reject a reused name (ExecutionAlreadyExists) for 90 days, and treat a same-name,
// same-input start of a running execution as idempotent.
import type { DynamoDBStreamEvent, DynamoDBRecord, DynamoDBBatchResponse } from 'aws-lambda';

export interface StartRequest { name: string; input: string }
export interface SfnStarter { start(req: StartRequest): Promise<'started' | 'duplicate'> }

type AttrMap = Record<string, { S?: string; N?: string } | undefined> | undefined;

const n = (img: AttrMap, k: string): number | null => {
  const v = img?.[k]?.N;
  return v === undefined ? null : Number(v);
};
const s = (img: AttrMap, k: string): string | null => img?.[k]?.S ?? null;

/** Decide whether a stream record begins a new cell lifecycle. Pure. */
export function lifecycleStart(rec: DynamoDBRecord): { cellId: string; firstSeen: number } | null {
  if (rec.eventName !== 'INSERT' && rec.eventName !== 'MODIFY') return null;
  const img = rec.dynamodb?.NewImage as AttrMap;
  const old = rec.dynamodb?.OldImage as AttrMap;
  const cellId = s(img, 'cellId');
  const firstSeen = n(img, 'firstSeen');
  if (!cellId || firstSeen === null || !Number.isFinite(firstSeen)) return null;
  if (s(img, 'status') !== 'reported') return null; // a lifecycle always starts as 'reported'
  if (rec.eventName === 'MODIFY' && n(old, 'firstSeen') === firstSeen) return null;
  return { cellId, firstSeen };
}

export function executionName(cellId: string, firstSeen: number): string {
  // [A-Za-z0-9-_], ≤ 80 chars: geohash (6) + '-' + epoch ms (13).
  return `${cellId}-${Math.trunc(firstSeen)}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
}

export function createStreamHandler(getStarter: () => Promise<SfnStarter>, log: (e: Record<string, unknown>) => void = (e) => console.log(JSON.stringify(e))) {
  return async (event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> => {
    const failures: DynamoDBBatchResponse['batchItemFailures'] = [];
    const starter = await getStarter();
    for (const rec of event.Records) {
      const start = lifecycleStart(rec);
      if (!start) continue;
      try {
        const name = executionName(start.cellId, start.firstSeen);
        const result = await starter.start({ name, input: JSON.stringify(start) });
        log({ evt: 'sfn-start', name, result });
      } catch (err) {
        log({ evt: 'sfn-start-error', cellId: start.cellId, message: err instanceof Error ? err.message : String(err) });
        // Report partial failure: Lambda retries from this record (ReportBatchItemFailures).
        if (rec.dynamodb?.SequenceNumber) failures.push({ itemIdentifier: rec.dynamodb.SequenceNumber });
        break; // stream order matters: stop at the first failure
      }
    }
    return { batchItemFailures: failures };
  };
}

let starterP: Promise<SfnStarter> | null = null;
function getSfnStarter(): Promise<SfnStarter> {
  return (starterP ??= import('@aws-sdk/client-sfn').then((m) => {
    const client = new m.SFNClient({ region: process.env.AWS_REGION });
    const stateMachineArn = process.env.STATE_MACHINE_ARN;
    if (!stateMachineArn) throw new Error('missing env STATE_MACHINE_ARN');
    return {
      async start({ name, input }: StartRequest) {
        try {
          await client.send(new m.StartExecutionCommand({ stateMachineArn, name, input }));
          return 'started' as const;
        } catch (err) {
          if ((err as { name?: string }).name === 'ExecutionAlreadyExists') return 'duplicate' as const;
          throw err;
        }
      },
    };
  }));
}

export const handler = createStreamHandler(getSfnStarter);
