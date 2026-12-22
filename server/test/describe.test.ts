import { describe, expect, it } from 'vitest';
import { describeAdvisory, extractNumbers, guardSentence, type LlmClient } from '../src/describe.js';
import { CachedTts, speechCacheKey } from '../src/speak.js';
import { advisory } from './helpers.js';

const fake = (out: string | (() => Promise<string>)): LlmClient & { calls: number } => {
  const c = { modelId: 'fake', calls: 0, complete: async () => { c.calls++; return typeof out === 'string' ? out : out(); } };
  return c;
};

describe('extractNumbers', () => {
  it('normalises separators, decimals and Devanagari digits', () => {
    expect(extractNumbers('1,200 m, 1.20 km, ४० मीटर, 007')).toEqual(['1200', '1.2', '40', '7']);
  });
});

describe('guardSentence', () => {
  const a = advisory();
  it('accepts a faithful one-sentence rephrase', () => {
    expect(guardSentence('Fog confirmed 1.2 km ahead, visibility 40 metres, slow down to 25.', a, 'en')).toMatchObject({ ok: true });
    expect(guardSentence('"1.2 किलोमीटर आगे घना कोहरा है, रफ़्तार 25 करें।"', a, 'hi')).toEqual({ ok: true, text: '1.2 किलोमीटर आगे घना कोहरा है, रफ़्तार 25 करें।' });
  });
  it('rejects a sentence containing a number that is not in the input', () => {
    expect(guardSentence('Fog in 1.2 km, visibility 40 m, slow to 30.', a, 'en')).toEqual({ ok: false, reason: 'new-number:30' });
    expect(guardSentence('Fog in 2 km, slow to 25.', a, 'en')).toEqual({ ok: false, reason: 'new-number:2' });
    expect(guardSentence('रफ़्तार ३० करें, आगे कोहरा 25', a, 'hi')).toEqual({ ok: false, reason: 'new-number:30' });
  });
  it('rejects spelled-out numbers absent from the input', () => {
    expect(guardSentence('Slow to 25, fog for the next three kilometres.', a, 'en')).toEqual({ ok: false, reason: 'number-word:three' });
  });
  it('rejects more than one sentence, more than 25 words, markup, and the wrong script', () => {
    expect(guardSentence('Fog ahead. Slow to 25.', a, 'en')).toMatchObject({ ok: false, reason: 'multiple-sentences' });
    expect(guardSentence(`Slow to 25 ${'please '.repeat(25)}`, a, 'en')).toMatchObject({ ok: false, reason: 'too-many-words' });
    expect(guardSentence('**Slow to 25**', a, 'en')).toMatchObject({ ok: false, reason: 'markup' });
    expect(guardSentence('Slow to 25.', a, 'hi')).toMatchObject({ ok: false, reason: 'wrong-script' });
    expect(guardSentence('Slow to 25.\nThanks', a, 'en')).toMatchObject({ ok: false, reason: 'multi-line' });
    expect(guardSentence('   ', a, 'en')).toMatchObject({ ok: false, reason: 'empty' });
  });
  it('rejects a rephrase that drops the safe speed', () => {
    expect(guardSentence('Thick fog ahead, please drive carefully.', a, 'en')).toEqual({ ok: false, reason: 'missing-safe-speed' });
  });
});

describe('describeAdvisory', () => {
  it('uses the template when there is no LLM (no keys)', async () => {
    expect(await describeAdvisory(advisory(), 'hi', { llm: null })).toEqual({ text: advisory().text.hi, source: 'template', fallbackReason: 'no-llm' });
  });
  it('rejects an LLM sentence containing a new number', async () => {
    const r = await describeAdvisory(advisory(), 'en', { llm: fake('Visibility is 40 metres, slow to 20 for the next 1.2 km.') });
    expect(r).toEqual({ text: advisory().text.en, source: 'template', fallbackReason: 'guard:new-number:20' });
  });
  it('falls back on timeout (2.5 s by default) and on errors', async () => {
    const never = fake(() => new Promise<string>(() => {}));
    const t0 = Date.now();
    const r = await describeAdvisory(advisory(), 'en', { llm: never, timeoutMs: 50 });
    expect(r).toMatchObject({ source: 'template', fallbackReason: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(1000);
    const boom = fake(() => Promise.reject(new Error('AccessDeniedException')));
    expect(await describeAdvisory(advisory(), 'en', { llm: boom })).toMatchObject({ source: 'template', fallbackReason: 'llm-error' });
  });
  it('accepts a good sentence and caches it', async () => {
    const llm = fake('Fog confirmed 1.2 kilometres ahead, visibility only 40 metres, slow to 25.');
    const cache = new Map();
    const r1 = await describeAdvisory(advisory(), 'en', { llm, cache });
    const r2 = await describeAdvisory(advisory(), 'en', { llm, cache });
    expect(r1).toEqual({ text: 'Fog confirmed 1.2 kilometres ahead, visibility only 40 metres, slow to 25.', source: 'bedrock' });
    expect(r2).toEqual(r1);
    expect(llm.calls).toBe(1);
  });
  it('passes the advisory to the model as structured input', async () => {
    let seen = '';
    const llm: LlmClient = { modelId: 'fake', complete: async ({ user, system }) => { seen = user; expect(system).toMatch(/ONE short spoken sentence/); return 'x'; } };
    await describeAdvisory(advisory(), 'hi', { llm });
    expect(JSON.parse(seen)).toMatchObject({ language: 'hi', safeSpeedKmh: 25, visibilityM: 40, distanceAheadM: 1200 });
  });
});

describe('CachedTts', () => {
  it('synthesises each distinct text once and shares in-flight calls', async () => {
    let n = 0;
    const tts = new CachedTts({ synthesize: async ({ text }) => { n++; return new TextEncoder().encode(text); } });
    const [a, b] = await Promise.all([tts.synthesize({ text: 'Slow to 25.', lang: 'en' }), tts.synthesize({ text: 'Slow to 25.', lang: 'en' })]);
    await tts.synthesize({ text: 'Slow to 25.', lang: 'en' });
    await tts.synthesize({ text: 'Slow to 25.', lang: 'hi' });
    expect(a).toBe(b);
    expect(n).toBe(2);
    expect(speechCacheKey('a', 'en')).not.toBe(speechCacheKey('a', 'hi'));
  });
  it('evicts least-recently-used audio past the byte budget', async () => {
    let n = 0;
    const tts = new CachedTts({ synthesize: async () => { n++; return new Uint8Array(40); } }, 100);
    for (const t of ['a', 'b', 'c', 'a']) await tts.synthesize({ text: t, lang: 'en' });
    expect(n).toBe(4); // 'a' was evicted when 'c' arrived
  });
});
