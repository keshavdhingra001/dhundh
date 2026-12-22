#!/usr/bin/env node
// Deterministic demo recording: docs/video/dhundh-demo.mp4 (1920x1080, H.264, 30 fps).
//
//   node scripts/record-demo.mjs [--no-build] [--max-s 150] [--keep]
//
// 1. builds the web app (vite build → dist/web) unless --no-build
// 2. starts scripts/capture-server.ts: the local API on a virtual clock, serving dist/web
// 3. opens /?demo=1&capture=1&autoplay in headless Chrome. The page's clock only moves when we call
//    window.__dhundhStep(), 1/30 s per call, so every frame is exactly one video frame whatever the
//    machine's speed (software WebGL here renders ~10 fps in real time; this run is not real time)
// 4. screenshots every frame (JPEG) and adds a title card, an end card and a soft chime track
//    (synthesised here, placed at the warnings the app chimed for), then encodes with ffmpeg.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };

const FPS = 30;
const W = 1920, H = 1080;
const TITLE_S = 4, END_S = 6;
const MAX_APP_S = Number(opt('--max-s', '156'));   // 4 + 156 + 6 = 166 s < 2:50
const TAIL_S = 2.5;                                  // keep this long after the app's own end card shows
const PORT = Number(opt('--port', '8790'));
const OUT = resolve(ROOT, opt('--out', 'docs/video/dhundh-demo.mp4'));
const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  for (const p of ['playwright', 'playwright-core', '/opt/node-tools/node_modules/playwright-core']) {
    try { return req(p); } catch { /* next */ }
  }
  throw new Error('playwright not found (npx playwright, or set NODE_PATH)');
}

function run(cmd, a, o = {}) {
  const r = spawnSync(cmd, a, { stdio: 'inherit', cwd: ROOT, ...o });
  if (r.status !== 0) throw new Error(`${cmd} ${a.join(' ')} failed (${r.status})`);
}

async function waitFor(url, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(url); if (r.ok) return; } catch { /* not yet */ }
    if (Date.now() - t0 > ms) throw new Error('server did not start: ' + url);
    await new Promise((r) => setTimeout(r, 250));
  }
}

// ------------------------------------------------------------------ cards (HTML → PNG)
const CARD_CSS = `
  html,body{margin:0;width:${W}px;height:${H}px;background:#05080d;color:#e2e8f0;font-family:Inter,system-ui,sans-serif;overflow:hidden}
  .wrap{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;
    background:radial-gradient(1200px 600px at 50% 60%,rgba(52,211,153,.10),transparent 70%),linear-gradient(180deg,#0b1220,#05080d)}
  .fog{position:absolute;inset:0;background:repeating-linear-gradient(180deg,rgba(148,163,184,.05) 0 2px,transparent 2px 9px);mask:linear-gradient(180deg,transparent,#000 60%,transparent)}
  h1{font-size:150px;margin:0;font-weight:800;letter-spacing:-3px;line-height:1}
  h1 .hi{color:#34d399;margin-right:34px}
  .sub{font-size:44px;margin-top:28px;color:#cbd5e1;font-weight:500}
  .aws{margin-top:64px;display:inline-block;padding:14px 30px;border-radius:999px;border:2px solid #f59e0b;color:#fbbf24;font-size:32px;font-weight:700;letter-spacing:2px}
  .arch{display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:14px 10px;max-width:1720px;margin-top:46px;font-size:30px;font-weight:600}
  .arch b{padding:12px 20px;border-radius:14px;background:rgba(30,41,59,.85);border:1px solid rgba(148,163,184,.25);white-space:nowrap}
  .arch b.aws{background:rgba(245,158,11,.12);border-color:rgba(245,158,11,.6);color:#fde68a;margin:0;letter-spacing:0;font-size:30px}
  .arch i{font-style:normal;color:#34d399;font-size:34px}
  .small{font-size:28px;color:#94a3b8;margin-top:54px}
  .honest{font-size:30px;color:#cbd5e1;margin-top:26px}`;

