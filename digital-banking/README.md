# NorthBank digital banking

A fictional bank running on your laptop. Fifteen Node.js services simulate sign-in, account access, payments and the infrastructure behind them. The SMS provider and sandbox are local test doubles. Use synthetic data only. This project is for engineering workshops and is unsuitable for real banking or public network deployment.

## Run locally

Use Node.js 22.14 or newer and npm. From the repository root run

```sh
cd digital-banking
npm ci --ignore-scripts
npm test
npm start
```

Wait for all 15 services to report ready. In another terminal check the gateway.

```sh
curl --fail http://127.0.0.1:7105/health
```

The launcher starts all services on loopback and prints structured logs to the terminal. It does not load host credentials or send telemetry to an external collector. Set `PORT_BASE` to move the port range from its default of 7100. See [the port map](lib/config.mjs). Press Ctrl+C to stop the stack.

## Service map

| Area | Services |
| --- | --- |
| Entry and sign-in | api-gateway, login, identity, customer-profile, session |
| Notifications | notification-hub, otp-generation, otp-delivery, sms-provider |
| Transactions | accounts, payments, fraud-risk |
| Background processing | audit-consumer, statement-batch |
| Simulated dependencies | sandbox |

The [OTP request builder](services/otp-delivery/payload.mjs) prepares provider submissions. The [local provider](services/sms-provider/index.mjs) validates them. A successful submission means the provider accepted a request. This simulation sends no real SMS.

For focused tests, run `node --test services/otp-delivery/*.test.mjs`. Changes to the gateway integration should preserve customer sign-in behavior and traceability. Keep real credentials, contact information, environment files and logs out of this repository.
