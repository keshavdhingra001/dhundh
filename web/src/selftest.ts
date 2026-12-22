// ?selftest=1 — accuracy of the on-board estimator.
// A: shared/src/synth.ts frames (analytic Koschmieder renderer).  B: the three.js simulator itself
// (uniform fog of known beta, true exp(-beta d) fog shader, linear render target, fixed exposure).
import './style.css';
import { syntheticFogFrame } from '../../shared/src/synth';
import { estimateVisibility } from '../../shared/src/visibility';
import { FogBanks } from './sim/fogbanks';
import { Simulator } from './sim/scene';

const VIS = [20, 30, 40, 60, 80, 120, 160, 250, 400];
const SEEDS = [1, 2, 3];

function thumb(img: { width: number; height: number; data: Uint8ClampedArray | Uint8Array }): HTMLCanvasElement {
  const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
  c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
  return c;
}

function table(title: string, sub: string): HTMLTableSectionElement {
  const root = document.createElement('section');
  document.querySelector('.selftest .cols')!.appendChild(root);
  const h = document.createElement('h2'); h.textContent = title; root.appendChild(h);
  const p = document.createElement('div'); p.className = 'dim'; p.textContent = sub; root.appendChild(p);
  const t = document.createElement('table');
  t.innerHTML = '<thead><tr><th>true vis (m)</th><th>estimate (m)</th><th>error</th><th>confidence</th><th>rows</th><th>frame</th></tr></thead><tbody></tbody>';
  root.appendChild(t);
  return t.tBodies[0];
}

function row(tb: HTMLTableSectionElement, v: number, est: number, conf: number, rows: number, img?: HTMLCanvasElement) {
  const err = (est - v) / v;
  const tr = document.createElement('tr');
  tr.innerHTML = `<td>${v}</td><td>${est.toFixed(1)}</td><td class="${Math.abs(err) <= 0.25 ? 'ok' : 'bad'}">${(err * 100).toFixed(1)}%</td><td>${conf.toFixed(2)}</td><td>${rows}</td><td></td>`;
  if (img) tr.lastElementChild!.appendChild(img);
  tb.appendChild(tr);
  return Math.abs(err) <= 0.25;
}

export async function runSelfTest() {
  document.body.innerHTML = `<div class="selftest"><h1><span class="hi">धुंध</span> Dhundh · estimator self-test</h1>
  <div class="dim">Dark-channel ground-plane fit, β from −ln t / d. Pass band ±25 %. Everything below runs in this browser tab.</div>
  <div id="summary" style="font-size:22px;margin:14px 0"></div><div class="cols" style="display:grid;grid-template-columns:1fr 1fr;gap:40px"></div></div>`;
  let pass = 0, total = 0;

  const ta = table('A · Synthetic frames (shared/src/synth.ts)', 'Koschmieder I = J·t + A·(1−t), 4× vertical supersampling, sensor noise, 8-bit. Mean of 3 seeds.');
  for (const v of VIS) {
    let sum = 0, conf = 0, rows = 0; let img: HTMLCanvasElement | undefined;
    for (const s of SEEDS) {
      const f = syntheticFogFrame({ visibilityM: v, seed: s });
      const e = estimateVisibility(f.image, f.cam);
      sum += e.visibilityM; conf += e.confidence; rows += e.rowsUsed;
      if (s === 1) img = thumb(f.image);
    }
    total++; if (row(ta, v, sum / SEEDS.length, conf / SEEDS.length, Math.round(rows / SEEDS.length), img)) pass++;
    await new Promise((r) => setTimeout(r, 0));
  }

  const tb = table('B · The three.js simulator', 'Uniform fog of known β on the NH-44 scene, true exp(−β·d) fog shader, linear 320×180 render target. No traffic.');
  const c = document.createElement('canvas'); c.width = 640; c.height = 360; c.style.cssText = 'position:fixed;left:-9999px;width:640px;height:360px';
  document.body.appendChild(c);
  const sim = new Simulator(c, new FogBanks([]), 20000, 66000);
  sim.resize(640, 360);
  for (const v of VIS) {
    sim.banks = new FogBanks([{ id: 'u', centerM: 20000, halfWidthM: 1e6, edgeM: 1, coreVisM: v, driftMps: 0 }]);
    sim.render(0.016);
    const f = await sim.capture();
    if (!f) continue;
    const e = estimateVisibility(f, sim.cameraModel());
    total++; if (row(tb, v, e.visibilityM, e.confidence, e.rowsUsed, thumb(f))) pass++;
    await new Promise((r) => setTimeout(r, 0));
  }
  document.getElementById('summary')!.innerHTML = `<b style="color:${pass === total ? '#34d399' : '#fbbf24'}">${pass}/${total}</b> within ±25 %`;
  (window as unknown as { selftestDone: unknown }).selftestDone = { pass, total };
}
