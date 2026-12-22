// Self-drawn live fog map of the NH-44 corridor (used when no Amazon Location style is configured).
// A straightened "strip map": distance along the highway runs bottom→top, so fog ahead is literally ahead.
import type { FogCell, LatLon } from '../../../shared/src/types';

export interface MapPeer { id: string; alongM: number; visM: number; speedKmh: number }
export interface MapTown { name: string; nameHi: string; alongM: number }
export interface MapCell { cell: FogCell; alongM: number; halfLenM: number; flash: number }

export interface StripState {
  meAlongM: number;
  meSpeedKmh: number;
  routeLenM: number;
  towns: MapTown[];
  cells: MapCell[];
  peers: MapPeer[];
  truthAt?: (alongM: number) => number; // sim: draw the true fog field faintly (labelled)
  nowMs: number;
}

const STATUS_COL: Record<string, [number, number, number]> = {
  reported: [245, 166, 35],
  confirmed: [239, 68, 68],
  clearing: [56, 189, 248],
  expired: [100, 116, 139],
};

export class StripMap {
  private ctx: CanvasRenderingContext2D;
  private dpr = Math.min(2, window.devicePixelRatio || 1);
  aheadM = 6000;
  behindM = 900;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
  }

  private size() {
    const r = this.canvas.getBoundingClientRect();
    const w = Math.max(10, Math.round(r.width * this.dpr)), h = Math.max(10, Math.round(r.height * this.dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    return { w, h };
  }

  draw(s: StripState) {
    const { w, h } = this.size();
    const g = this.ctx, d = this.dpr;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, w, h);

    const overviewH = 54 * d;
    const top = 16 * d, bottom = h - overviewH - 18 * d;
    const roadX = w * 0.56;
    const roadW = Math.min(44 * d, w * 0.16);
    const y = (along: number) => bottom - ((along - (s.meAlongM - this.behindM)) / (this.aheadM + this.behindM)) * (bottom - top);

    // background grid: 1 km ticks
    g.font = `${10 * d}px "JetBrains Mono", monospace`;
    g.textAlign = 'right';
    const k0 = Math.ceil((s.meAlongM - this.behindM) / 1000), k1 = Math.floor((s.meAlongM + this.aheadM) / 1000);
    for (let k = k0; k <= k1; k++) {
      const yy = y(k * 1000);
      g.strokeStyle = 'rgba(148,163,184,0.08)'; g.lineWidth = 1 * d;
      g.beginPath(); g.moveTo(14 * d, yy); g.lineTo(w - 14 * d, yy); g.stroke();
      const rel = k - s.meAlongM / 1000;
      if (rel > 0.3) { g.fillStyle = 'rgba(148,163,184,0.45)'; g.fillText(`+${rel.toFixed(rel < 10 ? 1 : 0)} km`, w - 14 * d, yy - 3 * d); }
    }

    // true fog field (sim only): faint vertical gradient beside the road
    if (s.truthAt) {
      const x0 = roadX + roadW / 2 + 8 * d, bw = 6 * d;
      for (let py = top; py < bottom; py += 2 * d) {
        const along = s.meAlongM - this.behindM + ((bottom - py) / (bottom - top)) * (this.aheadM + this.behindM);
        const v = s.truthAt(along);
        const a = Math.max(0, Math.min(1, (900 - v) / 850));
        if (a > 0.02) { g.fillStyle = `rgba(203,213,225,${0.65 * a})`; g.fillRect(x0, py, bw, 2 * d); }
      }
      g.save(); g.translate(x0 + bw + 10 * d, top + 4 * d); g.rotate(Math.PI / 2);
      g.fillStyle = 'rgba(148,163,184,0.5)'; g.font = `${9 * d}px Inter, sans-serif`; g.textAlign = 'left';
      g.fillText('sim truth fog', 0, 0); g.restore();
    }

    // road ribbon
    const rg = g.createLinearGradient(roadX - roadW / 2, 0, roadX + roadW / 2, 0);
    rg.addColorStop(0, '#1e2530'); rg.addColorStop(0.5, '#273140'); rg.addColorStop(1, '#1e2530');
    g.fillStyle = rg;
    roundRect(g, roadX - roadW / 2, top, roadW, bottom - top, 6 * d); g.fill();
    g.strokeStyle = 'rgba(226,232,240,0.18)'; g.lineWidth = 1 * d; g.setLineDash([6 * d, 10 * d]);
    g.beginPath(); g.moveTo(roadX, top); g.lineTo(roadX, bottom); g.stroke(); g.setLineDash([]);

    // towns
    g.textAlign = 'right';
    for (const t of s.towns) {
      const yy = y(t.alongM); if (yy < top - 10 * d || yy > bottom + 10 * d) continue;
      g.fillStyle = 'rgba(226,232,240,0.9)'; g.beginPath(); g.arc(roadX - roadW / 2 - 8 * d, yy, 3 * d, 0, Math.PI * 2); g.fill();
      g.font = `600 ${13 * d}px Inter, sans-serif`; g.fillText(t.name, roadX - roadW / 2 - 16 * d, yy + 1 * d);
      g.font = `${11 * d}px "Noto Sans Devanagari", sans-serif`; g.fillStyle = 'rgba(203,213,225,0.6)';
      g.fillText(t.nameHi, roadX - roadW / 2 - 16 * d, yy + 15 * d);
    }

    // fog cells
    const pulse = 0.5 + 0.5 * Math.sin(s.nowMs / 260);
    // label positions: centred on each cell, nudged apart so neighbouring cells' cards never overlap
    const labelY = new Map<MapCell, number>();
    {
      const vis = s.cells.filter((c) => c.cell.status !== 'expired').map((c) => {
        const cy0 = Math.max(top, y(c.alongM + c.halfLenM)), cy1 = Math.min(bottom, y(c.alongM - c.halfLenM));
        return { c, ly: (cy0 + cy1) / 2 };
      }).sort((p, q) => p.ly - q.ly);
      const gap = 36 * d;
      for (let i = 1; i < vis.length; i++) if (vis[i].ly - vis[i - 1].ly < gap) vis[i].ly = vis[i - 1].ly + gap;
      for (const v of vis) labelY.set(v.c, v.ly);
    }
    for (const c of s.cells) {
      const st = c.cell.status; if (st === 'expired') continue;
      const [r, gg, b] = STATUS_COL[st];
      const y0 = y(c.alongM + c.halfLenM), y1 = y(c.alongM - c.halfLenM);
      if (y1 < top || y0 > bottom) continue;
      const cy0 = Math.max(top, y0), cy1 = Math.min(bottom, y1);
      const bw = roadW + 26 * d;
      const glow = st === 'confirmed' ? 0.35 + 0.35 * pulse : 0.28;
      g.save();
      g.shadowColor = `rgba(${r},${gg},${b},${glow + 0.2})`; g.shadowBlur = (st === 'confirmed' ? 18 + 14 * pulse : 10) * d;
      g.fillStyle = `rgba(${r},${gg},${b},${glow})`;
      roundRect(g, roadX - bw / 2, cy0, bw, cy1 - cy0, 5 * d); g.fill();
      g.restore();
      g.strokeStyle = `rgba(${r},${gg},${b},0.95)`; g.lineWidth = (1.5 + c.flash * 3) * d;
      roundRect(g, roadX - bw / 2, cy0, bw, cy1 - cy0, 5 * d); g.stroke();
      // label card
      const lx = roadX + bw / 2 + 8 * d + (s.truthAt ? 14 * d : 0), ly = labelY.get(c) ?? (cy0 + cy1) / 2;
      g.textAlign = 'left';
      g.fillStyle = `rgb(${r},${gg},${b})`; g.font = `700 ${11 * d}px Inter, sans-serif`;
      g.fillText(st.toUpperCase(), lx, ly - 6 * d);
      g.fillStyle = '#e2e8f0'; g.font = `600 ${12 * d}px Inter, sans-serif`;
      g.fillText(`${Math.round(c.cell.visibilityM)} m · ${c.cell.reporters} car${c.cell.reporters === 1 ? '' : 's'}`, lx, ly + 9 * d);
      if (c.flash > 0.02) {
        g.fillStyle = `rgba(255,255,255,${Math.min(1, c.flash * 1.5)})`; g.font = `800 ${13 * d}px Inter, sans-serif`; g.textAlign = 'center';
        g.fillText('+1', roadX, Math.max(cy0 + 14 * d, Math.min(cy1 - 4 * d, (cy0 + cy1) / 2 - 12 * d)));
        g.textAlign = 'left';
      }
    }

    // peers
    for (const p of s.peers) {
      const yy = y(p.alongM); if (yy < top || yy > bottom) continue;
      g.fillStyle = 'rgba(167,139,250,0.25)'; g.beginPath(); g.arc(roadX - roadW * 0.22, yy, 9 * d, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#a78bfa'; g.beginPath(); g.arc(roadX - roadW * 0.22, yy, 4 * d, 0, Math.PI * 2); g.fill();
    }
    // legend for peers
    g.textAlign = 'left'; g.font = `${10 * d}px Inter, sans-serif`;
    g.fillStyle = '#a78bfa'; g.beginPath(); g.arc(18 * d, top + 6 * d, 4 * d, 0, Math.PI * 2); g.fill();
    g.fillStyle = 'rgba(203,213,225,0.75)'; g.fillText(`simulated peers (${s.peers.length})`, 28 * d, top + 10 * d);

    // me
    const my = y(s.meAlongM);
    g.save(); g.translate(roadX + roadW * 0.18, my);
    g.shadowColor = 'rgba(52,211,153,0.9)'; g.shadowBlur = 16 * d;
    g.fillStyle = '#34d399';
    g.beginPath(); g.moveTo(0, -11 * d); g.lineTo(7 * d, 8 * d); g.lineTo(0, 4 * d); g.lineTo(-7 * d, 8 * d); g.closePath(); g.fill();
    g.restore();
    g.fillStyle = '#34d399'; g.font = `700 ${11 * d}px Inter, sans-serif`; g.textAlign = 'left';
    g.fillText('YOU', roadX + roadW / 2 + 8 * d, my + 4 * d);

    // overview bar: whole corridor
    const ox0 = 16 * d, ox1 = w - 16 * d, oy = h - overviewH + 18 * d;
    const ox = (a: number) => ox0 + (a / s.routeLenM) * (ox1 - ox0);
    g.fillStyle = '#1e2530'; roundRect(g, ox0, oy, ox1 - ox0, 8 * d, 4 * d); g.fill();
    for (const c of s.cells) {
      if (c.cell.status === 'expired') continue;
      const [r, gg, b] = STATUS_COL[c.cell.status];
      g.fillStyle = `rgb(${r},${gg},${b})`;
      g.fillRect(ox(c.alongM - c.halfLenM), oy - 2 * d, Math.max(2 * d, ox(c.alongM + c.halfLenM) - ox(c.alongM - c.halfLenM)), 12 * d);
    }
    g.strokeStyle = 'rgba(52,211,153,0.9)'; g.lineWidth = 1.5 * d;
    g.strokeRect(ox(s.meAlongM - this.behindM), oy - 5 * d, ox(s.meAlongM + this.aheadM) - ox(s.meAlongM - this.behindM), 18 * d);
    g.font = `${10 * d}px Inter, sans-serif`; g.fillStyle = 'rgba(203,213,225,0.7)';
    g.textAlign = 'left'; g.fillText('Delhi · Singhu', ox0, oy + 26 * d);
    g.textAlign = 'right'; g.fillText('Panipat', ox1, oy + 26 * d);
    g.textAlign = 'center'; g.fillText('NH 44 · 66 km', (ox0 + ox1) / 2, oy + 26 * d);
  }
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  g.beginPath();
  g.moveTo(x + rr, y); g.arcTo(x + w, y, x + w, y + h, rr); g.arcTo(x + w, y + h, x, y + h, rr);
  g.arcTo(x, y + h, x, y, rr); g.arcTo(x, y, x + w, y, rr); g.closePath();
}

export type { LatLon };
