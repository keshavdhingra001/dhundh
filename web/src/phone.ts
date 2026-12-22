// Phone camera mode: rear camera + GPS + one-tap horizon calibration. Same pipeline as the sim.
import type { CameraModel, LatLon } from '../../shared/src/types';

export class PhoneSource {
  private stream: MediaStream | null = null;
  private canvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private watch: number | null = null;
  fix: LatLon | null = null;
  speedKmh: number | null = null;
  horizonFrac = 0.5;
  heightM = 1.3;
  vfovDeg = 52;
  capW = 320; capH = 180;

  constructor(private video: HTMLVideoElement) {
    try {
      const saved = JSON.parse(localStorage.getItem('dhundh-calib') ?? 'null');
      if (saved) { this.horizonFrac = saved.h ?? 0.5; this.heightM = saved.m ?? 1.3; this.vfovDeg = saved.f ?? 52; }
    } catch { /* ignore */ }
  }

  async start(): Promise<boolean> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      this.video.srcObject = this.stream;
      await this.video.play();
    } catch { return false; }
    if ('geolocation' in navigator) {
      this.watch = navigator.geolocation.watchPosition((p) => {
        this.fix = { lat: p.coords.latitude, lon: p.coords.longitude };
        if (p.coords.speed != null && p.coords.speed >= 0) this.speedKmh = p.coords.speed * 3.6;
      }, () => { /* no GPS: reports are skipped */ }, { enableHighAccuracy: true, maximumAge: 1000 });
    }
    return true;
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop()); this.stream = null;
    if (this.watch != null) navigator.geolocation.clearWatch(this.watch);
  }

  cameraModel(): CameraModel {
    const focalPx = (this.capH / 2) / Math.tan((this.vfovDeg * Math.PI) / 360);
    return { horizonRow: this.horizonFrac * this.capH - 0.5, focalPx, cameraHeightM: this.heightM };
  }

  grab(): { width: number; height: number; data: Uint8ClampedArray } | null {
    const v = this.video;
    if (!v.videoWidth) return null;
    this.capW = 320; this.capH = Math.round((320 * v.videoHeight) / v.videoWidth);
    if (!this.canvas || this.canvas.width !== this.capW || this.canvas.height !== this.capH) {
      this.canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(this.capW, this.capH) : Object.assign(document.createElement('canvas'), { width: this.capW, height: this.capH });
    }
    const g = this.canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
    g.drawImage(v, 0, 0, this.capW, this.capH);
    const d = g.getImageData(0, 0, this.capW, this.capH);
    return { width: d.width, height: d.height, data: d.data };
  }

  /** Mapping from capture pixels to the on-screen (object-fit: cover) video. */
  screenMap(W: number, H: number) {
    const s = Math.max(W / this.capW, H / this.capH);
    const ox = (W - this.capW * s) / 2, oy = (H - this.capH * s) / 2;
    return { scale: s, map: (x: number, y: number): [number, number] => [ox + x * s, oy + y * s], unmapY: (sy: number) => (sy - oy) / s };
  }

  calibrate(layer: HTMLElement, line: HTMLElement, hIn: HTMLInputElement, fIn: HTMLInputElement, done: HTMLElement) {
    layer.hidden = false;
    hIn.value = String(this.heightM); fIn.value = String(this.vfovDeg);
    const r0 = layer.getBoundingClientRect();
    line.style.top = `${this.screenMap(r0.width, r0.height).map(0, this.horizonFrac * this.capH)[1]}px`;
    layer.onclick = (e) => {
      if ((e.target as HTMLElement).closest('.calib-box')) return;
      const r = layer.getBoundingClientRect();
      const y = e.clientY - r.top;
      line.style.top = `${y}px`;
      this.horizonFrac = Math.max(0.05, Math.min(0.95, this.screenMap(r.width, r.height).unmapY(y) / this.capH));
    };
    done.onclick = () => {
      this.heightM = Math.max(0.5, Math.min(3, Number(hIn.value) || 1.3));
      this.vfovDeg = Math.max(20, Math.min(100, Number(fIn.value) || 52));
      localStorage.setItem('dhundh-calib', JSON.stringify({ h: this.horizonFrac, m: this.heightM, f: this.vfovDeg }));
      layer.hidden = true;
    };
  }
}
