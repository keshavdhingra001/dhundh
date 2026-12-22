// HUD rendering helpers: banner, visibility card + sparkline, speed ring, overlays, captions, log.
import type { Advisory, LightDetection } from '../../shared/src/types';
import type { Lang } from './voice';
import { clock } from './clock';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const LEVEL_LABEL: Record<Advisory['level'], { en: string; hi: string }> = {
  clear: { en: 'CLEAR', hi: 'साफ़' }, caution: { en: 'CAUTION', hi: 'सावधान' },
  danger: { en: 'DANGER', hi: 'ख़तरा' }, severe: { en: 'SEVERE', hi: 'बहुत ख़तरा' },
};

export class Hud {
  private spark: { t: number; est: number | null; truth: number | null }[] = [];
  private sayTimer = 0;
  private capTimer = 0;
  lang: Lang = 'en';

  banner(a: Advisory) {
    const b = $('banner');
    b.className = `lvl-${a.level}`;
    $('bLevel').textContent = this.lang === 'hi' ? LEVEL_LABEL[a.level].hi : LEVEL_LABEL[a.level].en;
    const main = this.lang === 'hi' ? a.text.hi : a.text.en;
    const sub = this.lang === 'hi' ? a.text.en : a.text.hi;
    setText($('bEn'), main); setText($('bHi'), sub);
    const long = main.length > 70;
    $('bEn').style.fontSize = long ? '22px' : ''; $('bHi').style.fontSize = long ? '18px' : '';
    $('bEn').classList.toggle('hi', this.lang === 'hi');
    $('bHi').classList.toggle('hi', this.lang !== 'hi');
    const d = a.distanceAheadM;
    setText($('bDist'), d == null || d <= 0 ? '' : d >= 1000 ? `${(d / 1000).toFixed(1)} km ▲` : `${Math.round(d / 10) * 10} m ▲`);
  }

  visibility(visM: number | null, conf: number, truthM: number | null) {
    setText($('visNum'), visM == null ? '—' : fmtVis(visM));
    $('visNum').style.opacity = conf < 0.25 ? '0.35' : '1';
    ($('confBar').firstElementChild as HTMLElement).style.width = `${Math.round(conf * 100)}%`;
    $('truthRow').style.display = truthM == null ? 'none' : '';
    if (truthM != null) setText($('truthNum'), `${fmtVis(truthM)} m`);
  }

  pushSpark(tS: number, est: number | null, truth: number | null) {
    this.spark.push({ t: tS, est, truth });
    while (this.spark.length && tS - this.spark[0].t > 60) this.spark.shift();
    const c = $('spark') as HTMLCanvasElement; const g = c.getContext('2d')!;
    const W = c.width, H = c.height;
    g.clearRect(0, 0, W, H);
    const ly = (v: number) => H - 6 - ((Math.log10(Math.max(10, Math.min(2000, v))) - 1) / (Math.log10(2000) - 1)) * (H - 12);
    g.strokeStyle = 'rgba(148,163,184,0.12)'; g.lineWidth = 1; g.font = '18px JetBrains Mono'; g.fillStyle = 'rgba(148,163,184,0.45)';
    for (const v of [25, 100, 400, 2000]) { const yy = ly(v); g.beginPath(); g.moveTo(0, yy); g.lineTo(W, yy); g.stroke(); g.fillText(String(v), 2, yy - 3); }
    const x = (t: number) => W - (tS - t) / 60 * W;
    const line = (key: 'est' | 'truth', col: string, wdt: number, dash: number[]) => {
      g.strokeStyle = col; g.lineWidth = wdt; g.setLineDash(dash); g.beginPath();
      let started = false;
      for (const p of this.spark) { const v = p[key]; if (v == null) { started = false; continue; } const X = x(p.t), Y = ly(v); if (!started) { g.moveTo(X, Y); started = true; } else g.lineTo(X, Y); }
      g.stroke(); g.setLineDash([]);
    };
    line('truth', 'rgba(226,232,240,0.55)', 3, [8, 6]);
    line('est', '#34d399', 4, []);
  }

  speed(cur: number, safe: number, fogDistM: number | null = null) {
    const C = 2 * Math.PI * 84, max = 120;
    const fs = Math.min(1, safe / max), fc = Math.min(1, cur / max);
    const over = cur > safe + 3 && (fogDistM == null || fogDistM < 700);
    const ringSafe = $('ringSafe') as unknown as SVGCircleElement;
    ringSafe.style.strokeDasharray = `${fs * C} ${C}`;
    ringSafe.style.stroke = over ? 'rgba(239,68,68,0.35)' : 'rgba(52,211,153,0.35)';
    const ringCur = $('ringCur') as unknown as SVGCircleElement;
    ringCur.style.strokeDasharray = `${fc * C} ${C}`;
    ringCur.style.stroke = over ? '#ef4444' : '#f1f5f9';
    const tick = $('ringTick') as unknown as SVGLineElement;
    tick.style.transform = `rotate(${fs * 360}deg)`;
    tick.style.stroke = over ? '#ef4444' : '#34d399';
    setText($('spCur'), String(Math.round(cur)));
    setText($('spSafe'), String(safe));
    $('speedCard').classList.toggle('over', over);
  }

  caption(text: string, aws?: string, awsLive = true) {
    const c = $('caption');
    setText($('cText'), text);
    $('cAws').textContent = aws ? (awsLive ? `AWS · ${aws}` : `AWS · ${aws}  (local stand-in)`) : '';
    c.classList.add('show');
    clearTimeout(this.capTimer);
  }
  hideCaption() { $('caption').classList.remove('show'); }

