# Dhundh on AWS

```
 phone / browser ──HTTPS──► CloudFront ──/*────────► S3 (web build, private, OAC)
                               │
                               └──/api/*──► API Gateway HTTP API ──► ApiFunction (same core as `npm run dev`)
                                                                        │  ├─ DynamoDB FogTable (one item per geohash-6 cell,
                                                                        │  │    version + ConditionExpression, TTL expiresAt)
                                                                        │  ├─ Bedrock Converse: Nova 2 Lite (words only, guarded)
                                                                        │  └─ Polly: Kajal neural hi-IN / en-IN
                                   FogTable stream (NEW_AND_OLD_IMAGES)
                                        └─► StreamFunction ──StartExecution(name = cellId-firstSeen)──►
                                            Step Functions (Standard) confirm loop:
                                            Wait 60 s → CheckCorroboration → confirmed? → MarkConfirmed
                                            → Wait 600 s → CheckFreshness → loop | MarkExpired
 browser map ── Amazon Location Maps v2 style (Standard, dark, political-view=IND) with a referer-restricted API key
```

**Who decides what.** Every safety decision is deterministic code in `shared/src/fogfield.ts`, run in
three places with the same rules: on each `POST /api/reports` (instant transitions), in the task Lambdas
(re-verified inside a conditional write) and in local mode. Step Functions is the durable *clock*: it
re-checks corroboration after 60 s and expires a cell after 20 minutes without reports even if no car
ever reports there again. The LLM only rewrites the template sentence; any sentence with a number not
in the input, more than one sentence, more than 25 words, the wrong script, or without the safe speed is
discarded for the template (`server/src/describe.ts`). No keys, a timeout (2.5 s) or an error ⇒ template.

## Deploy (us-east-1)

Prerequisites: AWS CLI v2 and SAM CLI configured for an account in `us-east-1`, Node 22. Amazon Nova
models are served via cross-region inference (`us.amazon.nova-2-lite-v1:0`); if your account still
gates model access, enable Amazon Nova 2 Lite in the Bedrock console first.

```bash
# 0. from the repo root: test and build the web app
npm ci && npm test && npm run build

# 1. build the Lambdas (esbuild, ESM, arm64) and deploy the stack
cd infra
sam build
sam deploy --guided --region us-east-1 --stack-name dhundh --capabilities CAPABILITY_IAM
#   accept the defaults; leave MapApiKeyValue empty on this first deploy

# 2. give the API the browser map key (CloudFormation cannot read an API key's value back)
KEY_NAME=$(aws cloudformation describe-stacks --stack-name dhundh --region us-east-1 \
  --query "Stacks[0].Outputs[?OutputKey=='MapApiKeyName'].OutputValue" --output text)
MAP_KEY=$(aws location describe-key --key-name "$KEY_NAME" --region us-east-1 --query Key --output text)
sam deploy --region us-east-1 --stack-name dhundh --capabilities CAPABILITY_IAM \
  --parameter-overrides MapApiKeyValue="$MAP_KEY" --no-confirm-changeset

# 3. upload the web build
out() { aws cloudformation describe-stacks --stack-name dhundh --region us-east-1 \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
aws s3 sync ../dist/web "s3://$(out WebBucketName)" --delete --exclude index.html \
  --cache-control "public,max-age=31536000,immutable"
aws s3 cp ../dist/web/index.html "s3://$(out WebBucketName)/index.html" --cache-control "no-cache"
aws cloudfront create-invalidation --distribution-id "$(out DistributionId)" --paths "/index.html"

echo "App: $(out WebUrl)   API: $(out ApiUrl)"
```

Smoke test:

```bash
API=$(out WebUrl)/api
curl -s "$API/config"
for c in car-1 car-2 car-3; do
  curl -s -X POST "$API/reports" -H 'content-type: application/json' -d "{\"carId\":\"$c\",\"ts\":$(date +%s000),
   \"pos\":{\"lat\":29.0306,\"lon\":77.0716},\"headingDeg\":350,\"speedKmh\":40,\"visibilityM\":45,
   \"confidence\":0.8,\"hazards\":[],\"source\":\"camera\"}"; echo
done          # the third answer contains {"from":"reported","to":"confirmed"}
curl -s "$API/fog"
aws stepfunctions list-executions --state-machine-arn "$(out StateMachineArn)" --region us-east-1
```

