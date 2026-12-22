import { describe, expect, it } from 'vitest';
import type { DynamoDBRecord } from 'aws-lambda';
import { createConfirmHandlers } from '../../lambda/confirm.js';
import { createStreamHandler, executionName, lifecycleStart, type SfnStarter } from '../../lambda/stream.js';
import { createApiHandler, clientIp, toLambdaResult } from '../../lambda/api.js';
import { createCore } from '../src/core.js';
import { DynamoStore } from '../src/store.js';
import { EXPIRE_MS, cellIdFor } from '../../shared/src/fogfield.js';
import { FakeDocClient } from './fakeDynamo.js';
import { Clock, MURTHAL, T0, report } from './helpers.js';

const CELL = cellIdFor(MURTHAL);

function world() {
  const db = new FakeDocClient();
  const clock = new Clock();
  const store = new DynamoStore({ tableName: 'Fog', client: db, now: clock.now, backoffMs: 0, readCacheMs: 0 });
  const h = createConfirmHandlers(() => store.repo(), clock.now);
  return { db, clock, store, h, input: { cellId: CELL, firstSeen: T0 } };
}

describe('confirm task Lambdas', () => {
  it('checkCorroboration: wait with one car, confirm with three', async () => {
    const { store, h, input, clock } = world();
    await store.ingest([report({ carId: 'a' })]);
    clock.advance(60_000);
    expect(await h.checkCorroboration(input)).toMatchObject({ decision: 'wait', reporters: 1, status: 'reported' });
    await store.ingest([report({ carId: 'b', ts: clock.t }), report({ carId: 'c', ts: clock.t })]);
    expect(await h.checkCorroboration(input)).toMatchObject({ decision: 'confirm', reporters: 3, status: 'confirmed' });
  });

  it('markStatus confirmed is verified against the rules and idempotent', async () => {
    const { store, h, input, db } = world();
    await store.ingest([report({ carId: 'a' })]);
    // Rules do not hold (one car): refuses to confirm.
    expect(await h.markStatus({ ...input, to: 'confirmed' })).toMatchObject({ status: 'reported', changed: false });
    // Simulate a cell whose reports were stored but whose status lagged (e.g. written by an older build).
    const item = db.items.get(CELL)!;
    const rec = JSON.parse(item.record);
    rec.reports.push({ carId: 'b', ts: T0, visibilityM: 30, confidence: 0.9, hazards: [] }, { carId: 'c', ts: T0, visibilityM: 30, confidence: 0.9, hazards: [] });
    item.record = JSON.stringify(rec);
    const first = await h.markStatus({ ...input, to: 'confirmed' });
    expect(first).toMatchObject({ status: 'confirmed', changed: true });
    const v = db.items.get(CELL)!.version;
    expect(await h.markStatus({ ...input, to: 'confirmed' })).toMatchObject({ status: 'confirmed', changed: false });
    expect(db.items.get(CELL)!.version).toBe(v);
  });

  it('checkFreshness / markStatus expired follow the 20-minute rule', async () => {
    const { store, h, input, clock, db } = world();
    await store.ingest(['a', 'b', 'c'].map((carId) => report({ carId })));
    clock.advance(10 * 60_000);
    expect(await h.checkFreshness(input)).toMatchObject({ decision: 'fresh', status: 'confirmed' });
    expect(await h.markStatus({ ...input, to: 'expired' })).toMatchObject({ status: 'confirmed', changed: false });
    clock.advance(EXPIRE_MS);
    expect(await h.checkFreshness(input)).toMatchObject({ decision: 'expire' });
    expect(await h.markStatus({ ...input, to: 'expired' })).toMatchObject({ status: 'expired', changed: true });
    expect(db.items.get(CELL)!.status).toBe('expired');
    expect(await h.markStatus({ ...input, to: 'expired' })).toMatchObject({ status: 'expired', changed: false });
  });

  it("answers 'gone' for a deleted cell or a newer lifecycle", async () => {
    const { store, h, input, clock, db } = world();
    expect(await h.checkCorroboration(input)).toMatchObject({ decision: 'gone' });
    await store.ingest([report({ carId: 'a' })]);
    clock.advance(EXPIRE_MS + 1000);
    await h.markStatus({ ...input, to: 'expired' });
    await store.ingest([report({ carId: 'z', ts: clock.t })]); // revived: new firstSeen
    expect(JSON.parse(db.items.get(CELL)!.record).cell.firstSeen).toBe(clock.t);
    expect(await h.checkFreshness(input)).toMatchObject({ decision: 'gone' });
    expect(await h.markStatus({ ...input, to: 'expired' })).toMatchObject({ changed: false, status: 'reported' });
  });

  it('rejects malformed task input', async () => {
    const { h } = world();
    await expect(h.checkCorroboration({ cellId: 'DROP', firstSeen: 1 })).rejects.toThrow(/InvalidTaskInput/);
    await expect(h.markStatus({ cellId: CELL, firstSeen: 1, to: 'deleted' as never })).rejects.toThrow(/InvalidTaskInput/);
  });
});

