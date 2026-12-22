import { describe, expect, it } from 'vitest';
import { createCore, type CoreRequest } from '../src/core.js';
import { MemoryStore } from '../src/store.js';
import { TokenBucketLimiter } from '../src/ratelimit.js';
import type { LlmClient } from '../src/describe.js';
import type { TtsClient } from '../src/speak.js';
import type { Transition } from '../../shared/src/types.js';
import { advisory, Clock, MURTHAL, report } from './helpers.js';

function setup(opts: { llm?: LlmClient | null; tts?: TtsClient | null; reportLimiter?: TokenBucketLimiter } = {}) {
  const clock = new Clock();
  const store = new MemoryStore(clock.now);
  const published: Transition[] = [];
  const core = createCore({
    store, config: { mode: 'local' }, now: clock.now, llm: opts.llm ?? null, tts: opts.tts ?? null,
    onTransitions: (t) => published.push(...t), reportLimiter: opts.reportLimiter,
  });
  const call = async (method: string, path: string, body?: unknown, query?: Record<string, string>) => {
    const req: CoreRequest = {
      method, path, sourceIp: '10.0.0.1', query: new URLSearchParams(query ?? {}),
      body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
    };
    const res = await core.handle(req);
    const text = typeof res.body === 'string' ? res.body : '';
    return { ...res, json: text ? JSON.parse(text) : null };
  };
  return { clock, store, core, call, published };
}

describe('POST /api/reports + GET /api/fog (MemoryStore end to end)', () => {
  it('three distinct cars in fog confirm a cell; the same car repeating does not', async () => {
    const { call, clock, published } = setup();
    const r1 = await call('POST', '/api/reports', report({ carId: 'car-a' }));
    expect(r1.status).toBe(200);
    expect(r1.json.transitions).toMatchObject([{ from: null, to: 'reported' }]);

    clock.advance(5_000);
    await call('POST', '/api/reports', report({ carId: 'car-a', ts: clock.t, visibilityM: 40 }));
    await call('POST', '/api/reports', report({ carId: 'car-b', ts: clock.t, visibilityM: 60 }));
    let fog = await call('GET', '/api/fog');
    expect(fog.json.cells).toHaveLength(1);
    expect(fog.json.cells[0]).toMatchObject({ status: 'reported', reporters: 2 });

    clock.advance(20_000);
    const r3 = await call('POST', '/api/reports', [report({ carId: 'car-c', ts: clock.t, visibilityM: 35, hazards: ['stopped-vehicle'] })]);
    expect(r3.json.transitions).toMatchObject([{ from: 'reported', to: 'confirmed' }]);

    fog = await call('GET', '/api/fog');
    const cell = fog.json.cells[0];
    expect(cell).toMatchObject({ status: 'confirmed', reporters: 3, hazards: ['stopped-vehicle'], confirmedAt: clock.t });
    expect(cell.visibilityM).toBe(40); // median of the latest report per car: 40, 60, 35
    expect(fog.json.now).toBe(clock.t);
    expect(published.map((t) => t.to)).toEqual(['reported', 'confirmed']);
  });

  it('a clear-air report into an empty area stores nothing', async () => {
    const { call } = setup();
    const r = await call('POST', '/api/reports', report({ visibilityM: 1500 }));
    expect(r.status).toBe(200);
    expect(r.json.transitions).toEqual([]);
    expect((await call('GET', '/api/fog')).json.cells).toEqual([]);
  });

  it('filters by lat/lon/radiusKm', async () => {
    const { call } = setup();
    await call('POST', '/api/reports', [report({ carId: 'a' }), report({ carId: 'b', pos: { lat: 29.39, lon: 76.97 } })]);
    const near = await call('GET', '/api/fog', undefined, { lat: String(MURTHAL.lat), lon: String(MURTHAL.lon), radiusKm: '5' });
    expect(near.json.cells).toHaveLength(1);
    const all = await call('GET', '/api/fog', undefined, { lat: String(MURTHAL.lat), lon: String(MURTHAL.lon), radiusKm: '100' });
    expect(all.json.cells).toHaveLength(2);
  });

  it('expires a cell after 20 minutes without reports', async () => {
    const { call, clock, store } = setup();
    await call('POST', '/api/reports', report());
    clock.advance(20 * 60_000);
    expect((await call('GET', '/api/fog')).json.cells[0].status).toBe('expired'); // read-time view
    expect(store.tick()).toMatchObject([{ to: 'expired' }]); // the read did not swallow the transition
    expect(store.tick()).toEqual([]);
  });
});

