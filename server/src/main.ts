// Local server: node:http, no framework. `npm run dev` / `npm run server`.
// Mode 'local' (default, no AWS needed) or 'aws' when AWS_REGION + DHUNDH_TABLE are set.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Transition } from '../../shared/src/types.js';
import { createCore, type Core } from './core.js';
import { jsonLog, wireFromEnv } from './env.js';
import { LIMITS } from './validate.js';
import { MemoryStore } from './store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function resolveWebDir(): string {
  if (process.env.WEB_DIR) return resolve(process.env.WEB_DIR);
  const fromRoot = join(ROOT, 'dist', 'web');
  if (existsSync(fromRoot)) return fromRoot;
  return resolve(process.cwd(), 'dist', 'web');
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.glb': 'model/gltf-binary',
  '.webmanifest': 'application/manifest+json',
};

/** Fan-out of transitions to SSE clients. */
export class EventBus {
  private clients = new Set<ServerResponse>();
  get size() { return this.clients.size; }
  add(res: ServerResponse) { this.clients.add(res); res.on('close', () => this.clients.delete(res)); }
  private writeAll(chunk: string) {
    for (const c of this.clients) {
      if (c.writableEnded || c.destroyed) { this.clients.delete(c); continue; }
      try { c.write(chunk); } catch { this.clients.delete(c); }
    }
  }
  publish(ts: Transition[]) {
    for (const t of ts) this.writeAll(`event: transition\ndata: ${JSON.stringify(t)}\n\n`);
  }
  heartbeat() { this.writeAll(`: ping ${Date.now()}\n\n`); }
  close() { for (const c of this.clients) c.end(); this.clients.clear(); }
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > LIMITS.maxBodyBytes) {
        // Answer 413 now; keep draining (discarding) so the client reads the response, and the
        // `connection: close` header ends the socket afterwards.
        if (!tooLarge) fail(Object.assign(new Error('too large'), { code: 'TOO_LARGE' }));
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => ok(chunks.length ? Buffer.concat(chunks).toString('utf8') : null));
    req.on('error', fail);
  });
}

function serveStatic(webDir: string, pathname: string, method: string, res: ServerResponse): boolean {
  if (!existsSync(webDir)) return false;
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { return false; }
  let file = normalize(join(webDir, rel));
  if (file !== webDir && !file.startsWith(webDir + sep)) return false; // traversal
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(webDir, 'index.html'); // single-page app
  if (!existsSync(file)) return false;
  const stat = statSync(file);
  const immutable = file.includes(`${sep}assets${sep}`) || file.includes(`${sep}fonts${sep}`);
  res.writeHead(200, {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'content-length': String(stat.size),
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  });
  if (method === 'HEAD') { res.end(); return true; }
  createReadStream(file).pipe(res);
  return true;
}

function clientIp(req: IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  const first = Array.isArray(fwd) ? fwd[0] : fwd?.split(',')[0];
  return first?.trim() || req.socket.remoteAddress || 'unknown';
}

export function startServer(opts: { port?: number; host?: string; core?: Core; bus?: EventBus; tickMs?: number; webDir?: string } = {}) {
  const wiring = wireFromEnv();
  const bus = opts.bus ?? new EventBus();
  const core = opts.core ?? createCore({ ...wiring, onTransitions: (t) => bus.publish(t), log: jsonLog });
  const mode = wiring.config.mode;
  const webDir = opts.webDir ?? resolveWebDir();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const sourceIp = clientIp(req);

    if (url.pathname === '/api/events' && req.method === 'GET') {
      if (mode !== 'local') {
        // Deployed mode has no long-lived connections; the web polls /api/fog.
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'SSE is local-only; poll /api/fog' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write('retry: 1500\n\n');
      bus.add(res);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      let body: string | null = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        try { body = await readBody(req); } catch (e) {
          const tooLarge = (e as { code?: string }).code === 'TOO_LARGE';
          if (!res.headersSent) res.writeHead(tooLarge ? 413 : 400, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({ error: { code: tooLarge ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST', message: tooLarge ? 'body too large' : 'could not read body' } }));
          return;
        }
      }
      const out = await core.handle({ method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, body, sourceIp });
      res.writeHead(out.status, out.headers);
      res.end(typeof out.body === 'string' ? out.body : Buffer.from(out.body));
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && serveStatic(webDir, url.pathname, req.method, res)) return;
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found (run `npm run build` to serve the web app from here, or use vite on :5173)');
  });

  // Local clock: expiry/clearing need time to pass even when nobody reports.
  const timers: NodeJS.Timeout[] = [];
  if (wiring.store instanceof MemoryStore) {
    const store = wiring.store;
    timers.push(setInterval(() => bus.publish(store.tick()), opts.tickMs ?? 5000));
  }
  timers.push(setInterval(() => bus.heartbeat(), 15_000));
  for (const t of timers) t.unref();

  const port = opts.port ?? Number(process.env.PORT ?? 8787);
  server.listen(port, opts.host ?? process.env.HOST ?? '127.0.0.1', () => {
    jsonLog({ evt: 'listening', port, mode, platform: wiring.config.platform ?? null, llm: wiring.llm?.modelId ?? null, tts: !!wiring.tts, web: existsSync(webDir) });
  });
  const close = () => new Promise<void>((ok) => { for (const t of timers) clearInterval(t); bus.close(); server.close(() => ok()); });
  return { server, bus, close };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { close } = startServer();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { void close().then(() => process.exit(0)); });
}
