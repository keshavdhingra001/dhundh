// One clock for the whole web app. Normal runs use the wall clock. Capture runs (?demo=1&capture=1)
// use a virtual clock that only moves when the recorder calls window.__dhundhStep(), so a recording
// is reproducible frame by frame whatever the machine's speed.

type Timer = { id: number; at: number; every: number | null; fn: () => void };

class Clock {
  readonly virtual: boolean;
  private t = 0;                 // virtual ms since boot
  private readonly epoch0: number;
  private timers: Timer[] = [];
  private nextId = 1;
  private inflight = new Set<Promise<unknown>>();

  constructor(virtual: boolean) {
    this.virtual = virtual;
    // fixed epoch in capture mode: 2026-12-20 05:40 IST (00:10 UTC), pre-dawn on NH-44
    this.epoch0 = virtual ? Date.UTC(2026, 11, 20, 0, 10, 0) : 0;
  }

  /** Monotonic ms, like performance.now(). */
  now(): number { return this.virtual ? this.t : performance.now(); }
  /** Epoch ms, like Date.now(). */
  epoch(): number { return this.virtual ? this.epoch0 + this.t : Date.now(); }

  setTimeout(fn: () => void, ms: number): number {
    if (!this.virtual) return window.setTimeout(fn, ms);
    const id = this.nextId++; this.timers.push({ id, at: this.t + Math.max(0, ms), every: null, fn }); return id;
  }
  setInterval(fn: () => void, ms: number): number {
    if (!this.virtual) return window.setInterval(fn, ms);
    const id = this.nextId++; this.timers.push({ id, at: this.t + ms, every: Math.max(1, ms), fn }); return id;
  }
  clear(id: number | undefined) {
    if (id === undefined) return;
    if (!this.virtual) { window.clearTimeout(id); return; }
    this.timers = this.timers.filter((t) => t.id !== id);
  }
  sleep(ms: number): Promise<void> { return new Promise((ok) => this.setTimeout(ok, ms)); }

  /** Track async work so a capture step can wait until the app is quiet. No-op in normal runs. */
  track<T>(p: Promise<T>): Promise<T> {
    if (!this.virtual) return p;
    this.inflight.add(p);
    const done = () => { this.inflight.delete(p); };
    p.then(done, done);
    return p;
  }

  /** Advance virtual time, firing due timers in order. */
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.t = next.at;
      if (next.every !== null) next.at += next.every; else this.timers.shift();
      try { next.fn(); } catch (e) { console.error(e); }
    }
    this.t = end;
  }

  /** Resolve once every tracked promise (and anything they start) has settled. */
  async idle(maxRounds = 50) {
    for (let i = 0; i < maxRounds; i++) {
      await new Promise((r) => setTimeout(r, 0));
      if (!this.inflight.size) return;
      await Promise.allSettled([...this.inflight]);
    }
  }
}

const params = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
export const CAPTURE = params.has('demo') && params.has('capture');
export const clock = new Clock(CAPTURE);

/** Seeded Math.random for capture runs, so traffic respawns are the same every recording. */
export function seedMathRandom(seed: number) {
  let s = seed >>> 0;
  Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