describe('validation', () => {
  const bad: Array<[string, unknown, RegExp]> = [
    ['latitude out of range', report({ pos: { lat: 91, lon: 77 } }), /pos\.lat/],
    ['outside India', report({ pos: { lat: 51.5, lon: -0.12 } }), /service area/],
    ['absurd visibility', report({ visibilityM: 1e6 }), /visibilityM/],
    ['negative visibility', report({ visibilityM: -3 }), /visibilityM/],
    ['NaN-ish string number', { ...report(), visibilityM: '40' }, /visibilityM: must be a finite number/],
    ['confidence > 1', report({ confidence: 1.5 }), /confidence/],
    ['speed 400 km/h', report({ speedKmh: 400 }), /speedKmh/],
    ['bad carId', report({ carId: 'x y<script>' }), /carId/],
    ['stale timestamp', report({ ts: 0 }), /ts/],
    ['future timestamp', report({ ts: Date.UTC(2030, 0, 1) }), /ts/],
    ['bad source', { ...report(), source: 'satellite' }, /source/],
    ['bad hazard', report({ hazards: ['DROP TABLE'] }), /hazards\[0\]/],
    ['too many hazards', report({ hazards: Array.from({ length: 9 }, (_, i) => `h-${i}`) }), /hazards/],
    ['missing pos', { ...report(), pos: undefined }, /pos/],
    ['empty batch', [], /empty batch/],
    ['oversized batch', Array.from({ length: 51 }, (_, i) => report({ carId: `car-${i}` })), /batch larger than 50/],
    ['not an object', 42, /must be an object/],
  ];
  for (const [name, body, msg] of bad) {
    it(`rejects ${name}`, async () => {
      const { call } = setup();
      const r = await call('POST', '/api/reports', body);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('INVALID_INPUT');
      expect(r.json.error.message).toMatch(msg);
    });
  }

  it('rejects invalid JSON, missing body, and bodies over 64 KB', async () => {
    const { call } = setup();
    expect((await call('POST', '/api/reports', '{nope')).status).toBe(400);
    expect((await call('POST', '/api/reports')).status).toBe(400);
    expect((await call('POST', '/api/reports', 'x'.repeat(70_000))).status).toBe(413);
  });

  it('rejects a bad fog query', async () => {
    const { call } = setup();
    expect((await call('GET', '/api/fog', undefined, { lat: '29' })).status).toBe(400);
    expect((await call('GET', '/api/fog', undefined, { lat: '29', lon: '77', radiusKm: '5000' })).status).toBe(400);
    expect((await call('GET', '/api/fog', undefined, { lat: '29e1', lon: '77' })).status).toBe(400);
  });

  it('drops unknown report fields instead of storing them', async () => {
    const { call, store } = setup();
    await call('POST', '/api/reports', { ...report(), evil: 'x'.repeat(100) });
    expect(JSON.stringify(store.field.toJSON())).not.toContain('evil');
  });

  it('404 for unknown routes, 405 for wrong methods', async () => {
    const { call } = setup();
    expect((await call('GET', '/api/nope')).status).toBe(404);
    const r = await call('DELETE', '/api/fog');
    expect(r.status).toBe(405);
    expect(r.headers.allow).toBe('GET');
  });
});

describe('rate limiting', () => {
  it('limits per carId, independently of other cars', async () => {
    const { call } = setup({ reportLimiter: new TokenBucketLimiter({ capacity: 3, refillPerSec: 1 }) });
    for (let i = 0; i < 3; i++) expect((await call('POST', '/api/reports', report({ carId: 'spammy' }))).status).toBe(200);
    const r = await call('POST', '/api/reports', report({ carId: 'spammy' }));
    expect(r.status).toBe(429);
    expect(r.headers['retry-after']).toBe('1');
    expect((await call('POST', '/api/reports', report({ carId: 'polite' }))).status).toBe(200);
  });
});

describe('describe / speak / config', () => {
  it('describe falls back to the template when no LLM is configured', async () => {
    const { call } = setup();
    for (const lang of ['en', 'hi'] as const) {
      const r = await call('POST', '/api/describe', { advisory: advisory(), lang });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ text: advisory().text[lang], source: 'template' });
    }
  });

  it('describe returns the template when the LLM adds a number', async () => {
    const llm: LlmClient = { modelId: 'fake', complete: async () => 'Fog in 1.2 km, visibility 40 m, slow to 30 now.' };
    const { call } = setup({ llm });
    const r = await call('POST', '/api/describe', { advisory: advisory(), lang: 'en' });
    expect(r.json).toEqual({ text: advisory().text.en, source: 'template' });
  });

  it('describe uses the LLM sentence when it passes the guard', async () => {
    const llm: LlmClient = { modelId: 'fake', complete: async () => 'Fog confirmed 1.2 kilometres ahead with 40 metres visibility, please slow to 25.' };
    const { call } = setup({ llm });
    const r = await call('POST', '/api/describe', { advisory: advisory(), lang: 'en' });
    expect(r.json.source).toBe('bedrock');
  });

  it('describe validates its input', async () => {
    const { call } = setup();
    expect((await call('POST', '/api/describe', { advisory: advisory(), lang: 'fr' })).status).toBe(400);
    expect((await call('POST', '/api/describe', { advisory: { ...advisory(), level: 'apocalypse' }, lang: 'en' })).status).toBe(400);
    expect((await call('POST', '/api/describe', { advisory: { ...advisory(), text: { en: 'x'.repeat(301), hi: 'y' } }, lang: 'en' })).status).toBe(400);
  });

  it('speak returns 204 locally and audio/mpeg with a TTS client', async () => {
    expect((await setup().call('POST', '/api/speak', { text: 'Slow to 25.', lang: 'en' })).status).toBe(204);
    const tts: TtsClient = { synthesize: async () => new Uint8Array([0xff, 0xfb, 0x90]) };
    const r = await setup({ tts }).core.handle({ method: 'POST', path: '/api/speak', body: JSON.stringify({ text: 'रफ़्तार 25 करें।', lang: 'hi' }) });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('audio/mpeg');
    expect([...(r.body as Uint8Array)]).toEqual([0xff, 0xfb, 0x90]);
  });

  it('speak rejects markup and oversize text; maps TTS failure to 502', async () => {
    const { call } = setup();
    expect((await call('POST', '/api/speak', { text: '<speak>hi</speak>', lang: 'en' })).status).toBe(400);
    expect((await call('POST', '/api/speak', { text: 'a'.repeat(301), lang: 'en' })).status).toBe(400);
    const tts: TtsClient = { synthesize: async () => { throw new Error('throttled'); } };
    expect((await setup({ tts }).call('POST', '/api/speak', { text: 'ok', lang: 'en' })).status).toBe(502);
  });

  it('config reports local mode with no map style', async () => {
    const r = await setup().call('GET', '/api/config');
    expect(r.json).toEqual({ mode: 'local' });
  });
});