const TITLE_HTML = `<!doctype html><meta charset="utf-8"><style>${CARD_CSS}</style><div class="wrap"><div class="fog"></div>
  <h1><span class="hi">धुंध</span>Dhundh</h1>
  <div class="sub">fog co-pilot for Indian highways</div>
  <div class="aws">BUILT ON AWS</div></div>`;

const END_HTML = `<!doctype html><meta charset="utf-8"><style>${CARD_CSS}</style><div class="wrap"><div class="fog"></div>
  <h1 style="font-size:96px"><span class="hi">धुंध</span>Dhundh</h1>
  <div class="arch">
    <b>Camera</b><i>→</i><b>on-device estimator</b><i>→</i><b class="aws">API Gateway + Lambda</b><i>→</i><b class="aws">DynamoDB</b><i>→</i>
    <b class="aws">Step Functions confirm</b><i>→</i><b class="aws">Bedrock Nova 2 Lite words + Polly voice</b><i>→</i><b>every car behind</b>
  </div>
  <div class="honest">It does not see through fog. It tells you how far you can see, and what the cars ahead already saw.</div>
  <div class="small">Built on AWS · simulated drive, recorded frame by frame from the running app</div></div>`;

// ------------------------------------------------------------------ chime track (16-bit mono WAV)
function chimeWav(cues, totalS, offsetS) {
  const SR = 44100, n = Math.ceil(totalS * SR);
  const buf = new Float32Array(n);
  const note = (t0, f, amp) => {
    const s0 = Math.floor(t0 * SR), len = Math.floor(1.1 * SR);
    for (let i = 0; i < len && s0 + i < n; i++) {
      if (s0 + i < 0) continue;
      const t = i / SR;
      const env = Math.min(1, t / 0.012) * Math.exp(-t * 5.5);
      buf[s0 + i] += amp * env * (Math.sin(2 * Math.PI * f * t) + 0.25 * Math.sin(2 * Math.PI * 2 * f * t) * Math.exp(-t * 9));
    }
  };
  for (const c of cues) {
    if (c.kind !== 'chime') continue;
    const notes = c.level === 'severe' ? [880, 660, 880] : c.level === 'danger' ? [784, 587] : [659];
    notes.forEach((f, i) => note(offsetS + c.t / 1000 + i * 0.16, f, 0.16));
  }
  const pcm = Buffer.alloc(44 + n * 2);
  pcm.write('RIFF', 0); pcm.writeUInt32LE(36 + n * 2, 4); pcm.write('WAVE', 8); pcm.write('fmt ', 12);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(SR, 24);
  pcm.writeUInt32LE(SR * 2, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, buf[i])) * 32000), 44 + i * 2);
  return pcm;
}

