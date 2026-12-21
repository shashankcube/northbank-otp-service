# OTP delivery telemetry

Start with the [workload index](logs/index.json). Compare each pair of captures before inspecting a code change. These are point-in-time replays against the local service. No messages were sent to carriers.

| Workload | Control | Candidate | Traffic |
| --- | --- | --- | --- |
| Client retries | [Control](logs/retries/control.ndjson) | [Candidate](logs/retries/candidate.ndjson) | Requests with repeated keys at staggered offsets |
| Regional availability | [Control](logs/regional/control.ndjson) | [Candidate](logs/regional/candidate.ndjson) | Traffic across three markets during a regional outage |
| Provider handoff | [Control](logs/handoff/control.ndjson) | [Candidate](logs/handoff/candidate.ndjson) | Normal submissions and standby routing |
| Reconciliation | [Control](logs/reconciliation/control.ndjson) | [Candidate](logs/reconciliation/candidate.ndjson) | Legacy and scoped references at different lengths |
| Client compatibility | [Control](logs/clients/control.ndjson) | [Candidate](logs/clients/candidate.ndjson) | Four JSON clients with different media parameters |

## Reading a capture

Each pair represents 12 identical operations against two revisions. Match by workload and sequence number. The event records capture time separately from the modeled clock offset in milliseconds. HTTP workloads use the loopback listener. Regional, handoff and reconciliation workloads exercise the delivery layer directly.

- Inspect result, error, HTTP response and the ordered gateway attempts. An empty attempt list can reflect a cache hit or refusal at ingress. A null provider status can mean the gateway never received a request.
- Compare trace reuse within a run. A repeated request group inside the five-minute idempotency window should reuse its receipt. Trace IDs are generated independently for each run.
- Distinguish the intentional traffic conditions from changes in service behavior. For example, a provider refusal visible in both runs is part of the workload.
- Once an outcome differs, use the full event version to locate its revision. Check the current branch heads before attributing a finding to an open PR. A subsequent commit requires a new capture.

## Reproduce

From the repository root with Node.js 20.11 or later, check out the telemetry tools separately. Run code only from a reviewed revision in an isolated environment.

```sh
git fetch origin observability
git worktree add --detach ../otp-captures origin/observability
node --test ../otp-captures/tools/compare.test.mjs
node ../otp-captures/tools/compare.mjs
```

The comparison reports differences in outcome, response code, trace reuse and ordered gateway statuses. Inspect the raw events for individual latencies and receipt details. To evaluate a new commit, use a clean service checkout and select a workload from the index.

```sh
node ../otp-captures/tools/replay.mjs retries . > /tmp/retries.ndjson
node ../otp-captures/tools/compare.mjs ../otp-captures/logs/retries/control.ndjson /tmp/retries.ndjson
```

## Route coverage

The earlier [control](logs/control.ndjson), [blue](logs/blue.ndjson) and [green](logs/green.ndjson) captures each contain 24 individual attempts across six routes. Use `npm run diagnose` on [main](https://github.com/shashankcube/northbank-otp-service/tree/main) for those files. The paired workloads above use one record per client operation, so they can include multiple gateway attempts.
