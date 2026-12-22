# Dhundh — build spec (internal, for the build team)

Dhundh (धुंध, "fog") is a fog co-pilot for Indian highways. A phone on the dashboard
measures visibility from the camera, spots vehicles ahead by their tail lights, speaks a
safe speed, and every car feeds a shared live fog map so the cars ahead warn the cars behind.

Honesty rule: a phone camera cannot see through thick fog. Dhundh measures how far you can
see and tells you what the cars ahead already saw. Never claim otherwise in UI or docs.

Design rule (what past winners of this hackathon tour share): deterministic code makes every
safety decision; the LLM (Bedrock Nova 2 Lite) only writes words, behind a template fallback.
Everything runs locally with NO AWS keys (`npm run dev`); AWS is used when deployed.

## Layout (single npm package, TypeScript, ESM, Node 22)

```
shared/src/   pure TS, no DOM, no Node APIs. Imported by web, server and lambda.
shared/test/  vitest
server/src/   local dev server (node:http, no framework) + store interface + memory store
server/test/  vitest
lambda/       AWS Lambda handlers (wrap the same core as the local server)
infra/        AWS SAM template.yaml + Step Functions ASL (confirm loop)
web/          Vite app (index.html at web/index.html, code in web/src)
docs/         writeup, architecture diagram
```

Scripts in root package.json: `dev` (server on :8787 + vite on :5173 with /api proxied),
`test` (vitest run), `build` (vite build to dist/web), `typecheck`.

## Shared modules (owner: engine agent). Exact exports:

### shared/src/types.ts
```ts
export interface LatLon { lat: number; lon: number }
export interface GrayOrRgbaImage { width: number; height: number; data: Uint8ClampedArray | Uint8Array } // RGBA, 4 bytes/px
export interface CameraModel { horizonRow: number; focalPx: number; cameraHeightM: number } // flat-ground pinhole
export interface VisibilityEstimate {
  visibilityM: number;        // meteorological optical range, 3.912/beta, clamped 5..2000
  beta: number;               // extinction coefficient 1/m
  confidence: number;         // 0..1
  airlight: number;           // 0..255
  rowsUsed: number;
  method: 'dark-channel-ground-fit';
}
export interface LightDetection { x: number; y: number; w: number; h: number; distanceM: number | null; kind: 'tail-light-pair' | 'single-light' }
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
```

### shared/src/visibility.ts
`estimateVisibility(img: GrayOrRgbaImage, cam: CameraModel, opts?: { roi?: {x0:number,x1:number} }): VisibilityEstimate`
Method: airlight A from brightest 0.1% of dark-channel pixels near/above horizon; for each row y
below horizon, ground distance d = focalPx*cameraHeightM/(y-horizonRow); transmission
t = 1 - w*dark(I)/A (w≈0.95, dark channel = min over RGB and a small patch, median across ROI);
fit beta robustly from -ln(t)/d over rows with t in [0.05, 0.95] (weighted median or IRLS).
Must recover beta within ±25% on synthetic images rendered with I = J*t + A*(1-t).

`smoothVisibility(prev: number|null, next: VisibilityEstimate, dtS: number): number` (EMA, time-constant ~2s, confidence-weighted).

### shared/src/lights.ts
`detectTailLights(img, cam): LightDetection[]` — bright red blobs (R high, R>>G,B), pair them by
same row & plausible spacing; distance from row via the ground model (bottom of blob ≈ ground
contact is fine) or from pair pixel spacing assuming 1.5 m light separation.

### shared/src/speed.ts
`stoppingDistanceM(speedKmh, opts?)` using d = v*t_r + v²/(2*mu*g), t_r = 2.5 s, mu = 0.4 (wet/dewy road).
`safeSpeedKmh(visibilityM)` = largest speed (rounded down to 5, clamp 10..100) whose stopping distance ≤ visibility.
`advise(input: { onboard: VisibilityEstimate|null; cellsAhead: {cell: FogCell; distanceM: number}[]; lights: LightDetection[]; speedKmh: number }): Advisory`
Plus text templates en + hi (Devanagari, simple spoken Hindi), e.g.
en "Confirmed fog in 1.2 kilometres. Visibility 40 metres. Slow to 25." hi "1.2 किलोमीटर आगे घना कोहरा। दृश्यता 40 मीटर। रफ़्तार 25 करें।"

### shared/src/geo.ts
`geohashEncode(p, precision=6)`, `geohashDecode(hash): LatLon`, `haversineM(a,b)`,
`projectOnRoute(route: LatLon[], p: LatLon): { alongM: number; offsetM: number; segIndex: number }`,
`pointAlongRoute(route, alongM): { pos: LatLon; headingDeg: number }`, `routeLengthM(route)`.

