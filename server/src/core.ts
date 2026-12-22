// Framework-free request handling shared by the local node:http server and the AWS Lambda.
// (method, path, query, body) → (status, headers, body). No I/O here except through injected deps.
import type { FogCell, Transition } from '../../shared/src/types.js';
import { haversineM } from '../../shared/src/geo.js';
import type { FogStore } from './store.js';
import { describeAdvisory, type DescribeResult, type LlmClient } from './describe.js';
import type { TtsClient } from './speak.js';
import { TokenBucketLimiter } from './ratelimit.js';
import {
  INDIA_BBOX, LIMITS, ValidationError, validateAdvisory, validateFogQuery, validateLang, validateReports, validateSpeak,
  type BBox,
} from './validate.js';

export interface CoreRequest {
  method: string;
  path: string;
  query?: URLSearchParams;
  /** Raw body text (already base64-decoded). */
  body?: string | null;
  /** Client IP, used to rate-limit describe/speak. */
  sourceIp?: string;
}

export interface CoreResponse {
  status: number;
  headers: Record<string, string>;
  body: string | Uint8Array;
}

export interface CoreConfig {
  mode: 'local' | 'aws';
  platform?: string;
  region?: string;
  mapStyleUrl?: string;
}

export interface CoreDeps {
  store: FogStore;
  config: CoreConfig;
  llm?: LlmClient | null;
  tts?: TtsClient | null;
  now?: () => number;
  bbox?: BBox;
  /** Called with every transition produced by POST /api/reports (the local SSE bus hooks in here). */
  onTransitions?: (t: Transition[]) => void;
  log?: (entry: Record<string, unknown>) => void;
  reportLimiter?: TokenBucketLimiter;
  ipLimiter?: TokenBucketLimiter;
}

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export function json(status: number, data: unknown, extra: Record<string, string> = {}): CoreResponse {
  return { status, headers: { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', ...extra }, body: JSON.stringify(data) };
}

function error(status: number, code: string, message: string, extra: Record<string, string> = {}): CoreResponse {
  return json(status, { error: { code, message } }, extra);
}

function parseJsonBody(body: string | null | undefined): unknown {
  if (body === undefined || body === null || body === '') throw new ValidationError('body', 'required');
  if (Buffer.byteLength(body, 'utf8') > LIMITS.maxBodyBytes) throw new PayloadTooLarge();
  try {
    return JSON.parse(body);
  } catch {
    throw new ValidationError('body', 'invalid JSON');
  }
}

class PayloadTooLarge extends Error {}

export interface Core {
  handle(req: CoreRequest): Promise<CoreResponse>;
}

type Route = (req: CoreRequest) => Promise<CoreResponse>;

export function createCore(deps: CoreDeps): Core {
  const now = deps.now ?? Date.now;
  const bbox = deps.bbox ?? INDIA_BBOX;
  const log = deps.log ?? (() => {});
  const reportLimiter = deps.reportLimiter ?? new TokenBucketLimiter({ capacity: 30, refillPerSec: 5 });
  const ipLimiter = deps.ipLimiter ?? new TokenBucketLimiter({ capacity: 20, refillPerSec: 1 });
  const describeCache = new Map<string, DescribeResult>();

  const limitIp = (req: CoreRequest): CoreResponse | null => {
    const wait = ipLimiter.take(req.sourceIp ?? 'unknown', now());
    return wait ? error(429, 'RATE_LIMITED', 'too many requests', { 'retry-after': String(wait) }) : null;
  };

  const routes: Record<string, Route> = {
    'POST /api/reports': async (req) => {
      const t = now();
      const reports = validateReports(parseJsonBody(req.body), t, bbox);
      const perCar = new Map<string, number>();
      for (const r of reports) perCar.set(r.carId, (perCar.get(r.carId) ?? 0) + 1);
      for (const [carId, n] of perCar) {
        const wait = reportLimiter.take(carId, t, n);
        if (wait) return error(429, 'RATE_LIMITED', `carId ${carId} is reporting too fast`, { 'retry-after': String(wait) });
      }
      const transitions = await deps.store.ingest(reports);
      if (transitions.length) {
        deps.onTransitions?.(transitions);
        log({ evt: 'transitions', n: transitions.length, transitions });
      }
      return json(200, { accepted: reports.length, transitions });
    },

    'GET /api/fog': async (req) => {
      const q = validateFogQuery(req.query ?? new URLSearchParams(), bbox);
      let cells: FogCell[] = await deps.store.getCells();
      if (q) {
        const c = { lat: q.lat, lon: q.lon };
        cells = cells.filter((cell) => haversineM(c, cell.center) <= q.radiusKm * 1000);
      }
      return json(200, { cells, now: now() });
    },

    'POST /api/describe': async (req) => {
      // Only the LLM path costs money; the template path is never rate-limited.
      const limited = deps.llm ? limitIp(req) : null;
      if (limited) return limited;
      const body = parseJsonBody(req.body);
      if (typeof body !== 'object' || body === null) throw new ValidationError('body', 'must be an object');
      const b = body as Record<string, unknown>;
      const advisory = validateAdvisory(b.advisory);
      const lang = validateLang(b.lang);
      const res = await describeAdvisory(advisory, lang, { llm: deps.llm ?? null, cache: describeCache, onLog: log });
      return json(200, { text: res.text, source: res.source });
    },

    'POST /api/speak': async (req) => {
      const { text, lang } = validateSpeak(parseJsonBody(req.body));
      if (!deps.tts) return { status: 204, headers: { ...BASE_HEADERS }, body: '' };
      const limited = limitIp(req);
      if (limited) return limited;
      try {
        const audio = await deps.tts.synthesize({ text, lang });
        return {
          status: 200,
          // Same text ⇒ same audio, so the browser may cache it privately.
          headers: { ...BASE_HEADERS, 'content-type': 'audio/mpeg', 'cache-control': 'private, max-age=86400' },
          body: audio,
        };
      } catch (err) {
        log({ evt: 'speak-error', message: err instanceof Error ? err.message : String(err) });
        // The client falls back to on-device speechSynthesis on any non-200.
        return error(502, 'TTS_UNAVAILABLE', 'speech synthesis failed; use on-device speech');
      }
    },

    'GET /api/config': async () => {
      const c = deps.config;
      return json(200, {
        mode: c.mode,
        ...(c.platform ? { platform: c.platform } : {}),
        ...(c.mapStyleUrl ? { mapStyleUrl: c.mapStyleUrl } : {}),
        ...(c.region ? { region: c.region } : {}),
      });
    },

    'GET /api/health': async () => json(200, { ok: true, mode: deps.config.mode, now: now() }),
  };

  const knownPaths = new Set(Object.keys(routes).map((k) => k.split(' ')[1]));

  return {
    async handle(req) {
      const path = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
      const method = req.method.toUpperCase();
      const route = routes[`${method} ${path}`];
      if (!route) {
        if (knownPaths.has(path)) {
          const allow = Object.keys(routes).filter((k) => k.endsWith(` ${path}`)).map((k) => k.split(' ')[0]).join(', ');
          return error(405, 'METHOD_NOT_ALLOWED', `${method} not allowed`, { allow });
        }
        return error(404, 'NOT_FOUND', `no route for ${method} ${path}`);
      }
      try {
        return await route({ ...req, path });
      } catch (err) {
        if (err instanceof ValidationError) return error(400, 'INVALID_INPUT', err.message);
        if (err instanceof PayloadTooLarge) return error(413, 'PAYLOAD_TOO_LARGE', `body larger than ${LIMITS.maxBodyBytes} bytes`);
        log({ evt: 'internal-error', path, message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
        return error(500, 'INTERNAL', 'internal error');
      }
    },
  };
}
