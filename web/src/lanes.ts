// Ego-lane filter: a tail-light pair only matters to the advisory if it is in our own lane.
// Lateral offset of a detection at ground distance d: X = (cx − W/2) · d / f  (pinhole, camera on the lane centre).
import type { CameraModel, LightDetection } from '../../shared/src/types';

export const EGO_HALF_WIDTH_M = 1.9;

export function lateralOffsetM(l: LightDetection, cam: CameraModel, width: number): number | null {
  if (l.distanceM == null) return null;
  return ((l.x + l.w / 2 - width / 2) * l.distanceM) / cam.focalPx;
}

/**
 * Geometric sanity check: a tail lamp ~0.6–1.3 m above the road at distance d sits at row
 * y ≈ horizon + f·(h_cam − h_lamp)/d. Lights far off that band (dhaba bulbs, signs, street lights) are not vehicles.
 */
export function plausibleTailLight(l: LightDetection, cam: CameraModel): boolean {
  if (l.distanceM == null || l.distanceM <= 0) return false;
  const cy = l.y + l.h / 2;
  const yLo = cam.horizonRow + (cam.focalPx * (cam.cameraHeightM - 1.6)) / l.distanceM; // lamp up to 1.6 m (bus, truck)
  const yHi = cam.horizonRow + (cam.focalPx * (cam.cameraHeightM - 0.4)) / l.distanceM; // down to 0.4 m
  const slack = 2 + l.h / 2;
  return cy >= yLo - slack && cy <= yHi + slack;
}

export function egoLane(ls: LightDetection[], cam: CameraModel, width: number, halfWidthM = EGO_HALF_WIDTH_M): LightDetection[] {
  return ls.filter((l) => {
    const x = lateralOffsetM(l, cam, width);
    return x !== null && Math.abs(x) < halfWidthM && plausibleTailLight(l, cam);
  });
}

/**
 * Persistence filter: a light counts only after it has been seen in `minHits` consecutive frames
 * at a consistent place and distance. Flickering false pairs (lamps of two different vehicles) drop out.
 */
export class LightTracker {
  private tracks: { cx: number; d: number; hits: number; seen: boolean }[] = [];
  constructor(private minHits = 3, private maxDx = 14, private maxRel = 0.35) {}
  update(ls: LightDetection[]): LightDetection[] {
    for (const t of this.tracks) t.seen = false;
    const out: LightDetection[] = [];
    for (const l of ls) {
      if (l.distanceM == null) continue;
      const cx = l.x + l.w / 2;
      let best: (typeof this.tracks)[number] | null = null;
      for (const t of this.tracks) {
        if (t.seen) continue;
        if (Math.abs(t.cx - cx) <= this.maxDx && Math.abs(t.d - l.distanceM) <= this.maxRel * Math.max(t.d, l.distanceM)) { best = t; break; }
      }
      if (best) { best.cx = cx; best.d = l.distanceM; best.hits++; best.seen = true; }
      else { best = { cx, d: l.distanceM, hits: 1, seen: true }; this.tracks.push(best); }
      if (best.hits >= this.minHits) out.push(l);
    }
    this.tracks = this.tracks.filter((t) => t.seen);
    return out;
  }
}

/** Tail-light call-outs are a fog feature: in good visibility the driver sees the vehicle anyway. */
export const CALLOUT_MAX_VIS_M = 160;
