// Main-thread client for the vision worker (falls back to running inline if workers are unavailable).
import type { CameraModel } from '../../shared/src/types';
import type { VisionRequest, VisionResponse } from './worker';
import { CAPTURE } from './clock';

export class VisionClient {
  private worker: Worker | null = null;
  private seq = 0;
  private waiting = new Map<number, (r: VisionResponse | null) => void>();
  private inline: ((r: VisionRequest) => VisionResponse) | null = null;
  mode: 'worker' | 'inline' = 'worker';

  constructor() {
    try {
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent<VisionResponse>) => {
        const cb = this.waiting.get(e.data.id); this.waiting.delete(e.data.id);
        cb?.(e.data.est ? e.data : null);
      };
      this.worker.onerror = () => { this.worker = null; this.mode = 'inline'; this.waiting.forEach((cb) => cb(null)); this.waiting.clear(); };
    } catch { this.worker = null; this.mode = 'inline'; }
  }

  async run(frame: { width: number; height: number; data: Uint8ClampedArray }, cam: CameraModel, linearize = false): Promise<VisionResponse | null> {
    const req: VisionRequest = { id: ++this.seq, width: frame.width, height: frame.height, data: frame.data, cam, linearize };
    if (this.worker) {
      return new Promise((ok) => {
        this.waiting.set(req.id, ok);
        const copy = new Uint8ClampedArray(frame.data);
        this.worker!.postMessage({ ...req, data: copy }, [copy.buffer]);
        setTimeout(() => { if (this.waiting.delete(req.id)) ok(null); }, CAPTURE ? 15000 : 1500);
      });
    }
    this.inline ??= (await import('./worker')).process;
    return this.inline(req);
  }
}