### shared/src/fogfield.ts (the crowd-confirmation state machine, pure)
Constants: FRESH_MS = 10 min, CONFIRM_REPORTERS = 3, CONFIRM_MAX_VIS_M = 200 (a report counts as fog if vis ≤ 200), CLEAR_VIS_M = 400, EXPIRE_MS = 20 min.
`applyReport(cells: Map<string,FogCell>, r: FogReport, now: number): { cell: FogCell; transition: null | {from: CellStatus|null; to: CellStatus} }`
— keeps per-cell recent reports internally (export a `FogField` class instead if easier:
`new FogField()`, `.ingest(r, now)`, `.tick(now)` (expiry/clearing), `.cells(): FogCell[]`, `.cellsAhead(route, alongM, horizonM)`), serialisable to/from plain JSON so the DynamoDB store can persist it per cell.
Rules: reported → confirmed when ≥3 distinct cars with fog reports in FRESH_MS; confirmed → clearing when ≥2 fresh reports from distinct cars show vis ≥ CLEAR_VIS_M; any → expired when no reports for EXPIRE_MS. Status changes are what the Step Functions loop verifies in the cloud.

### shared/src/route.ts
`NH44_DELHI_PANIPAT: LatLon[]` — the real NH-44 corridor from Singhu border (28.8, 77.11 approx) north to Panipat (~29.39, 76.97), ~30+ points following the highway via Kundli, Rai, Murthal, Ganaur, Samalkha. Mark in a comment that points are approximate.

## Server API (owner: cloud agent). Local server and Lambda share handlers in server/src/core.ts.

- `POST /api/reports` body FogReport | FogReport[] → `{ transitions: [...] }`
- `GET  /api/fog` → `{ cells: FogCell[], now }`  (optionally `?lat&lon&radiusKm`)
- `GET  /api/events` (local only: SSE stream of cell transitions; web falls back to polling `/api/fog` every 1.5 s, which is what deployed mode uses)
- `POST /api/describe` body `{ advisory: Advisory, lang: 'en'|'hi' }` → `{ text, source: 'bedrock'|'template' }` — Bedrock Nova 2 Lite (model id via env BEDROCK_MODEL_ID, default `us.amazon.nova-2-lite-v1:0`, verify) rewrites the template into one calm spoken sentence; any number in output not present in input ⇒ reject and return template. No keys ⇒ template.
- `POST /api/speak` body `{ text, lang }` → audio/mpeg via Amazon Polly (hi-IN Kajal neural / en-IN) when deployed; local returns 204 and the web uses speechSynthesis.
- `GET /api/config` → `{ mode: 'local'|'aws', mapStyleUrl?: string, region?: string }`.

Store interface `FogStore { getCells(): Promise<FogCell[]>; ingest(r: FogReport[]): Promise<Transition[]> }` with MemoryStore and DynamoStore (table keyed by cellId, TTL attribute, conditional writes for concurrency). AWS SDK v3 imports must be lazy (dynamic import) so local mode needs no AWS packages at runtime.

SAM template: HTTP API, Lambdas (Node 22, arm64), DynamoDB on-demand with TTL + stream → Lambda that starts a Step Functions Standard execution on new 'reported' cell: Wait 60 s → Lambda check corroboration → Choice confirmed? → mark confirmed → Wait 10 min → check freshness → loop or expire. Amazon Location map resource + API key for the web map. Polly + Bedrock IAM. S3 + CloudFront (or Amplify) for the web. CloudWatch dashboard optional.

## Web app (owner: app agent)

Screens: one full-screen "drive" view.
- Left/center: the camera feed. Two sources: **Simulator** (default; three.js night/dawn highway scene on the NH-44 route with trucks, cars with tail lights, a dhaba, reflective posts, fog with TRUE exponential attenuation exp(-beta*d) via patched ShaderChunk so the estimator is physically testable; fog banks drift along the route over time) and **Phone camera** (getUserMedia rear camera + geolocation + one-tap horizon calibration).
- Every ~200 ms the frame is read (offscreen canvas, downscaled to ~320 px wide) → `estimateVisibility` + `detectTailLights` (in a Web Worker if time allows) → HUD.
- HUD: huge visibility number in metres, safe-speed ring vs current speed, tail-light boxes drawn on the feed, ground-truth vs estimate (sim only, labelled "sim truth"), advisory banner.
- Right: live fog map of the corridor (MapLibre with Amazon Location style when `/api/config` gives mapStyleUrl; else a self-drawn canvas strip map of NH44_DELHI_PANIPAT) with fog cells coloured by status (reported amber, confirmed red pulse, clearing blue), the player car, and simulated peer cars ahead (labelled "simulated peers") that report into the same API.
- Voice co-pilot: speaks advisories (en/hi toggle) via /api/speak audio or speechSynthesis; never repeats the same advisory within 20 s; announces "fog confirmed by N cars, X km ahead".
- A "demo director" mode (`?demo=1`): scripted 2.5-minute drive that hits every beat for the video: clear road → crowd warns of confirmed fog 2 km ahead → car enters bank, on-board estimate drops to ~40 m, speed advice 25 → truck with dim tail lights detected → car reports, cell gets one more reporter → exits, cell starts clearing.
- Design: dark, high-contrast, large type, readable at a glance; Hindi + English.

## Done bar
`npm install && npm test && npm run build` pass. `npm run dev` gives a working demo with no AWS keys.
