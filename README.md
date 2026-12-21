# Northbank OTP delivery

A loopback HTTP service for measuring SMS submission reliability across two gateway contracts. It accepts a sign-in code, chooses a registered sender for the destination market, and returns a receipt for the submission. Gateway responses run in process. No SMS leaves the machine.

## Run locally

Use Node.js 20.11 or newer. All modules use the standard library.

```sh
npm test
npm start
```

From another shell, submit a request. Use synthetic numbers and codes.

```sh
curl -i http://127.0.0.1:3000/v1/otp/deliveries \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: login-42' \
  -d '{"to":"+12025550123","code":"013579","carrier":"metro"}'
```

`GET /healthz` checks the listener. The delivery endpoint accepts US, GB and IN destinations with a country prefix and ten digits, a six-digit string and a carrier profile of `metro` or `rural`. The carrier profile selects a repeatable latency distribution, in modeled milliseconds. It does not delay the HTTP response.

| HTTP | Result | Meaning |
| --- | --- | --- |
| 202 | accepted | A gateway has queued the message. Handset receipt is unconfirmed. |
| 422 | rejected | The provider refused the request. Inspect the error and route. |
| 503 | unavailable | Both gateways refused admission. A full request cache also returns 503 with a distinct error. |
| 504 | unknown | The provider may have accepted the message. Reconcile before resubmitting. |

An idempotency key holds one request in flight and retains the response for five minutes. A conflicting payload returns 409. The cache holds up to 4,096 entries in a single process and resets on restart. Requests are limited to 4 KiB. Use the loopback listener for local development only.

## How delivery works

- The primary gateway takes a nested message and a client reference. Standby uses a flat SMS payload and a separate sender registration.
- A confirmed refusal before enqueueing permits one attempt on standby. A timeout is ambiguous, so the service stops to avoid duplicate codes.
- Each attempt emits a structured event with its trace, route, sender, gateway status and duration. Attempts on the same request share a trace. The service omits the phone number, code, message body, client reference and idempotency key.

## Compare revisions

The [observability branch](https://github.com/shashankcube/northbank-otp-service/tree/observability/logs) holds three newline-delimited JSON captures from local traffic replays. Each revision receives the same 24 submissions across six combinations of market and carrier. These are point-in-time samples. The event time is the capture time and `version` is the exact source commit.

```sh
git fetch origin main observability
npm run diagnose
```

Start with the control and compare the two candidate captures. The report prints result counts, error counts, and routes whose acceptance rate changed in percentage points. Four submissions per route make these checks useful for reproducing behavior, not for estimating production rates. The comparison rejects incomplete samples, duplicate traces and mixed revisions.

Use the affected route and error to narrow the investigation before matching a candidate's full revision to an open change. Recheck the head before acting. An older capture cannot establish what a subsequent commit does.

To reproduce a capture in a clean checkout of each revision, run the first command separately with a different output filename for each. Pass the control file first to the comparison command.

```sh
node scripts/capture.mjs > /tmp/control.ndjson
node scripts/diagnose.mjs /tmp/control.ndjson /tmp/candidate.ndjson
```

Tests cover admission, ambiguous outcomes, sender registration, request deduplication, log privacy and the comparison rules.
