// Thin client for the Dhundh API. If the API is unreachable the app keeps working with an
// in-browser FogField (same deterministic state machine), clearly marked "offline".
import type { FogCell, FogReport, Transition } from '../../shared/src/types';
import { FogField } from '../../shared/src/fogfield';
import { clock, CAPTURE } from './clock';

export interface ApiConfig { mode: 'local' | 'aws' | 'offline'; platform?: string; mapStyleUrl?: string; region?: string }

export class Api {
  config: ApiConfig = { mode: 'offline' };
  online = false;
  private local = new FogField();
  cells: FogCell[] = [];
  lastFogAt = 0;
  sse = false;
  onTransition?: (t: Transition) => void;
  onCells?: (cells: FogCell[]) => void;
  private queue: FogReport[] = [];
  private flushing = false;
  posted = 0;

  async init(): Promise<ApiConfig> {
    try {
      const r = await fetchT('/api/config', {}, 2500);
      if (r.ok) { this.config = await r.json(); this.online = true; }
    } catch { this.online = false; }
    if (this.online && !CAPTURE) this.openEvents(); // capture runs poll only, so arrival order is reproducible
    return this.config;
  }

  private openEvents() {
    if (typeof EventSource === 'undefined') return;
    try {
      const es = new EventSource('/api/events');
      es.addEventListener('open', () => { this.sse = true; });
      es.addEventListener('transition', (e) => {
        try { const t = JSON.parse((e as MessageEvent).data) as Transition; this.emit(t); } catch { /* ignore */ }
      });
      es.addEventListener('error', () => { this.sse = false; if (es.readyState === EventSource.CLOSED) es.close(); });
    } catch { /* polling only */ }
  }

  /** A transition can arrive twice (POST response and SSE): pass each one on once, after a fresh poll,
   *  so whoever logs it reads the cell as it is after the change (reporter count included). */
  private seenTransitions = new Set<string>();
  private emit(t: Transition) {
    const key = `${t.cellId}|${t.from}|${t.to}|${t.at}`;
    if (this.seenTransitions.has(key)) return;
    this.seenTransitions.add(key);
    if (this.seenTransitions.size > 500) this.seenTransitions = new Set([...this.seenTransitions].slice(-200));
    void clock.track(this.pollFog().then(() => this.onTransition?.(t)));
  }

  report(r: FogReport | FogReport[]) {
    this.queue.push(...(Array.isArray(r) ? r : [r]));
    void clock.track(this.flush());
  }

  private async flush() {
    if (this.flushing || !this.queue.length) return;
    this.flushing = true;
    const batch = this.queue.splice(0, 40);
    try {
      if (this.online) {
        const res = await fetchT('/api/reports', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch) }, 4000);
        if (res.ok) {
          this.posted += batch.length;
          const j = await res.json();
          for (const t of (j.transitions ?? []) as Transition[]) this.emit(t);
        } else if (res.status >= 500) throw new Error('api ' + res.status);
      } else {
        const ts = this.local.ingestMany(batch, clock.epoch());
        this.posted += batch.length;
        this.cells = this.local.cells(); this.onCells?.(this.cells);
        ts.forEach((t) => this.emit(t));
      }
    } catch {
      // API went away mid-drive: keep the drive alive locally
      this.online = false; this.config = { ...this.config, mode: 'offline' };
      this.local.ingestMany(batch, clock.epoch());
    } finally {
      this.flushing = false;
      if (this.queue.length) void clock.track(this.flush());
    }
  }

  async pollFog(): Promise<FogCell[]> {
    if (!this.online) {
      this.local.tick(clock.epoch());
      this.cells = this.local.cells();
    } else {
      try {
        const r = await fetchT('/api/fog', {}, 3000);
        if (r.ok) { const j = await r.json(); this.cells = j.cells ?? []; }
      } catch { /* keep last */ }
    }
    this.lastFogAt = clock.epoch();
    this.onCells?.(this.cells);
    return this.cells;
  }
}

/** In capture runs every API call carries the virtual clock, so the capture server's fog field ages
 *  with the recording instead of the wall clock. */
export function apiUrl(url: string): string {
  return CAPTURE ? `${url}${url.includes('?') ? '&' : '?'}__now=${Math.round(clock.epoch())}` : url;
}

async function fetchT(url: string, init: RequestInit, ms: number): Promise<Response> {
  url = apiUrl(url);
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...init, signal: ac.signal }); } finally { clearTimeout(t); }
}
