// Text → speech via Amazon Polly (neural Kajal: hi-IN / en-IN). Cached by text hash in memory, so a
// repeated advisory costs nothing. Local mode has no TTS client and the web falls back to speechSynthesis.
import { createHash } from 'node:crypto';
import type { Lang } from './describe.js';

export interface TtsClient {
  synthesize(input: { text: string; lang: Lang }): Promise<Uint8Array>;
}

export const MAX_SPEAK_CHARS = 300;

export const VOICES: Record<Lang, { VoiceId: string; LanguageCode: string; Engine: 'neural' }> = {
  hi: { VoiceId: 'Kajal', LanguageCode: 'hi-IN', Engine: 'neural' },
  en: { VoiceId: 'Kajal', LanguageCode: 'en-IN', Engine: 'neural' },
};

export function speechCacheKey(text: string, lang: Lang): string {
  return createHash('sha256').update(`${lang}\u0000${text}`).digest('hex');
}

/** Byte-bounded LRU in front of any TtsClient. Concurrent requests for the same text share one call. */
export class CachedTts implements TtsClient {
  private cache = new Map<string, Uint8Array>();
  private inflight = new Map<string, Promise<Uint8Array>>();
  private bytes = 0;
  hits = 0;
  misses = 0;
  constructor(private inner: TtsClient, private maxBytes = 32 * 1024 * 1024) {}

  async synthesize(input: { text: string; lang: Lang }): Promise<Uint8Array> {
    const key = speechCacheKey(input.text, input.lang);
    const hit = this.cache.get(key);
    if (hit) {
      this.hits++;
      this.cache.delete(key);
      this.cache.set(key, hit); // refresh LRU position
      return hit;
    }
    const pending = this.inflight.get(key);
    if (pending) return pending;
    this.misses++;
    const p = this.inner
      .synthesize(input)
      .then((audio) => {
        this.store(key, audio);
        return audio;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private store(key: string, audio: Uint8Array) {
    if (audio.byteLength > this.maxBytes) return;
    this.cache.set(key, audio);
    this.bytes += audio.byteLength;
    while (this.bytes > this.maxBytes) {
      const [oldKey, old] = this.cache.entries().next().value as [string, Uint8Array];
      this.cache.delete(oldKey);
      this.bytes -= old.byteLength;
    }
  }
}

/** Amazon Polly client, SDK imported lazily. */
export function createPollyTts(opts: { region: string }): TtsClient {
  let clientP: Promise<{ client: any; Cmd: any }> | null = null;
  const load = () =>
    (clientP ??= import('@aws-sdk/client-polly').then((m) => ({
      client: new m.PollyClient({ region: opts.region }),
      Cmd: m.SynthesizeSpeechCommand,
    })));
  return {
    async synthesize({ text, lang }) {
      const { client, Cmd } = await load();
      const v = VOICES[lang];
      const res = await client.send(
        new Cmd({ Text: text, TextType: 'text', OutputFormat: 'mp3', SampleRate: '24000', ...v }),
      );
      if (!res.AudioStream) throw new Error('polly: empty audio stream');
      return await res.AudioStream.transformToByteArray();
    },
  };
}
