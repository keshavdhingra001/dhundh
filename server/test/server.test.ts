import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { startServer } from '../src/main.js';
import { detectMode, mapStyleUrl } from '../src/env.js';
import { report } from './helpers.js';

describe('local node:http server', () => {
  let base = '';
  let srv: ReturnType<typeof startServer>;
  beforeAll(async () => {
    delete process.env.DHUNDH_TABLE;
    srv = startServer({ port: 0 });
    await new Promise<void>((ok) => srv.server.once('listening', () => ok()));
    base = `http://127.0.0.1:${(srv.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await srv.close(); });

  it('streams transitions over SSE and serves the JSON API', async () => {
    const ctrl = new AbortController();
    const sse = await fetch(`${base}/api/events`, { signal: ctrl.signal });
    expect(sse.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = sse.body!.getReader();
    const now = Date.now();
    const post = await fetch(`${base}/api/reports`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report({ ts: now })) });
    expect(post.status).toBe(200);
    let text = '';
    while (!text.includes('event: transition')) text += new TextDecoder().decode((await reader.read()).value);
    const data = JSON.parse(text.split('event: transition\ndata: ')[1]!.split('\n')[0]!);
    expect(data).toMatchObject({ from: null, to: 'reported' });
    ctrl.abort();
    expect(await (await fetch(`${base}/api/config`)).json()).toEqual({ mode: 'local' });
    expect((await fetch(`${base}/api/reports`, { method: 'POST', body: 'x'.repeat(100_000) })).status).toBe(413);
  });
});

describe('env wiring', () => {
  it('is aws only with both AWS_REGION and DHUNDH_TABLE', () => {
    expect(detectMode({})).toBe('local');
    expect(detectMode({ AWS_REGION: 'us-east-1' })).toBe('local');
    expect(detectMode({ AWS_REGION: 'us-east-1', DHUNDH_TABLE: 't' })).toBe('aws');
  });
  it('builds an Amazon Location Maps v2 style URL with the India political view', () => {
    expect(mapStyleUrl({ AWS_REGION: 'us-east-1' })).toBeUndefined();
    expect(mapStyleUrl({ AWS_REGION: 'us-east-1', MAP_API_KEY: 'v1.public.abc' })).toBe(
      'https://maps.geo.us-east-1.amazonaws.com/v2/styles/Standard/descriptor?color-scheme=Dark&political-view=IND&key=v1.public.abc',
    );
  });
});