Tear down: empty the web bucket (`aws s3 rm s3://$(out WebBucketName) --recursive`), then `sam delete --stack-name dhundh`.

## Checks that need no AWS account

```bash
python3 infra/check.py      # template structure, handlers exist, IAM has no wildcard actions, ASL graph + substitutions
cfn-lint infra/template.yaml  # if installed (pip install cfn-lint): passes clean on 1.64
npx vitest run server       # core, DynamoStore conflict retry (fake client), confirm/stream/API Lambdas
```

## Security posture

- **Least privilege per function.** API: `GetItem/PutItem/Scan` on the table, `bedrock:InvokeModel` on the
  Nova inference profile and its foundation model only, `polly:SynthesizeSpeech`. Check Lambdas:
  `GetItem` only. MarkStatus: `GetItem/PutItem`. Stream: `states:StartExecution` on the one state machine +
  `sqs:SendMessage` on its DLQ (SAM also attaches the AWS-managed stream-read policy for the event source).
  State machine: `lambda:InvokeFunction` on its three functions.
- **Input** is validated field by field (service-area bounding box, 5–2000 m visibility, ≤ 50 reports per
  batch, ≤ 64 KB bodies, timestamp window), rate-limited per carId and per client IP in the Lambda, with
  API Gateway stage throttling (100 rps, burst 200) as the global backstop.
- **Web**: private bucket (OAC, TLS-only policy), CloudFront security headers; `/api/*` is same-origin
  through CloudFront, so CORS allows only `http://localhost:5173` for development.
- **Map key**: Maps-v2 tile actions only, restricted to the CloudFront origin and localhost by referer.
- **Idempotency**: conditional writes with a `version` attribute (retry with jittered backoff on conflict);
  duplicate reports are no-ops; executions are named `cellId-firstSeen`, so stream redeliveries never
  start a second loop; every task Lambda re-reads and is scoped to its cell lifecycle (`gone` ⇒ stop).

## Estimated monthly cost at hackathon scale

Assumptions: 5 demo clients polling `/api/fog` every 1.5 s for 2 h/day (~720k API calls/month), ~30 fog
cells live, ~1,000 cell lifecycles, 10k `describe` calls, 10k spoken advisories (~60 chars). List prices,
us-east-1, without free tier; please re-check on the AWS pricing pages before quoting.

| Service | Driver | ≈ USD / month |
|---|---|---|
| API Gateway HTTP API | 0.75 M requests × $1.00/M | 0.75 |
| Lambda (arm64, 512 MB, ~30 ms avg) | ~0.8 M invocations | 0.40 |
| DynamoDB on-demand | scans of ~30 small items per poll (1 s read cache per warm Lambda) + writes | 1–3 |
| Step Functions Standard | ~40 transitions per lifecycle × 1,000 × $0.025/1k | 1.00 |
| Bedrock Nova 2 Lite | 10k × (~250 in + 30 out tokens); cached per advisory text | < 1 |
| Polly neural | 0.6 M chars × $16/M (in-memory cache by text hash cuts repeats) | ≤ 9.60 |
| Amazon Location (Maps v2 tiles) | a few thousand tiles | < 1 |
| CloudFront + S3 + CloudWatch Logs (14-day retention) | small | < 1 |
| **Total** | | **≈ $5–17** (most of it Polly; free tiers make a demo month ≈ $1–3) |

## Known limits (honest)

- `GET /api/fog` scans the table. Right for one corridor (tens of cells); for national scale add a GSI on
  a geohash-4 prefix and query the prefixes covering the request radius.
- Rate limits are per warm Lambda instance (in memory); the stage throttle is the global limit. A WAF
  rate-based rule is the next step for a public launch.
- `/api/events` (SSE) is local-only; deployed clients poll `/api/fog` every 1.5 s.
- The deployed API has not been exercised against a live AWS account from this environment: the template
  passes `cfn-lint` and `infra/check.py`, and the Lambda bundles build and load, but `sam deploy` itself
  has not been run here.