// ------------------------------------------------------------------ main
async function main() {
  if (!flag('--no-build')) run('npx', ['vite', 'build']);
  const tmp = mkdtempSync(join(tmpdir(), 'dhundh-rec-'));
  const framesDir = join(tmp, 'frames'); mkdirSync(framesDir);
  console.log('frames →', framesDir);

  const tsx = existsSync(join(ROOT, 'node_modules/.bin/tsx')) ? join(ROOT, 'node_modules/.bin/tsx') : 'tsx';
  const srv = spawn(tsx, ['scripts/capture-server.ts', String(PORT)], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'], detached: true });
  const stopSrv = () => { try { process.kill(-srv.pid, 'SIGTERM'); } catch { /* gone */ } };
  process.on('exit', stopSrv);
  await waitFor(`http://127.0.0.1:${PORT}/api/health`);

  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({
    executablePath: CHROME, headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  });
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, timezoneId: 'Asia/Kolkata', locale: 'en-IN' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error('[page error]', e.message));
  page.on('console', (m) => { if (m.type() === 'error') console.error('[console]', m.text()); });

  // cards
  await page.setContent(TITLE_HTML); await page.waitForTimeout(400);
  await page.screenshot({ path: join(tmp, 'title.png') });
  await page.setContent(END_HTML); await page.waitForTimeout(400);
  await page.screenshot({ path: join(tmp, 'end.png') });

  // the app
  await page.goto(`http://127.0.0.1:${PORT}/?demo=1&capture=1&autoplay`);
  await page.waitForFunction(() => window.__dhundhReady === true, null, { timeout: 60000 });
  await page.evaluate(() => document.fonts.ready);

  const maxFrames = Math.round(MAX_APP_S * FPS);
  let endedAt = null; let lastBeat = null;
  const t0 = Date.now();
  let i = 0;
  for (; i < maxFrames; i++) {
    const st = await page.evaluate(() => window.__dhundhStep(1));
    if (st.beat !== lastBeat) { console.log(`  ${st.t.toFixed(1).padStart(6)} s  beat ${st.beat}`); lastBeat = st.beat; }
    await page.screenshot({ path: join(framesDir, `f${String(i).padStart(5, '0')}.jpg`), type: 'jpeg', quality: 92 });
    if (st.ended && endedAt === null) endedAt = i;
    if (endedAt !== null && i - endedAt >= TAIL_S * FPS) { i++; break; }
    if (i % 300 === 299) {
      const el = (Date.now() - t0) / 1000;
      console.log(`  frame ${i + 1}/${maxFrames} · ${(el / (i + 1) * 1000).toFixed(0)} ms/frame · ${el.toFixed(0)} s elapsed`);
    }
  }
  const nFrames = i;
  const cues = await page.evaluate(() => window.__dhundhAudio ?? []);
  writeFileSync(join(tmp, 'cues.json'), JSON.stringify(cues, null, 1));
  await browser.close();
  stopSrv();
  console.log(`captured ${nFrames} frames (${(nFrames / FPS).toFixed(1)} s) in ${((Date.now() - t0) / 1000).toFixed(0)} s; ${cues.filter((c) => c.kind === 'chime').length} chimes`);

  // audio: chimes at the app's warning beats, shifted by the title card
  const totalS = TITLE_S + nFrames / FPS + END_S;
  writeFileSync(join(tmp, 'chimes.wav'), chimeWav(cues, totalS, TITLE_S));

  // encode: title (fade in/out) + app frames + end card (fade in), then mux audio
  mkdirSync(dirname(OUT), { recursive: true });
  const fc = [
    `[0:v]scale=${W}:${H},format=yuv420p,fade=t=in:st=0:d=0.6,fade=t=out:st=${TITLE_S - 0.5}:d=0.5,setsar=1[t]`,
    `[1:v]scale=${W}:${H},format=yuv420p,fade=t=in:st=0:d=0.4,setsar=1[a]`,
    `[2:v]scale=${W}:${H},format=yuv420p,fade=t=in:st=0:d=0.6,setsar=1[e]`,
    `[t][a][e]concat=n=3:v=1:a=0[v]`,
  ].join(';');
  run('ffmpeg', ['-y', '-loglevel', 'error',
    '-loop', '1', '-framerate', String(FPS), '-t', String(TITLE_S), '-i', join(tmp, 'title.png'),
    '-framerate', String(FPS), '-i', join(framesDir, 'f%05d.jpg'),
    '-loop', '1', '-framerate', String(FPS), '-t', String(END_S), '-i', join(tmp, 'end.png'),
    '-i', join(tmp, 'chimes.wav'),
    '-filter_complex', fc, '-map', '[v]', '-map', '3:a',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-movflags', '+faststart',
    '-c:a', 'aac', '-b:a', '128k', '-shortest', OUT]);
  console.log('wrote', OUT);
  if (!flag('--keep')) rmSync(tmp, { recursive: true, force: true });
  else console.log('kept', tmp, readdirSync(tmp));
}

main().catch((e) => { console.error(e); process.exit(1); });
