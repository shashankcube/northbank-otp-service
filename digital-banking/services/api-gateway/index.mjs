// api-gateway: the edge for Northbank's mobile and web apps. Terminates the
// public API, applies per-customer rate limits (Redis), validates sessions on
// authenticated routes, and forwards to the owning backend.
//   POST /api/v1/login/start|verify|abandon   -> login            (public)
//   GET  /api/v1/accounts                     -> accounts         (session)
//   POST /api/v1/payments                     -> payments         (session)
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient, HttpError } from '../../lib/http.mjs';
import { PORTS, url } from '../../lib/config.mjs';
import { infra } from '../../lib/infra.mjs';
import { clientOf, clientHeaders } from '../../lib/client.mjs';

const tel = startTelemetry('api-gateway', { release: '2026.11.3' });
const call = makeClient(tel);
const { cache } = infra(tel, call);

const RATE_LIMIT_PER_MIN = Number(process.env.GATEWAY_RATE_LIMIT_PER_MIN || 300);
const UPSTREAM_TIMEOUT_MS = { login: 9000, accounts: 3000, payments: 5000, session: 500 };

const requests = tel.counter('gateway.requests', 'Edge requests, by route, status_class and calling app');
const edgeDuration = tel.histogram('gateway.request.duration', 'Edge request duration, by route, status_class and client_platform');
const rateLimited = tel.counter('gateway.rate_limited', 'Requests rejected by the per-customer rate limit');

function edge(route, upstream, handler) {
  return async (ctx) => {
    const started = performance.now();
    const client = clientOf(ctx.headers);
    let status = 500;
    try {
      if (ctx.headers['x-legacy-device-id']) {
        tel.log.warn('deprecated header x-legacy-device-id; app should send x-device-id', { route, ...client });
      }
      const subject = ctx.body?.customerId || ctx.headers.authorization || ctx.headers['x-device-id'] || 'anonymous';
      const { value } = await cache.incr(`rl:${route}:${subject}:${Math.floor(Date.now() / 60_000)}`, 90);
      if (value > RATE_LIMIT_PER_MIN) {
        rateLimited.add(1, { route });
        throw new HttpError(429, { error: 'rate_limited' });
      }
      const fwd = { ...clientHeaders(client), 'x-device-id': ctx.headers['x-device-id'] || '' };
      const res = await handler(ctx, fwd);
      status = res.status;
      if (status >= 500) tel.log.warn('upstream error', { route, upstream, status, upstream_error: res.body?.error, ...client });
      return { status, body: res.body };
    } catch (err) {
      if (err instanceof HttpError) { status = err.status; throw err; }
      status = err.name === 'TimeoutError' ? 504 : 502;
      tel.log.error('upstream unavailable', { route, upstream, status, error: err.message, ...client });
      throw new HttpError(status, { error: status === 504 ? 'upstream_timeout' : 'bad_gateway' });
    } finally {
      const status_class = `${String(status)[0]}xx`;
      requests.add(1, { route, status_class, ...client });
      edgeDuration.record((performance.now() - started) / 1000, { route, status_class, client_platform: client.client_platform });
    }
  };
}

async function authenticated(headers) {
  const token = String(headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) throw new HttpError(401, { error: 'missing_token' });
  const res = await call('POST', `${url('session')}/sessions/validate`, { token }, { peer: 'session', timeoutMs: UPSTREAM_TIMEOUT_MS.session });
  if (res.status !== 200) throw new HttpError(401, { error: 'invalid_session' });
  return res.body.customerId;
}

const toLogin = (path) => edge(`/api/v1/login/${path}`, 'login', ({ body }, headers) =>
  call('POST', `${url('login')}/login/${path}`, body, { peer: 'login', timeoutMs: UPSTREAM_TIMEOUT_MS.login, headers }));

serve(tel, PORTS['api-gateway'], {
  'POST /api/v1/login/start': toLogin('start'),
  'POST /api/v1/login/verify': toLogin('verify'),
  'POST /api/v1/login/abandon': toLogin('abandon'),

  'GET /api/v1/accounts': edge('/api/v1/accounts', 'accounts', async ({ headers }, fwd) => {
    const customerId = await authenticated(headers);
    return call('GET', `${url('accounts')}/accounts?customerId=${encodeURIComponent(customerId)}`, undefined,
      { peer: 'accounts', timeoutMs: UPSTREAM_TIMEOUT_MS.accounts, headers: fwd });
  }),

  'POST /api/v1/payments': edge('/api/v1/payments', 'payments', async ({ headers, body }, fwd) => {
    const customerId = await authenticated(headers);
    return call('POST', `${url('payments')}/payments`, { ...body, customerId },
      { peer: 'payments', timeoutMs: UPSTREAM_TIMEOUT_MS.payments, headers: fwd });
  }),
});
