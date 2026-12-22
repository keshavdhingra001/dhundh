// Voice co-pilot: words from /api/describe (Bedrock Nova 2 Lite, guarded; template fallback),
// audio from /api/speak (Amazon Polly) or on-device speechSynthesis. Never repeats itself within 20 s.
import type { Advisory } from '../../shared/src/types';
import { clock, CAPTURE } from './clock';
import { apiUrl } from './api';

/** Audio cues of a capture run (virtual ms), read by scripts/record-demo.mjs to lay a chime track. */
export const audioCues: { t: number; kind: 'chime' | 'speech'; level?: Advisory['level']; text?: string; durMs?: number }[] = [];
if (CAPTURE) (window as unknown as { __dhundhAudio: typeof audioCues }).__dhundhAudio = audioCues;

export type Lang = 'en' | 'hi';

/** Key that identifies "the same advice": reason + level + rounded numbers. */
export function adviceKey(a: Pick<Advisory, 'reasonCode' | 'level' | 'safeSpeedKmh' | 'distanceAheadM'>): string {
  const d = a.distanceAheadM == null ? 'x' : a.distanceAheadM > 950 ? `${Math.round(a.distanceAheadM / 500) * 0.5}k` : `${Math.round(a.distanceAheadM / 100)}h`;
  return `${a.reasonCode}|${a.level}|${a.safeSpeedKmh}|${d}`;
}

export class Deduper {
  private last = new Map<string, number>();
  constructor(private windowMs = 20_000) {}
  /** true if this key may be spoken now (and records it). */
  allow(key: string, nowMs: number): boolean {
    const t = this.last.get(key);
    if (t !== undefined && nowMs - t < this.windowMs) return false;
    this.last.set(key, nowMs);
    for (const [k, v] of this.last) if (nowMs - v > this.windowMs * 3) this.last.delete(k);
    return true;
  }
}

/** Should this advisory be spoken at all? Clear road is announced only when it follows fog. */
export function shouldSpeak(a: Advisory, prev: Advisory | null): boolean {
  if (a.reasonCode === 'CLEAR') return !!prev && prev.level !== 'clear' && prev.reasonCode !== 'CLEAR';
  if (!prev) return true;
  if (a.reasonCode !== prev.reasonCode || a.level !== prev.level) return true;
  if (a.safeSpeedKmh !== prev.safeSpeedKmh && Math.abs(a.safeSpeedKmh - prev.safeSpeedKmh) >= 10) return true;
  return false;
}

export interface VoiceEvents {
  /** Fired when speech starts. atMs is clock.epoch() at that moment, so the HUD can say when it was spoken. */
  onSay?: (text: string, source: string, voice: string, atMs: number) => void;
}

/** Rough speaking time, used in capture runs (no audio device) and as the no-hang fallback. */
export function speechMs(text: string): number { return 1200 + text.length * 70; }

export class Voice {
  lang: Lang = 'en';
  enabled = true;
  private dedupe = new Deduper();
  private ctx: AudioContext | null = null;
  private speaking = false;
  private queue: { text: string; level: Advisory['level']; key: string }[] = [];
  polly = false; // becomes true once /api/speak has returned audio

  constructor(private ev: VoiceEvents = {}) {}

  unlock() {
    try { this.ctx ??= new AudioContext(); void this.ctx.resume(); } catch { /* no audio */ }
    try { window.speechSynthesis?.getVoices(); } catch { /* ignore */ }
  }

  /** A soft two-note chime (warnings) or a single note (info). */
  chime(level: Advisory['level']) {
    if (CAPTURE) { audioCues.push({ t: clock.now(), kind: 'chime', level }); return; }
    const ctx = this.ctx; if (!ctx) return;
    const notes = level === 'severe' ? [880, 660, 880] : level === 'danger' ? [784, 587] : [659];
    const t0 = ctx.currentTime + 0.02;
    notes.forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      const s = t0 + i * 0.16;
      g.gain.setValueAtTime(0, s); g.gain.linearRampToValueAtTime(0.16, s + 0.015); g.gain.exponentialRampToValueAtTime(0.0008, s + 0.5);
      o.connect(g).connect(ctx.destination); o.start(s); o.stop(s + 0.55);
    });
  }

  async announce(a: Advisory, force = false): Promise<void> {
    if (!this.enabled) return;
    const key = adviceKey(a) + '|' + this.lang;
    if (!force && !this.dedupe.allow(key, clock.epoch())) return;
    let text = a.text[this.lang];
    let source = 'template';
    try {
      const r = await clock.track(fetch(apiUrl('/api/describe'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advisory: a, lang: this.lang }) }));
      if (r.ok) { const j = await clock.track(r.json()); if (typeof j.text === 'string' && j.text) { text = j.text; source = j.source ?? 'template'; } }
    } catch { /* offline: template */ }
    this.queue.push({ text: `${text}`, level: a.level, key: source });
    void this.drain();
  }

  sayRaw(text: string, level: Advisory['level'] = 'caution') { this.queue.push({ text, level, key: 'template' }); void this.drain(); }

  private async drain() {
    if (this.speaking) return;
    const item = this.queue.shift(); if (!item) return;
    this.speaking = true;
    try {
      if (item.level !== 'clear') { this.chime(item.level); await clock.sleep(item.level === 'severe' ? 520 : 380); }
      await this.play(item.text, (voiceName) => this.ev.onSay?.(item.text, item.key, voiceName, clock.epoch()));
    } finally {
      this.speaking = false;
      if (this.queue.length) void this.drain();
    }
  }

  private async play(text: string, onStart: (voiceName: string) => void): Promise<void> {
    if (CAPTURE) {
      // no audio device in a capture run: show the words, hold the queue for the time speaking takes
      const durMs = speechMs(text);
      audioCues.push({ t: clock.now(), kind: 'speech', text, durMs });
      // a local capture has no Polly (the local API answers /api/speak with 204), so say so
      onStart(this.lang === 'hi' ? 'on-device hi-IN · Polly when deployed' : 'on-device en-IN · Polly when deployed');
      await clock.sleep(durMs);
      return;
    }
    // 1) Amazon Polly through the API (deployed); local returns 204
    try {
      const r = await fetch('/api/speak', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, lang: this.lang }) });
      if (r.status === 200 && (r.headers.get('content-type') ?? '').includes('audio')) {
        const blob = await r.blob();
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        this.polly = true;
        onStart(this.lang === 'hi' ? 'Amazon Polly · Kajal (hi-IN)' : 'Amazon Polly · Kajal (en-IN)');
        await new Promise<void>((ok) => { audio.onended = () => ok(); audio.onerror = () => ok(); audio.play().catch(() => ok()); });
        URL.revokeObjectURL(url);
        return;
      }
    } catch { /* fall through */ }
    // 2) on-device speech
    const ss = window.speechSynthesis;
    if (!ss) { onStart('text only'); return; }
    const want = this.lang === 'hi' ? 'hi-IN' : 'en-IN';
    const voices = ss.getVoices();
    const v = voices.find((x) => x.lang === want) ?? voices.find((x) => x.lang.startsWith(this.lang)) ?? null;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = want; if (v) u.voice = v; u.rate = this.lang === 'hi' ? 0.95 : 1.0; u.pitch = 1.0;
    onStart(v ? `on-device · ${v.name}` : `on-device · ${want}`);
    await new Promise<void>((ok) => {
      u.onend = () => ok(); u.onerror = () => ok();
      ss.speak(u);
      setTimeout(ok, speechMs(text) + text.length * 15); // never hang the queue
    });
  }
}

