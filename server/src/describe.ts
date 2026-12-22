// Advisory → one calm spoken sentence.
//
// Safety contract: the deterministic template (advisory.text) is the source of truth. The LLM
// (Amazon Nova 2 Lite via Bedrock Converse) may only rephrase it. Its output is accepted only if
// it passes `guardSentence`; on any failure, timeout or missing credentials we return the template.
import type { Advisory } from '../../shared/src/types.js';

export type Lang = 'en' | 'hi';

/** Minimal LLM seam, so tests (and other providers) can inject a fake. */
export interface LlmClient {
  readonly modelId: string;
  complete(input: { system: string; user: string; signal: AbortSignal }): Promise<string>;
}

export interface DescribeResult {
  text: string;
  source: 'bedrock' | 'template';
  /** Why the LLM output was not used (absent when source is 'bedrock'). */
  fallbackReason?: string;
}

/**
 * Nova 2 Lite is served only through cross-region inference profiles (no in-region on-demand).
 * Geo-US profile, source: https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-2-lite.html
 */
export const DEFAULT_MODEL_ID = 'us.amazon.nova-2-lite-v1:0';
export const DESCRIBE_TIMEOUT_MS = 2500;
export const MAX_WORDS = 25;

// ---------------------------------------------------------------------------------------------
// Guard
// ---------------------------------------------------------------------------------------------

const DEVANAGARI_DIGITS = '०१२३४५६७८९';
const DEVANAGARI_RE = /[\u0900-\u097F]/;

function asciiDigits(s: string): string {
  return s.replace(/[०-९]/g, (d) => String(DEVANAGARI_DIGITS.indexOf(d)));
}

/** All numerals in a string, normalised ("1,200" → "1200", "०.५" → "0.5", "40.0" → "40"). */
export function extractNumbers(s: string): string[] {
  const out: string[] = [];
  for (const m of asciiDigits(s).matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    let n = m[0].replace(/,/g, '');
    if (n.includes('.')) n = n.replace(/0+$/, '').replace(/\.$/, '');
    n = n.replace(/^0+(?=\d)/, '');
    out.push(n);
  }
  return out;
}

// Spelled-out numbers would let a model smuggle in a quantity the regex cannot see.
const NUMBER_WORDS = new Set([
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty',
  'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand', 'half', 'dozen',
  'दो', 'तीन', 'चार', 'पाँच', 'पांच', 'छह', 'छः', 'सात', 'आठ', 'नौ', 'दस', 'बीस', 'तीस', 'चालीस', 'पचास',
  'साठ', 'सत्तर', 'अस्सी', 'नब्बे', 'सौ', 'हज़ार', 'हजार', 'आधा', 'डेढ़', 'ढाई',
]);

function words(s: string): string[] {
  return s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
}

function wordTokens(s: string): string[] {
  return s.toLowerCase().split(/[^\p{L}\p{M}]+/u).filter(Boolean);
}

/** Numbers the advisory legitimately contains: its template text plus its numeric fields. */
export function allowedNumbers(advisory: Advisory, lang: Lang): Set<string> {
  const allowed = new Set<string>(extractNumbers(advisory.text[lang]));
  for (const n of extractNumbers(advisory.text.en)) allowed.add(n);
  const add = (v: number | null) => {
    if (v === null || !Number.isFinite(v)) return;
    for (const n of extractNumbers(String(Math.round(v)))) allowed.add(n);
  };
  add(advisory.safeSpeedKmh);
  add(advisory.visibilityM);
  add(advisory.distanceAheadM);
  if (advisory.distanceAheadM !== null && advisory.distanceAheadM >= 1000) {
    for (const n of extractNumbers((advisory.distanceAheadM / 1000).toFixed(1))) allowed.add(n);
  }
  return allowed;
}

export type GuardResult = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Accept an LLM sentence only if it is one sentence, ≤ 25 words, in the right script, carries
 * no number (digits or words) absent from the input, and still states the safe speed.
 */
