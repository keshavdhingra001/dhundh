# धुंध Dhundh: a fog co-pilot for Indian highways

**A phone on the dashboard measures how far you can see, speaks a safe speed in Hindi or English, and shares
fog live, so the cars ahead warn the cars behind.**

**Live deployment (Azure Container Apps, HTTPS):** <https://dhundh.salmonbay-35fb2f75.uaenorth.azurecontainerapps.io/>
— [Scripted demo drive](https://dhundh.salmonbay-35fb2f75.uaenorth.azurecontainerapps.io/?demo=1) ·
[Hindi demo](https://dhundh.salmonbay-35fb2f75.uaenorth.azurecontainerapps.io/?demo=1&lang=hi) ·
[Estimator self-test](https://dhundh.salmonbay-35fb2f75.uaenorth.azurecontainerapps.io/?selftest=1)

![Dhundh in a fog bank on NH-44: the estimator reads 49 m against a simulator truth of 42 m, finds a truck's
weak tail lights 19 m ahead, and the crowd map shows the cell confirmed by 5 cars](docs/screens/hero-2-truck-in-fog.png)

> A camera cannot see through fog. Dhundh measures how far *you* can see, and tells you what the cars ahead
> already saw.

Built for WeMakeDevs × AWS **Winter Hacks** (17–20 Dec 2026). Submission writeup: [docs/WRITEUP.md](docs/WRITEUP.md) ·
architecture: [docs/architecture.md](docs/architecture.md) · accuracy: [docs/ACCURACY.md](docs/ACCURACY.md) ·
AWS deploy: [infra/README.md](infra/README.md).

## The problem

Every winter, dense fog settles over the Indo-Gangetic plain, and the highways out of Delhi turn into a gamble.

- **14,583 people were killed** and 30,796 injured in 34,262 road accidents in *misty or foggy weather* in India in
  2022. That is about 40 deaths a day. The figures are from MoRTH's *Road Accidents in India 2022*, as reported by
  [Deccan Herald](https://deccanherald.com/india/fog-ahead-experts-say-refrain-from-speeding-use-blinkers-be-attentive-2834194).
  For 2021 the figure was 13,372 deaths.
- **This week:** on 17 Dec 2026, dense fog left 103 flights delayed and 33 cancelled at Delhi airport by 7 am.
  IMD issued a five-day dense-fog alert for Delhi, Haryana, Punjab and UP, after visibility fell to 0 m in
  Amritsar and Pathankot and to 20 m in Faridkot
  ([Business Today](https://www.businesstoday.in/india/story/dense-fog-disrupts-flights-trains-across-north-india-imd-issues-5-day-alert-across-delhi-up-573855-2026-12-17)).

Airports have runway visual range sensors. A truck on NH-44 at 5 AM has a pair of headlights and a guess.

## Who it's for

**Ramesh** drives a 16-wheeler of vegetables from Azadpur mandi to Panipat on NH-44, leaving at 4:30 AM, the
worst fog hour. He runs at 60 km/h because his schedule says so. At that speed he needs about 77 m to stop on a
dewy road. At Murthal, the fog closes to 40 m without warning. Ramesh is a persona we wrote, not a user we
interviewed.

The same goes for the family driving to a wedding in Panipat at dawn, or the bus to Chandigarh.

## What it does

| | |
|---|---|
| 📏 **Measures visibility** from the camera, on the device: a dark-channel + flat-ground Koschmieder fit, about 3 ms per 320×180 frame | [`shared/src/visibility.ts`](shared/src/visibility.ts) |
| 🚚 **Spots vehicles ahead** by their tail lights and estimates the gap from lamp spacing | [`shared/src/lights.ts`](shared/src/lights.ts) |
| 🛑 **Speaks a safe speed**: the highest speed whose stopping distance (2.5 s reaction, μ = 0.4 wet road) fits inside what you can see | [`shared/src/speed.ts`](shared/src/speed.ts) |
| 🗺️ **Shares a live fog map**: geohash cells go *reported → confirmed* (3 distinct cars) → *clearing* → *expired* | [`shared/src/fogfield.ts`](shared/src/fogfield.ts) |
| ☁️ **Verifies in the cloud**: a Step Functions loop re-checks corroboration after 60 s and expires a cell after 20 min of silence | [`infra/confirm.asl.json`](infra/confirm.asl.json) |
| 🗣️ **Speaks Hindi and English**: rule-based template text. Bedrock Nova 2 Lite may only reword it, behind a numeric guard. Polly's Kajal voice reads it out | [`server/src/describe.ts`](server/src/describe.ts), [`server/src/speak.ts`](server/src/speak.ts) |

Every safety decision is deterministic code. The LLM never chooses a number.

## Quick start (no AWS account or keys needed)

Requires Node 22.

```bash
npm install
npm run dev          # local API on :8787 + Vite on :5173 (proxying /api)
```

- **Scripted demo drive** (about 2.5 min, every beat of the video): <http://localhost:5173/?demo=1>
  (`&lang=hi` for Hindi, `&autoplay` to start without a click)
- **Free drive** on the NH-44 simulator with drifting fog banks: <http://localhost:5173/>. Use ↑/↓ to change
  speed, `a` for autodrive, `l` to switch language, `v` for voice.
- **Estimator self-test** in your browser (synthetic frames + the 3D simulator): <http://localhost:5173/?selftest=1>
- **Phone mode**: tap **PHONE** in the top bar. It uses the rear camera and GPS, then asks for a one-tap
  horizon calibration. Browsers allow the camera only on `https://` or `localhost`, so on a real phone use the
  deployed CloudFront URL or an HTTPS tunnel.

In local mode the badge reads **AWS · local mode**. The same core (`server/src/core.ts`) runs with an
in-memory store, the template words and the browser's speech synthesis. The peer cars on the map are
**simulated** and are labelled that way. They report into the same API as you.

## Tests

```bash
npm test             # vitest: 16 files, 147 tests, ~6 s
npm run typecheck
python3 infra/check.py   # SAM template + state machine structure, no wildcard IAM actions
```

The tests cover the estimator's accuracy (the error table is printed on every run, see
[ACCURACY.md](docs/ACCURACY.md)), tail-light pairing, stopping distances, the fog-cell state machine, the
HTTP API and Lambda handlers, DynamoDB optimistic-concurrency retries against a fake client, the Bedrock guard,
the voice de-duplication and the demo script.

## Deploy to Azure Container Apps (Docker / GHCR)

The repository includes a multi-stage [`Dockerfile`](Dockerfile) and GitHub Actions pipeline
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) that runs tests, builds both the Vite frontend and compiled
Node.js server (`npm run build && npm run build:server`), smoke-tests the container, and publishes
`ghcr.io/keshavdhingra001/dhundh:latest` (and `:<sha>`) on every push to `main`.

```bash
# Run locally with Docker
docker build -t dhundh .
docker run --rm -p 8787:8787 -e DHUNDH_PLATFORM=azure -e DHUNDH_REGION=uaenorth dhundh

# Deploy to Azure Container Apps (HTTPS ingress enables Phone camera + GPS mode)
az containerapp create \
  --name dhundh \
  --resource-group <resource-group> \
  --environment <containerapps-env> \
  --image ghcr.io/keshavdhingra001/dhundh:latest \
  --ingress external --target-port 8787 --transport http \
  --min-replicas 0 --max-replicas 1 --cpu 0.5 --memory 1.0Gi \
  --env-vars NODE_ENV=production HOST=0.0.0.0 PORT=8787 DHUNDH_PLATFORM=azure DHUNDH_REGION=uaenorth
```

With `--max-replicas 1`, all connected browsers share the live in-memory `FogField` and receive real-time cell
transitions over Server-Sent Events (`/api/events`), while scaling to zero when idle.

## Deploy to AWS

One SAM stack defines CloudFront + S3, API Gateway HTTP API, 5 Lambdas (Node 22, arm64), DynamoDB with TTL and
streams, Step Functions, Bedrock, Polly and an Amazon Location map key. For the step-by-step deploy, smoke test,
security posture and cost estimate (about $5–17/month at demo scale), see **[infra/README.md](infra/README.md)**.

## Repo layout

```
shared/src/   pure TypeScript engine: visibility, lights, speed, fogfield, geo, NH-44 route (used by web, server, lambda)
server/src/   local dev server (node:http) + core handlers, validation, rate limits, Bedrock guard, Polly, stores
lambda/       AWS Lambda entry points: api.ts, stream.ts, confirm.ts (Step Functions tasks)
infra/        template.yaml (AWS SAM), confirm.asl.json (Step Functions), check.py, README.md
web/          Vite app: three.js fog simulator, phone camera, HUD, fog map, voice, demo director, self-test
docs/         WRITEUP.md, ACCURACY.md, architecture.svg/.md, screenshots
```

## Honest limitations

Dhundh has been validated in simulation only and **has not been road-tested**. The peers in the demo are
simulated. Phone mode needs a horizon calibration. Night glare from oncoming headlights is not modelled. Dhundh is
**not a substitute for driving judgement**. If you can't see, slow down. The full list is in
[WRITEUP.md](docs/WRITEUP.md#limitations).

## License

[MIT](LICENSE) © Dhundh contributors
