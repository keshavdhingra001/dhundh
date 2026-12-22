# How accurate is Dhundh's visibility number?

**Short answer:** on synthetic frames with a known fog density, the on-device estimator lands within **±13 %** of
the true visibility in every case we test (25–400 m, 90 frames), and within **±9 %** when nothing blocks the
road. Inside the three.js simulator it is within **±7 %** from 20 m to 400 m. **It has not been tested on a real road
in real fog yet.** All the numbers below come from simulated frames, and we say so wherever they appear.

## What is measured

The estimator gives the *meteorological optical range* (MOR): the distance at which a dark object's contrast
against the fog drops to 2 %. That is what "visibility 50 m" means here.

## Method (`shared/src/visibility.ts`)

1. **Physics (Koschmieder's law).** A road point at distance *d* is seen as `I = J·t + A·(1 − t)` with
   `t = exp(−β·d)`. Here *J* is the point's colour without fog, *A* is the fog's own brightness (the airlight)
   and β is the extinction coefficient. Visibility is `V = 3.912 / β`.
2. **Geometry.** With the camera at a known height *h* and the horizon row *y_h* known, image row *y* sees the
   road at `d(y) = f·h / (y − y_h)`. Each row below the horizon therefore samples the fog at a known distance.
3. **Dark channel.** For each pixel we take min(R, G, B) with a 1×3 horizontal min-filter (after He et al.,
   2009), then the median over a road strip of constant *metric* width (±5 m). This gives one number per row.
4. **Fit.** The row profile `D(y) = A + (J − A)·⟨exp(−β·d)⟩` is fitted for β, A and J together, using a 1-D
   profile search wrapped in IRLS with Tukey weights. A uniform band of sky, when present, pins A. Rows behind a
   vehicle ahead are dropped, either because they break the J→A trend or because the tail-light detector
   (`shared/src/lights.ts`) passes the vehicle's box in as an exclusion.
5. **Confidence** comes from the profile-likelihood interval of β, the contrast-to-noise ratio, how many rows
   are informative and the inlier fraction. Low-confidence frames barely move the smoothed number (EMA with a
   ~2 s time constant, `smoothVisibility`), and the advisory ignores on-board estimates below 0.25 confidence.

Cost: 3.05 ms median, 3.63 ms p90 per 320×180 frame in Node (measured by the test below). The app runs it in a
Web Worker at about 5 Hz.

## Result A: synthetic Koschmieder frames (unit test)

Reproduce: `npx vitest run shared --reporter verbose`. The test prints this table on every run, and the test
fails if any cell is outside ±25 %. The table below was copied from a run on 20 Dec 2026.

Each frame is 320×180, f = 260 px, camera 1.3 m high, horizon at row 72, sensor noise σ = 2. There are 6 random
scenes per setting, with textured asphalt, lane markings, soil shoulders and random dark patches. Each value is
the error, estimate/true − 1.

```
vis_m  scene          seed1   seed2   seed3   seed4   seed5   seed6   worst
   25  sky            -4.4%   -0.4%    6.0%   -5.2%    0.0%   -6.4%    6.4%
   25  treeline       -6.4%   -2.4%    3.2%   -6.8%   -2.4%   -8.0%    8.0%
   25  sky+car20m     -4.8%   -0.4%    5.6%   -5.6%   -0.4%   -6.8%    6.8%
   50  sky            -3.8%   -0.6%    5.2%   -4.6%    0.4%   -5.6%    5.6%
   50  treeline       -5.4%   -2.0%    3.6%   -6.0%   -1.4%   -6.8%    6.8%
   50  sky+car20m     -4.8%   -1.4%    4.6%   -5.2%   -0.2%   -6.4%    6.4%
  100  sky            -2.3%   -2.5%    3.5%   -4.3%   -0.3%   -5.2%    5.2%
  100  treeline       -4.4%   -4.5%    1.3%   -6.5%   -2.5%   -7.2%    7.2%
  100  sky+car20m     -4.0%   -3.4%    3.3%   -5.4%   -0.7%   -6.9%    6.9%
  200  sky            -0.5%   -3.7%    2.6%   -4.3%   -1.7%   -5.0%    5.0%
  200  treeline       -0.8%   -3.7%    5.0%   -5.9%   -0.7%   -7.6%    7.6%
  200  sky+car20m     -1.8%   -3.3%    4.3%   -3.8%   -0.7%   -5.8%    5.8%
  400  sky             0.8%   -4.6%    3.0%   -4.2%   -3.4%   -6.2%    6.2%
  400  treeline        3.2%   -5.7%    6.5%   -5.0%   -1.6%   -9.0%    9.0%
  400  sky+car20m      3.2%    0.4%   13.0%   -1.0%    4.0%   -4.4%   13.0%
```

`sky` means sky is in view. `treeline` means trees fill the horizon, so there is no sky to anchor A. `sky+car20m`
means a car is 20 m ahead in the road strip and is masked out using the boxes from its detected tail lights.
The worst case, 13 %, is a car blocking most of the far road in light (400 m) fog.

The same test file also checks these cases, all passing:

| Case | Asserted |
|---|---|
| Night: airlight 40, illumination 0.15, σ = 4, 25/50/100 m × 3 seeds | within ±25 % |
| A car 24 m ahead in 400 m fog, masked with its tail-light boxes | within ±25 % |
| Clear air (2 km, 10 km) with sky | reports ≥ 800 m |
| Clear air with no sky (the "uniform grey road" trap) | never reports < 300 m with confidence ≥ 0.35 |
| Noisy, night or flat low-contrast frames | confidence drops by > 0.2 compared with a clean frame |
| Blank, tiny, or wrongly calibrated frames | confidence 0 (fails safe) |

## Result B: the three.js simulator (`?selftest=1`)

Open `http://localhost:5173/?selftest=1`. The page runs the estimator in the browser on two sources: the
analytic frames from A, and the actual NH-44 simulator scene with uniform fog of known β. The simulator renders
its fog with a true `exp(−β·d)` shader into a linear 320×180 target with no traffic. The screenshot below is in
`docs/screens/selftest.png`:

| true vis (m) | 20 | 30 | 40 | 60 | 80 | 120 | 160 | 250 | 400 |
|---|---|---|---|---|---|---|---|---|---|
| simulator estimate (m) | 18.6 | 28.5 | 38.2 | 58.2 | 77.6 | 115.7 | 156.4 | 243.0 | 400.4 |
| error | −7.0 % | −5.0 % | −4.5 % | −3.0 % | −3.0 % | −3.6 % | −2.2 % | −2.8 % | +0.1 % |

The simulator readings run slightly low, which errs on the safe side: lower visibility means a lower safe speed.

![self-test](screens/selftest.png)

## Tail-light distance (`shared/src/lights.ts`, unit tests)

- A car at 10, 20 or 30 m in clear air: distance within 15 %, measured from the lamp spacing (assumed 1.5 m).
- Two cars side by side plus a truck in the next lane: 3 pairs found, with no cross-pairing.
- In fog, lights *inside* the visibility distance are found and lights beyond it are not. The camera cannot
  see through fog, and the detector does not pretend to.
- At night: two vehicles at 18 m and 35 m, within 15 % and 20 % respectively.
- Empty fog, clear road and white headlights produce no false positives.

## What this does *not* show

- **No real-fog ground truth yet.** Real fog is not uniform, real roads are not flat, and phone cameras apply
  tone curves and auto-exposure. The phone mode linearises the frame and asks for a one-tap horizon
  calibration, but we have not compared it with a transmissometer or with airport RVR readings.
- **Night with oncoming headlight glare** is not modelled in the synthetic frames.
- **Camera height and field of view** come from the calibration defaults (1.3 m, 52° vertical FOV). Getting the
  horizon wrong biases every distance.

The next step is a drive on NH-44 on a foggy morning, recording frames alongside the IMD / IGI airport
visibility reports. That is the honest way to get a real-world error number.
