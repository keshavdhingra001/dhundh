// Shared types for Dhundh. Pure TS, no DOM, no Node APIs.

export interface LatLon { lat: number; lon: number }

/** RGBA, 4 bytes per pixel, row-major (same layout as ImageData). */
export interface GrayOrRgbaImage { width: number; height: number; data: Uint8ClampedArray | Uint8Array }

/** Flat-ground pinhole camera. Ground distance of image row y (y > horizonRow) is focalPx*cameraHeightM/(y-horizonRow). */
export interface CameraModel { horizonRow: number; focalPx: number; cameraHeightM: number }

export interface VisibilityEstimate {
  visibilityM: number;        // meteorological optical range, 3.912/beta, clamped 5..2000
  beta: number;               // extinction coefficient 1/m
  confidence: number;         // 0..1
  airlight: number;           // 0..255
  rowsUsed: number;
  method: 'dark-channel-ground-fit';
  /** Optional extras (engine): ~68% profile-likelihood interval of visibility, clamped 5..2000. */
  visibilityRangeM?: [number, number];
  /** Optional extras (engine): fitted fog-free ground dark-channel level (0..255). */
  groundLevel?: number;
  /** Optional extras (engine): whether a sky band above the horizon was used to anchor the airlight. */
  skyUsed?: boolean;
}

export interface LightDetection {
  x: number; y: number; w: number; h: number;
  distanceM: number | null;
  kind: 'tail-light-pair' | 'single-light';
}

export interface FogReport {
  carId: string; ts: number;   // epoch ms
  pos: LatLon; headingDeg: number; speedKmh: number;
  visibilityM: number; confidence: number;
  hazards: string[];           // short codes: 'vehicle-ahead','stopped-vehicle','no-reflectors','pedestrian','animal'
  source: 'camera' | 'simulated-peer';
}

export type CellStatus = 'reported' | 'confirmed' | 'clearing' | 'expired';

export interface FogCell {
  cellId: string;              // geohash precision 6 (~1.2km x 0.6km)
  center: LatLon;
  status: CellStatus;
  visibilityM: number;         // robust (median) of fresh reports
  reporters: number;           // distinct carIds in the freshness window
  firstSeen: number; lastSeen: number; confirmedAt: number | null;
  hazards: string[];
}

export interface Advisory {
  level: 'clear' | 'caution' | 'danger' | 'severe';
  safeSpeedKmh: number;
  distanceAheadM: number | null;  // to nearest fog cell on route ahead, null if on-board only
  visibilityM: number;
  reasonCode: string;             // e.g. 'FOG_AHEAD_CONFIRMED', 'FOG_HERE', 'VEHICLE_CLOSE'
  text: { en: string; hi: string }; // template text (always available, no LLM)
}

export interface Transition { cellId: string; from: CellStatus | null; to: CellStatus; at: number }
