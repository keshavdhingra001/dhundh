# Dhundh (धुंध): a fog co-pilot for Indian highways

*WeMakeDevs × AWS Winter Hacks, 17–20 December 2026*

![Dhundh in a fog bank](screens/02-fog-bank-truck.png)

## The problem

Winter in North India means fog. In 2022, accidents in misty or foggy weather killed **14,583 people** in India,
about 40 a day (MoRTH, *Road Accidents in India 2022*, via
[Deccan Herald](https://deccanherald.com/india/fog-ahead-experts-say-refrain-from-speeding-use-blinkers-be-attentive-2834194)).
This week, on 17 December, fog delayed 103 flights and cancelled 33 at Delhi airport by 7 am, and IMD issued a
five-day dense-fog alert across Delhi, Haryana, Punjab and UP
([Business Today](https://www.businesstoday.in/india/story/dense-fog-disrupts-flights-trains-across-north-india-imd-issues-5-day-alert-across-delhi-up-573855-2026-12-17)).

Airports measure visibility with instruments. Drivers guess. Take Ramesh, a truck driver (a persona, not an
interviewed user) leaving Azadpur for Panipat on NH-44 at 4:30 AM. He holds 60 km/h, which needs about 77 m to
stop on a dewy road. Near Murthal the fog closes to 40 m with no warning, and the cars that went through it ten
minutes earlier had no way to tell him.

## The insight

A phone camera cannot see through fog, and Dhundh does not pretend to. Two things are possible, though:

1. **Measure how far you can see**, in metres, from the camera, and turn that into a speed you can actually stop
   from.
2. **Fog is a weather system that moves slowly, and the cars ahead have already driven through it.** If every
   car reports what it measured, the road can warn you a kilometre before the wall.

## How it works

**On the device: the visibility estimator** (`shared/src/visibility.ts`). Koschmieder's law says a road point at
distance *d* looks like `I = J·t + A·(1 − t)`, where `t = e^(−βd)`: its own colour fades into the fog's
brightness *A* as the distance grows. With the camera height and horizon known, each image row below the horizon
sees the road at a known distance, so each row is one sample of that fading. We take the dark channel (the
per-pixel min of R, G, B, which in fog is mostly airlight) along a road strip of fixed metric width and fit β,
A and J robustly. Visibility is then `3.912/β`. It takes about 3 ms per
320×180 frame, in a Web Worker.

**Tail lights** (`lights.ts`). The detector looks for red-excess blobs and pairs them by row, size and a
plausible implied lamp height. It estimates distance from the assumed 1.5 m lamp spacing. Lights beyond the
visibility fade into the fog and are, correctly, not found.

**Safe speed** (`speed.ts`). Stopping distance is `v·2.5 s + v²/(2·0.4·g)`, using a 2.5 s reaction time and a
wet-road friction of 0.4. The safe speed is the highest speed, in 5 km/h steps, whose stopping distance fits
inside the measured visibility: 40 m of visibility gives 35 km/h, and 100 m gives 70 km/h. A confirmed fog cell
on the route ahead triggers a warning up to 5 km early.

**The crowd** (`fogfield.ts`). Reports are bucketed into geohash-6 cells, about 1.2 km each. A cell goes
*reported → confirmed* when **3 distinct cars** report ≤ 200 m within 10 minutes. It goes *confirmed → clearing*
when 2 cars see ≥ 400 m, and *expired* after 20 minutes without reports. The same pure code runs on every API
request, inside the cloud verification tasks and in local mode.

**Verification loop.** A DynamoDB stream starts one **Step Functions** execution per cell lifecycle. The
execution waits 60 s, re-checks corroboration, marks the cell confirmed with a conditional write, then wakes
every 10 minutes to check freshness and expires the cell when the reports stop.

**Words and voice.** Every advisory has template text in English and Hindi. **Bedrock Nova 2 Lite** may reword
it into one calm spoken sentence. The output is discarded for the template if it contains a number not in the
input, drops the safe speed, uses the wrong script, runs past 25 words, or takes more than 2.5 s. **Polly**
(Kajal, neural, hi-IN / en-IN) speaks it. The same advisory is never repeated within 20 s.

## Where AWS fits

| Service | Role | Why it's essential |
|---|---|---|
| DynamoDB (on-demand, TTL, streams) | one item per fog cell, versioned | conditional writes keep the map consistent when many cars report at once; TTL cleans up old cells |
| Step Functions (Standard) | confirm → watch → expire loop | a durable clock: re-verifies and expires cells even when no request arrives |
| Lambda (Node 22, arm64) ×5 | API, stream trigger, 3 loop tasks | the same core code as local mode, so no logic lives only in the cloud |
| API Gateway HTTP API | `/api/*`, stage throttle | the global rate backstop |
| Bedrock, Nova 2 Lite | wording only | natural speech without ever letting a model pick a number |
| Polly (Kajal) | Hindi / English voice | eyes stay on the road |
| Amazon Location Maps v2 | dark map tiles, Indian political view | a referer-restricted key that allows tiles only |
| CloudFront + S3 | web app, `/api` same-origin | Indian edge locations, private bucket with OAC, no CORS in production |

The whole stack is one AWS SAM template (`infra/template.yaml`).

## Engineering quality

- **147 tests in 16 files** (vitest). They cover estimator accuracy, tail lights, speed, the state machine, the
  HTTP API, the Lambda handlers, DynamoDB conflict retries against a fake client, the Bedrock guard, voice and
  the demo script. `npm run typecheck` is clean, and `infra/check.py` validates the template, IAM and state
  machine wiring.
- **Least-privilege IAM per function**: no wildcard actions, and every resource is scoped except Polly's
  `SynthesizeSpeech`, which cannot be scoped. The check Lambdas can only call `GetItem`.
- **Idempotent executions**, named `cellId-firstSeen`, so stream redeliveries never start a second loop. Every
  task re-reads the cell and stops when it is superseded.
- **Optimistic concurrency** via a `version` attribute and `ConditionExpression`, with jittered retries.
- **Input validation and rate limits**: service-area bounds, 5–2000 m visibility, ≤ 50 reports per batch, token
  buckets per car and per IP, plus API Gateway throttling. Failed stream batches go to an SQS DLQ.
- **Local mode**: `npm install && npm run dev` runs everything with no AWS keys.

## Accuracy

On synthetic Koschmieder frames (25–400 m, with sky, with a treeline, and with a car ahead; 90 frames), the
worst error is **13 %**, and **≤ 9 %** without occlusion. On the three.js simulator's physically correct fog it is
within **7 %** from 20 m to 400 m, reading slightly low, which errs on the safe side. The tables and the method
are in [ACCURACY.md](ACCURACY.md), and you can reproduce them with `npx vitest run shared` or `?selftest=1`.

## Limitations

- **Validated in simulation only.** It has not been road-tested in real fog, and there is no comparison yet with
  instrument visibility (RVR or a transmissometer).
- **The peers in the demo are simulated cars.** They use the same API, but the crowd is ours.
- **Phone mode needs a one-tap horizon calibration**, assumes flat ground, and depends on the camera's exposure.
- **Not deployed during the hackathon.** The SAM template passes `cfn-lint` and `infra/check.py`, but `sam deploy`
  had not been run when we wrote this. The demo runs in local mode.
- **Night with oncoming headlight glare** is not modelled.
- **Not a substitute for driving judgement.** Dhundh advises. If you can't see, slow down.

## What's next

1. A real drive on NH-44 on a foggy morning, logging frames against IGI/IMD visibility readings.
2. A geohash-prefix index so fog queries scale beyond one corridor, plus a WAF rate rule.
3. Fleet pilots with highway bus and truck operators, whose phones are already mounted on dashboards.

## AI tools used

**Claude Code (Claude Opus 5.5) wrote most of the code under the team's direction.** It also drafted this
writeup and the docs. The team chose the idea and the design rules, and reviewed and ran the results.
