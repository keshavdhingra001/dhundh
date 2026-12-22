# Dhundh architecture

![Dhundh architecture](architecture.svg)

(PNG render: [architecture.png](architecture.png).) Everything below is defined in
[`infra/template.yaml`](../infra/template.yaml) (AWS SAM) and [`infra/confirm.asl.json`](../infra/confirm.asl.json).

```mermaid
flowchart LR
  subgraph Device["Phone / browser (on-device, no network needed)"]
    CAM[Camera frame<br/>rear camera or three.js simulator] --> EST[Visibility estimator<br/>dark channel + ground fit<br/>tail-light pairs]
    EST --> ADV[Advisory rules<br/>stopping distance ≤ visibility]
    ADV --> HUD[HUD · fog map · voice EN/हिंदी]
  end

  HUD -- HTTPS --> CF[Amazon CloudFront]
  CF -- "/*" --> S3[(S3 web bucket<br/>private, OAC)]
  CF -- "/api/*" --> APIGW[API Gateway HTTP API<br/>100 rps / burst 200]
  HUD -. map tiles .-> LOC[Amazon Location Maps v2<br/>referer-restricted key]

  APIGW --> API[Lambda ApiFunction<br/>same core as local server]
  API -- "Get/Put/Scan<br/>version + condition" --> DDB[(DynamoDB FogTable<br/>geohash-6 cells, TTL)]
  API -- "rewrite words only<br/>numeric guard, 2.5 s timeout" --> BR[Bedrock Nova 2 Lite]
  API -- "hi-IN / en-IN" --> POLLY[Polly Kajal neural]

  DDB -- "stream (status = reported)" --> STR[Lambda Stream]
  STR -- "StartExecution<br/>name = cellId-firstSeen" --> SFN
  STR -. failures .-> DLQ[(SQS DLQ)]

  subgraph SFN["Step Functions Standard: confirm loop (one execution per cell lifecycle)"]
    W1[Wait 60 s] --> CC{CheckCorroboration<br/>≥ 3 cars ≤ 200 m?}
    CC -- wait --> W1
    CC -- confirm --> MC[MarkConfirmed<br/>re-verify + conditional write]
    CC -- gone --> SUP[Superseded]
    CC -- expire --> ME
    MC --> W2[Wait 10 min]
    W2 --> CFR{CheckFreshness<br/>20 min without reports?}
    CFR -- fresh --> W2
    CFR -- gone --> SUP
    CFR -- expire --> ME[MarkExpired]
    ME -- expired --> END([Expired])
    ME -- revived --> W2
  end
```

## Who decides what

| Decision | Where | LLM involved? |
|---|---|---|
| How far can I see? | `shared/src/visibility.ts`, on the device | no |
| Is there a vehicle ahead, how far? | `shared/src/lights.ts`, on the device | no |
| What speed is safe? | `shared/src/speed.ts` (`stoppingDistanceM`, `safeSpeedKmh`, `advise`) | no |
| Is a fog cell confirmed / clearing / expired? | `shared/src/fogfield.ts`, run on every report, in the Step Functions tasks and in local mode | no |
| How should the advisory be worded? | `server/src/describe.ts`: Nova 2 Lite may rephrase the template; rejected if it adds a number, drops the safe speed, uses the wrong script, or runs over 25 words | yes, words only |
