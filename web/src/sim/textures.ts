// Procedural canvas textures (no binary assets): asphalt, truck art, signs, glow.
import * as THREE from 'three';

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  return [c, c.getContext('2d')!];
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

export function asphaltTexture(): THREE.CanvasTexture {
  const [c, g] = canvas(256, 256);
  const r = rng(7);
  g.fillStyle = '#26282b'; g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 9000; i++) {
    const v = 20 + r() * 40;
    g.fillStyle = `rgba(${v},${v},${v + 3},${0.35 + r() * 0.4})`;
    g.fillRect(r() * 256, r() * 256, 1 + r() * 2, 1 + r() * 2);
  }
  // tyre polish bands (slightly darker, smoother)
  for (const x of [60, 100, 156, 196]) {
    const grad = g.createLinearGradient(x - 14, 0, x + 14, 0);
    grad.addColorStop(0, 'rgba(0,0,0,0)'); grad.addColorStop(0.5, 'rgba(10,10,12,0.25)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad; g.fillRect(x - 14, 0, 28, 256);
  }
  // patch repairs
  for (let i = 0; i < 4; i++) {
    g.fillStyle = `rgba(15,15,17,${0.25 + r() * 0.2})`;
    g.fillRect(r() * 220, r() * 220, 20 + r() * 40, 10 + r() * 30);
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

export function earthTexture(): THREE.CanvasTexture {
  const [c, g] = canvas(256, 256);
  const r = rng(11);
  g.fillStyle = '#1b1e18'; g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 5000; i++) {
    const v = r();
    g.fillStyle = v < 0.5 ? `rgba(40,48,30,${0.3 + r() * 0.4})` : `rgba(55,48,38,${0.2 + r() * 0.3})`;
    g.fillRect(r() * 256, r() * 256, 1 + r() * 4, 1 + r() * 3);
  }
  // furrows of a wheat field (Haryana in December)
  for (let x = 0; x < 256; x += 8) { g.fillStyle = 'rgba(30,40,24,0.35)'; g.fillRect(x, 0, 3, 256); }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function glowTexture(): THREE.CanvasTexture {
  const [c, g] = canvas(128, 128);
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.12, 'rgba(255,255,255,0.75)');
  grad.addColorStop(0.35, 'rgba(255,255,255,0.18)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function streakTexture(): THREE.CanvasTexture {
  // vertical wet-road reflection streak
  const [c, g] = canvas(32, 256);
  const grad = g.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, 'rgba(255,255,255,0.9)'); grad.addColorStop(0.3, 'rgba(255,255,255,0.35)'); grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 32, 256);
  const img = g.getImageData(0, 0, 32, 256);
  for (let y = 0; y < 256; y++) for (let x = 0; x < 32; x++) {
    const k = Math.exp(-Math.pow((x - 15.5) / 7, 2));
    img.data[(y * 32 + x) * 4 + 3] *= k;
  }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const TRUCK_PALETTES = [
  ['#e8a21a', '#c2410c', '#14532d'],
  ['#d97706', '#1d4ed8', '#b91c1c'],
  ['#facc15', '#7c2d12', '#065f46'],
  ['#f97316', '#1e3a8a', '#fde047'],
];

export function truckRearTexture(seed: number): THREE.CanvasTexture {
  const [c, g] = canvas(256, 256);
  const [base, accent, deco] = TRUCK_PALETTES[seed % TRUCK_PALETTES.length];
  g.fillStyle = base; g.fillRect(0, 0, 256, 256);
  // dust / grime
  const r = rng(seed * 31 + 5);
  for (let i = 0; i < 1400; i++) { g.fillStyle = `rgba(60,45,30,${r() * 0.18})`; g.fillRect(r() * 256, r() * 256, 2 + r() * 6, 1 + r() * 3); }
  // decorative border
  g.strokeStyle = accent; g.lineWidth = 10; g.strokeRect(8, 8, 240, 240);
  g.strokeStyle = deco; g.lineWidth = 3; g.strokeRect(20, 20, 216, 216);
  // lotus / eyes motif
  g.fillStyle = deco;
  for (let i = 0; i < 6; i++) { g.beginPath(); g.ellipse(48 + i * 32, 44, 10, 6, 0, 0, Math.PI * 2); g.fill(); }
  g.fillStyle = accent; g.font = 'bold 34px Inter, Arial, sans-serif'; g.textAlign = 'center';
  g.fillText('HORN', 128, 110);
  g.fillText('OK PLEASE', 128, 148);
  g.font = 'bold 17px Inter, Arial, sans-serif'; g.fillStyle = '#111';
  g.fillText('USE DIPPER AT NIGHT', 128, 184);
  g.font = '18px "Noto Sans Devanagari", sans-serif'; g.fillStyle = deco;
  g.fillText('बुरी नज़र वाले तेरा मुँह काला', 128, 218);
  // number plate
  g.fillStyle = '#f4f1e8'; g.fillRect(78, 230, 100, 20);
  g.fillStyle = '#111'; g.font = 'bold 14px "JetBrains Mono", monospace';
  g.fillText(`HR 55 ${String.fromCharCode(65 + (seed % 26))}${String.fromCharCode(65 + ((seed * 7) % 26))} ${1000 + ((seed * 7919) % 9000)}`, 128, 245);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function gantryTexture(lines: { en: string; hi: string; km: number }[]): THREE.CanvasTexture {
  const [c, g] = canvas(1024, 384);
  g.fillStyle = '#0b6b3a'; g.fillRect(0, 0, 1024, 384);
  g.strokeStyle = '#f1f5f0'; g.lineWidth = 8; g.strokeRect(12, 12, 1000, 360);
  // NH shield
  g.fillStyle = '#f1f5f0';
  g.beginPath(); g.moveTo(60, 50); g.lineTo(200, 50); g.lineTo(200, 130); g.quadraticCurveTo(130, 180, 60, 130); g.closePath(); g.fill();
  g.fillStyle = '#0b6b3a'; g.font = 'bold 30px Inter, Arial'; g.textAlign = 'center';
  g.fillText('NH', 130, 88); g.font = 'bold 40px Inter, Arial'; g.fillText('44', 130, 130);
  g.textAlign = 'left';
  lines.forEach((l, i) => {
    const y = 110 + i * 120;
    g.fillStyle = '#f1f5f0';
    g.font = 'bold 64px Inter, Arial'; g.fillText(l.en, 250, y);
    g.font = '50px "Noto Sans Devanagari", sans-serif'; g.fillText(l.hi, 250, y + 56);
    g.font = 'bold 64px Inter, Arial'; g.textAlign = 'right'; g.fillText(`${l.km}`, 960, y + 20);
    g.font = 'bold 30px Inter, Arial'; g.fillText('km', 960, y + 56); g.textAlign = 'left';
  });
  // arrow up
  g.fillStyle = '#f1f5f0';
  g.beginPath(); g.moveTo(130, 230); g.lineTo(180, 290); g.lineTo(148, 290); g.lineTo(148, 350); g.lineTo(112, 350); g.lineTo(112, 290); g.lineTo(80, 290); g.closePath(); g.fill();
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  return t;
}

export function dhabaSignTexture(name: string, hi: string): THREE.CanvasTexture {
  const [c, g] = canvas(512, 160);
  const grad = g.createLinearGradient(0, 0, 0, 160);
  grad.addColorStop(0, '#7f1d1d'); grad.addColorStop(1, '#450a0a');
  g.fillStyle = grad; g.fillRect(0, 0, 512, 160);
  g.strokeStyle = '#fbbf24'; g.lineWidth = 6; g.strokeRect(6, 6, 500, 148);
  g.fillStyle = '#fde68a'; g.font = 'bold 50px Inter, Arial'; g.textAlign = 'center';
  g.fillText(name, 256, 66);
  g.font = '40px "Noto Sans Devanagari", sans-serif'; g.fillStyle = '#fef3c7';
  g.fillText(hi, 256, 124);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function milestoneTexture(town: string, km: number): THREE.CanvasTexture {
  const [c, g] = canvas(128, 192);
  g.fillStyle = '#f2f0ea'; g.fillRect(0, 0, 128, 192);
  g.fillStyle = '#f2c230'; g.beginPath(); g.ellipse(64, 50, 64, 50, 0, Math.PI, 0); g.rect(0, 50, 128, 20); g.fill();
  g.fillStyle = '#111'; g.textAlign = 'center';
  g.font = 'bold 18px Inter, Arial'; g.fillText('NH 44', 64, 40);
  g.font = 'bold 22px Inter, Arial'; g.fillText(town.toUpperCase(), 64, 104);
  g.font = 'bold 44px Inter, Arial'; g.fillText(String(km), 64, 156);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