const streamRec = (eventName: 'INSERT' | 'MODIFY' | 'REMOVE', img: { status: string; firstSeen: number } | null, old?: { firstSeen: number }, seq = '1'): DynamoDBRecord => ({
  eventName,
  dynamodb: {
    SequenceNumber: seq,
    NewImage: img ? { cellId: { S: CELL }, status: { S: img.status }, firstSeen: { N: String(img.firstSeen) } } : undefined,
    OldImage: old ? { cellId: { S: CELL }, firstSeen: { N: String(old.firstSeen) } } : undefined,
  },
});

describe('stream → Step Functions', () => {
  it('starts on INSERT and on revival, not on ordinary updates or removals', () => {
    expect(lifecycleStart(streamRec('INSERT', { status: 'reported', firstSeen: T0 }))).toEqual({ cellId: CELL, firstSeen: T0 });
    expect(lifecycleStart(streamRec('MODIFY', { status: 'confirmed', firstSeen: T0 }, { firstSeen: T0 }))).toBeNull();
    expect(lifecycleStart(streamRec('MODIFY', { status: 'reported', firstSeen: T0 }, { firstSeen: T0 }))).toBeNull();
    expect(lifecycleStart(streamRec('MODIFY', { status: 'reported', firstSeen: T0 + 5 }, { firstSeen: T0 }))).toEqual({ cellId: CELL, firstSeen: T0 + 5 });
    expect(lifecycleStart(streamRec('REMOVE', null))).toBeNull();
    expect(executionName(CELL, T0)).toBe(`${CELL}-${T0}`);
  });

  it('dedupes by execution name and reports partial batch failures', async () => {
    const seen = new Set<string>();
    let fail = false;
    const starter: SfnStarter = {
      async start({ name }) {
        if (fail) throw new Error('ThrottlingException');
        if (seen.has(name)) return 'duplicate';
        seen.add(name);
        return 'started';
      },
    };
    const logs: Record<string, unknown>[] = [];
    const handler = createStreamHandler(async () => starter, (e) => logs.push(e));
    const ins = streamRec('INSERT', { status: 'reported', firstSeen: T0 });
    expect(await handler({ Records: [ins, ins] })).toEqual({ batchItemFailures: [] });
    expect(logs.map((l) => l.result)).toEqual(['started', 'duplicate']);
    fail = true;
    const r = await handler({ Records: [streamRec('INSERT', { status: 'reported', firstSeen: T0 + 9 }, undefined, '42')] });
    expect(r).toEqual({ batchItemFailures: [{ itemIdentifier: '42' }] });
  });
});

describe('API Lambda adapter', () => {
  it('maps HTTP API v2 events through the core, base64-encoding audio', async () => {
    const db = new FakeDocClient();
    const clock = new Clock();
    const store = new DynamoStore({ tableName: 'Fog', client: db, now: clock.now, backoffMs: 0, readCacheMs: 0 });
    const core = createCore({ store, config: { mode: 'aws', region: 'us-east-1' }, now: clock.now, tts: { synthesize: async () => new Uint8Array([1, 2, 3]) } });
    const handler = createApiHandler(() => core);
    const ev = (method: string, path: string, body?: unknown, b64 = false) => ({
      version: '2.0', routeKey: '$default', rawPath: path, rawQueryString: '', headers: { 'cloudfront-viewer-address': '203.0.113.9:4431' },
      isBase64Encoded: b64,
      body: body === undefined ? undefined : b64 ? Buffer.from(JSON.stringify(body)).toString('base64') : JSON.stringify(body),
      requestContext: { http: { method, path, sourceIp: '130.176.0.1', protocol: 'HTTP/1.1', userAgent: 't' } },
    }) as never;
    const post = await handler(ev('POST', '/api/reports', report(), true));
    expect(post.statusCode).toBe(200);
    expect(JSON.parse(post.body!).transitions).toMatchObject([{ to: 'reported' }]);
    const fog = await handler(ev('GET', '/api/fog'));
    expect(JSON.parse(fog.body!).cells).toHaveLength(1);
    const audio = await handler(ev('POST', '/api/speak', { text: 'Slow to 25.', lang: 'en' }));
    expect(audio).toMatchObject({ statusCode: 200, isBase64Encoded: true, body: Buffer.from([1, 2, 3]).toString('base64') });
    expect((await handler(ev('GET', '/api/events'))).statusCode).toBe(404);
    expect(JSON.parse((await handler(ev('GET', '/api/config'))).body!)).toEqual({ mode: 'aws', region: 'us-east-1' });
    expect(clientIp(ev('GET', '/'))).toBe('203.0.113.9');
    expect(toLambdaResult({ status: 204, headers: {}, body: '' })).toEqual({ statusCode: 204, headers: {}, body: '' });
  });
});