export function guardSentence(raw: string, advisory: Advisory, lang: Lang): GuardResult {
  const text = raw.trim().replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, '').trim();
  if (!text) return { ok: false, reason: 'empty' };
  if (text.length > 300) return { ok: false, reason: 'too-long' };
  if (/[\r\n]/.test(text)) return { ok: false, reason: 'multi-line' };
  if (/[<>{}[\]`*#_|\\]/.test(text)) return { ok: false, reason: 'markup' };

  // Sentence terminators not at the very end ⇒ more than one sentence. A '.' between digits is a decimal.
  const body = text.replace(/[.!?।]+$/u, '');
  const masked = body.replace(/(\d)\.(\d)/g, '$1$2');
  if (/[.!?।;]/u.test(masked)) return { ok: false, reason: 'multiple-sentences' };

  if (words(text).length > MAX_WORDS) return { ok: false, reason: 'too-many-words' };

  const hasDevanagari = DEVANAGARI_RE.test(text);
  if (lang === 'hi' && !hasDevanagari) return { ok: false, reason: 'wrong-script' };
  if (lang === 'en' && hasDevanagari) return { ok: false, reason: 'wrong-script' };

  const allowed = allowedNumbers(advisory, lang);
  const nums = extractNumbers(text);
  for (const n of nums) if (!allowed.has(n)) return { ok: false, reason: `new-number:${n}` };

  const templateWords = new Set([...wordTokens(advisory.text.en), ...wordTokens(advisory.text.hi)]);
  for (const w of wordTokens(text)) {
    if (NUMBER_WORDS.has(w) && !templateWords.has(w)) return { ok: false, reason: `number-word:${w}` };
  }

  // The speed advice is the safety-critical part: a rephrase that drops it is not a rephrase.
  if (advisory.level !== 'clear' && !nums.includes(String(Math.round(advisory.safeSpeedKmh)))) {
    return { ok: false, reason: 'missing-safe-speed' };
  }
  return { ok: true, text };
}

// ---------------------------------------------------------------------------------------------
// Prompt + describe
// ---------------------------------------------------------------------------------------------

export const SYSTEM_PROMPT = [
  'You are the calm voice of a fog safety co-pilot in a car on an Indian highway.',
  'Rewrite the given advisory as ONE short spoken sentence (at most 20 words) for the driver.',
  'Rules: keep every number exactly as given; never add, change or round a number; never invent hazards;',
  'always keep the speed advice; no greetings, no markdown, no quotes, no explanations.',
  'Write in the requested language only: "en" = plain Indian English, "hi" = simple spoken Hindi in Devanagari.',
  'Output only the sentence.',
].join(' ');

export function buildUserPrompt(advisory: Advisory, lang: Lang): string {
  return JSON.stringify({
    language: lang,
    level: advisory.level,
    reason: advisory.reasonCode,
    safeSpeedKmh: advisory.safeSpeedKmh,
    visibilityM: Math.round(advisory.visibilityM),
    distanceAheadM: advisory.distanceAheadM === null ? null : Math.round(advisory.distanceAheadM),
    advisory: advisory.text[lang],
  });
}

export interface DescribeOptions {
  llm: LlmClient | null;
  timeoutMs?: number;
  /** Optional small cache, keyed by language + template text. */
  cache?: Map<string, DescribeResult>;
  cacheMax?: number;
  onLog?: (entry: Record<string, unknown>) => void;
}

export async function describeAdvisory(advisory: Advisory, lang: Lang, opts: DescribeOptions): Promise<DescribeResult> {
  const template = advisory.text[lang];
  if (!opts.llm) return { text: template, source: 'template', fallbackReason: 'no-llm' };

  const key = `${lang}\u0000${advisory.level}\u0000${template}`;
  const hit = opts.cache?.get(key);
  if (hit) return hit;

  const timeoutMs = opts.timeoutMs ?? DESCRIBE_TIMEOUT_MS;
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new Error('timeout'));
    }, timeoutMs);
  });
  const started = Date.now();
  let result: DescribeResult;
  try {
    const raw = await Promise.race([
      opts.llm.complete({ system: SYSTEM_PROMPT, user: buildUserPrompt(advisory, lang), signal: ctrl.signal }),
      timeout,
    ]);
    const g = guardSentence(raw, advisory, lang);
    result = g.ok ? { text: g.text, source: 'bedrock' } : { text: template, source: 'template', fallbackReason: `guard:${g.reason}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    result = { text: template, source: 'template', fallbackReason: msg === 'timeout' ? 'timeout' : 'llm-error' };
  } finally {
    clearTimeout(timer);
  }
  opts.onLog?.({ evt: 'describe', lang, source: result.source, fallbackReason: result.fallbackReason, ms: Date.now() - started, model: opts.llm.modelId });

  // Cache accepted rewrites and guard rejections (deterministic for the same input); never cache transient errors.
  if (opts.cache && (result.source === 'bedrock' || result.fallbackReason?.startsWith('guard:'))) {
    if (opts.cache.size >= (opts.cacheMax ?? 500)) opts.cache.delete(opts.cache.keys().next().value as string);
    opts.cache.set(key, result);
  }
  return result;
}

/** Bedrock Converse client. The SDK is imported lazily so local mode never loads it. */
export function createBedrockLlm(opts: { region: string; modelId?: string }): LlmClient {
  const modelId = opts.modelId || DEFAULT_MODEL_ID;
  let clientP: Promise<{ client: any; ConverseCommand: any }> | null = null;
  const load = () =>
    (clientP ??= import('@aws-sdk/client-bedrock-runtime').then((m) => ({
      client: new m.BedrockRuntimeClient({ region: opts.region, maxAttempts: 1 }),
      ConverseCommand: m.ConverseCommand,
    })));
  return {
    modelId,
    async complete({ system, user, signal }) {
      const { client, ConverseCommand } = await load();
      const res = await client.send(
        new ConverseCommand({
          modelId,
          system: [{ text: system }],
          messages: [{ role: 'user', content: [{ text: user }] }],
          inferenceConfig: { maxTokens: 120, temperature: 0.2, topP: 0.9 },
        }),
        { abortSignal: signal },
      );
      const parts: Array<{ text?: string }> = res?.output?.message?.content ?? [];
      return parts.map((p) => p.text ?? '').join('').trim();
    },
  };
}
