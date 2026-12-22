// Demo director (?demo=1): a scripted ~150 s drive that hits every beat for the video.
// Beats fire in order; each waits for the previous beat's hold time and then for its own trigger,
// so the script stays in sync with the physics whatever the frame rate. Pure, unit-tested.

export interface DemoState {
  t: number;                 // seconds since the demo started (app clock: wall, or virtual in capture runs)
  truthVisM: number;
  estVisM: number | null;
  speedKmh: number;
  adviceKmh: number;
  reason: string;            // advisory reasonCode
  distToBankM: number;       // to the bank's front edge (negative once inside)
  truckGapM: number | null;  // to the weak-tail-light truck, when spawned
  truckDetected: boolean;
  bankCellStatus: string | null;
  bankCellReporters: number;
  myReportsInBank: number;
}

export type DemoAction =
  | 'warp-on' | 'warp-off' | 'spawn-truck' | 'truck-change-lane' | 'burn-off' | 'say-truck' | 'report-now' | 'end';

export interface Beat {
  id: string;
  holdS: number;                          // minimum time before the NEXT beat may fire
  when?: (s: DemoState) => boolean;       // trigger (default: immediately after the previous hold)
  timeoutS?: number;                      // fire anyway this long after it became eligible
  caption: string;
  aws?: string;                           // which AWS piece is doing the work, shown as a chip
  actions?: DemoAction[];
}

export const BEATS: Beat[] = [
  { id: 'intro', holdS: 6, caption: 'Pre-dawn on NH-44, Delhi → Panipat. A phone on the dashboard is the only hardware.' },
  { id: 'crowd-warning', holdS: 7, timeoutS: 8,
    when: (s) => s.reason === 'FOG_AHEAD_CONFIRMED',
    caption: 'Cars ahead reported fog near Murthal. Three different cars agree, so the cell is confirmed and the warning reaches you kilometres before the fog.',
    aws: 'Confirmed by Step Functions after 3 cars', actions: ['warp-on'] },
  { id: 'words', holdS: 7,
    caption: 'The safe speed comes from stopping-distance physics. The LLM only rewords the template, and any number it changes gets rejected.',
    aws: 'Words: Bedrock Nova 2 Lite, guarded' },
  { id: 'voice', holdS: 6, caption: 'Spoken in Hindi or English, chime first, never repeated within 20 s.', aws: 'Voice: Amazon Polly (hi-IN Kajal)' },
  { id: 'approach', holdS: 5, timeoutS: 45, when: (s) => s.distToBankM < 220,
    caption: 'The driver eases off before the wall of fog, as the co-pilot asked.', actions: ['warp-off'] },
  { id: 'inside', holdS: 9, timeoutS: 45, when: (s) => s.truthVisM < 80 && (s.estVisM ?? 2000) < 120,
    caption: 'Inside the bank. The camera measures visibility from how fast the road fades. The sim\'s true value is shown beside it, so you can check.',
    actions: ['spawn-truck'] },
  { id: 'truck', holdS: 8, timeoutS: 30, when: (s) => s.truckDetected || (s.truckGapM !== null && s.truckGapM < 30),
    caption: 'A slow truck with weak tail lights, just ahead in our lane. The detector finds the red pair, reads the distance from the gap between them, and calls it out.',
    actions: ['say-truck'] },
  { id: 'my-report', holdS: 8, timeoutS: 12, when: (s) => s.myReportsInBank > 0,
    caption: 'Your phone reports too: one more car in this fog cell, so the warning gets stronger for everyone behind.',
    aws: 'Report → API Gateway → Lambda → DynamoDB', actions: ['report-now', 'truck-change-lane'] },
  { id: 'sunrise', holdS: 10, actions: ['burn-off'],
    caption: 'Sunrise. The bank thins, and the camera estimate climbs with it, frame by frame.' },
  { id: 'clearing', holdS: 10, timeoutS: 25, when: (s) => s.bankCellStatus === 'clearing',
    caption: 'Cars leaving the bank now see more than 400 m, and once enough of them agree the cell turns to clearing.',
    aws: 'Step Functions keeps watching: clearing, then expired' },
  { id: 'outro', holdS: 14,
    caption: 'Dhundh does not see through fog. It tells you how far you can see, and what the cars ahead already saw.',
    actions: ['end'] },
];

export class DemoDirector {
  idx = -1;
  firedAt = 0;
  fired: string[] = [];
  constructor(public beats: Beat[] = BEATS) {}

  get current(): Beat | null { return this.idx >= 0 ? this.beats[this.idx] : null; }
  get done(): boolean { return this.idx >= this.beats.length - 1; }

  /** Advance; returns newly fired beats (usually 0 or 1). */
  update(s: DemoState): Beat[] {
    const out: Beat[] = [];
    for (;;) {
      const next = this.beats[this.idx + 1];
      if (!next) break;
      const eligibleAt = this.idx < 0 ? 0 : this.firedAt + this.beats[this.idx].holdS;
      if (s.t < eligibleAt) break;
      const triggered = !next.when || next.when(s) || (next.timeoutS !== undefined && s.t - eligibleAt >= next.timeoutS);
      if (!triggered) break;
      this.idx++;
      this.firedAt = s.t;
      this.fired.push(next.id);
      out.push(next);
      if (next.holdS > 0) break;
    }
    return out;
  }
}

/** Bank strength over time once burn-off starts: smooth decay to ~5% over `durS` seconds. */
export function burnOffStrength(sinceS: number, durS = 22): number {
  if (sinceS <= 0) return 1;
  const x = Math.min(1, sinceS / durS);
  return Math.max(0.03, 1 - x * x * (3 - 2 * x));
}