  /** The voice bubble shows exactly what was spoken and when, so it may lag the live banner above. */
  said(text: string, source: string, voice: string, atMs: number = clock.epoch()) {
    const s = $('say');
    const src = source === 'bedrock' ? 'Bedrock Nova 2 Lite' : 'template';
    s.innerHTML = `<span class="src">🔊 spoken ${hms(atMs)} · ${esc(voice)} · words: ${esc(src)}</span>${esc(text)}`;
    s.classList.toggle('hi', /[\u0900-\u097F]/.test(text));
    s.classList.add('show');
    clock.clear(this.sayTimer);
    this.sayTimer = clock.setTimeout(() => s.classList.remove('show'), 7000);
  }

  log(kind: string, html: string) {
    const ol = $('log');
    const li = document.createElement('li');
    li.className = kind;
    li.innerHTML = `<span class="t">${hms(clock.epoch())}</span><span>${html}</span>`;
    ol.prepend(li);
    while (ol.children.length > 40) ol.lastElementChild?.remove();
  }
}

/** Draw tail-light detections on the big feed. map: capture px → screen px. */
export function drawOverlay(canvas: HTMLCanvasElement, lights: (LightDetection & { ego?: boolean })[], map: (x: number, y: number) => [number, number], scale: number, horizonY: number | null, nowMs: number) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const r = canvas.getBoundingClientRect();
  const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const g = canvas.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, r.width, r.height);
  if (horizonY != null) {
    g.strokeStyle = 'rgba(52,211,153,0.35)'; g.lineWidth = 1; g.setLineDash([3, 6]);
    g.beginPath(); g.moveTo(0, horizonY); g.lineTo(46, horizonY); g.moveTo(r.width - 46, horizonY); g.lineTo(r.width, horizonY); g.stroke(); g.setLineDash([]);
    g.fillStyle = 'rgba(52,211,153,0.6)'; g.font = '600 10px Inter'; g.fillText('HORIZON', 6, horizonY - 5);
  }
  const pulse = 0.6 + 0.4 * Math.sin(nowMs / 150);
  for (const l of lights) {
    const [x0, y0] = map(l.x, l.y);
    const w = Math.max(26, l.w * scale + 18), h = Math.max(18, l.h * scale + 16);
    const close = !!l.ego && l.distanceM != null && l.distanceM < 60;
    if (!l.ego && l.kind === 'single-light') continue; // only label stray lights in our lane
    const col = close ? `rgba(239,68,68,${pulse})` : 'rgba(251,191,36,0.95)';
    const bx = x0 - w / 2, by = y0 - h / 2, c = 10;
    const corners = () => {
      g.beginPath();
      g.moveTo(bx, by + c); g.lineTo(bx, by); g.lineTo(bx + c, by);
    g.moveTo(bx + w - c, by); g.lineTo(bx + w, by); g.lineTo(bx + w, by + c);
    g.moveTo(bx + w, by + h - c); g.lineTo(bx + w, by + h); g.lineTo(bx + w - c, by + h);
    g.moveTo(bx + c, by + h); g.lineTo(bx, by + h); g.lineTo(bx, by + h - c);
    };
    corners(); g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 6; g.stroke();
    corners(); g.strokeStyle = col; g.lineWidth = 3; g.stroke();
    const label = l.distanceM != null ? `${Math.round(l.distanceM)} m` : l.kind === 'single-light' ? 'light' : 'vehicle';
    g.font = '800 15px Inter';
    const tw = g.measureText(label).width + 14;
    g.fillStyle = close ? 'rgba(239,68,68,0.92)' : 'rgba(251,191,36,0.92)';
    g.fillRect(x0 - tw / 2, by - 26, tw, 21);
    g.fillStyle = '#0b0b0b'; g.textAlign = 'center'; g.fillText(label, x0, by - 10); g.textAlign = 'left';
    if (l.kind === 'tail-light-pair') { g.font = '700 10px Inter'; g.fillStyle = col; g.fillText('TAIL LIGHTS', bx, by + h + 13); }
  }
}

export function drawEye(canvas: HTMLCanvasElement, img: { width: number; height: number; data: Uint8ClampedArray }, lights: LightDetection[], horizonRow: number) {
  if (canvas.width !== img.width || canvas.height !== img.height) { canvas.width = img.width; canvas.height = img.height; }
  const g = canvas.getContext('2d')!;
  g.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
  g.strokeStyle = 'rgba(52,211,153,0.8)'; g.setLineDash([2, 3]); g.lineWidth = 1;
  g.beginPath(); g.moveTo(0, horizonRow + 0.5); g.lineTo(img.width, horizonRow + 0.5); g.stroke(); g.setLineDash([]);
  for (const l of lights) {
    g.strokeStyle = '#fbbf24'; g.lineWidth = 1;
    g.strokeRect(l.x - 2, l.y - 2, l.w + 4, l.h + 4);
  }
}

function fmtVis(v: number) { return v >= 1000 ? (v >= 1950 ? '2000+' : String(Math.round(v / 50) * 50)) : String(Math.round(v)); }
function setText(el: HTMLElement, t: string) { if (el.textContent !== t) el.textContent = t; }
function esc(s: string) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!)); }

function hms(ms: number): string { return new Date(ms).toTimeString().slice(0, 8); }
