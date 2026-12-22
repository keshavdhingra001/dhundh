import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { startServer } from '../src/main.js';
import { detectMode, mapStyleUrl, wireFromEnv } from '../src/env.js';
import { report } from './helpers.js';

describe('local node:http server', () => {
  let base = '';
  let srv: ReturnType<typeof startServer>;
  let webDir = '';
  beforeAll(async () => {
    delete process.env.DHUNDH_TABLE;
    delete process.env.DHUNDH_PLATFORM;
    delete process.env.DHUNDH_REGION;
    webDir = mkdtempSync(join(tmpdir(), 'dhundh-web-'));
    mkdirSync(join(webDir, 'fonts'), { recursive: true });
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Dhundh</title>');
    writeFileSync(join(webDir, 'fonts', 'Inter.ttf'), Buffer.from([0, 1, 0, 0]));
    srv = startServer({ port: 0, webDir });
    await new Promise<void>((ok) => srv.server.once('listening', () => ok()));
    base = `http://127.0.0.1:${(srv.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await srv.close();
    rmSync(webDir, { recursive: true, force: true });
  });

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

  it('serves static SPA assets, font MIME types, and HEAD requests cleanly', async () => {
    const head = await fetch(`${base}/`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toContain('text/html');
    expect(await head.text()).toBe('');

    const font = await fetch(`${base}/fonts/Inter.ttf`);
    expect(font.status).toBe(200);
    expect(font.headers.get('content-type')).toBe('font/ttf');
    expect(font.headers.get('cache-control')).toContain('immutable');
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
  it('propagates optional Azure deployment metadata in local runtime mode', () => {
    const w = wireFromEnv({ DHUNDH_PLATFORM: 'azure', DHUNDH_REGION: 'uaenorth' });
    expect(w.config).toEqual({ mode: 'local', platform: 'azure', region: 'uaenorth' });
  });
});
