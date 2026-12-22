// login: the sign-in backend-for-frontend behind api-gateway.
//   POST /login/start  {customerId, phone}  -> identity, customer-profile, fraud-risk,
//                                              otp-generation, then notification-hub (sms)
//   POST /login/verify {customerId, code}   -> otp-generation verify, session, notification-hub (push/email)
//   POST /login/abandon {customerId, reason} (client gave up waiting for the code)
// Every started login ends in exactly one otp.login.completions outcome:
// completed on a valid code, failed on abandon or after LOGIN_TIMEOUT_MS.
// Sign-in events go to the event bus (login.otp_requested, login.completed)
// for audit.
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient, HttpError } from '../../lib/http.mjs';
import { PORTS, url } from '../../lib/config.mjs';
import { infra } from '../../lib/infra.mjs';
import { clientOf } from '../../lib/client.mjs';

const tel = startTelemetry('login', { release: '7.4.2' });
const call = makeClient(tel);
const { bus } = infra(tel, call);
const TIMEOUT_MS = Number(process.env.LOGIN_TIMEOUT_MS || 120_000);

// Per-dependency budgets. fraud-risk and customer-profile are advisory and
// fail open; identity, otp-generation and the SMS send are required.
const BUDGET_MS = { identity: 1000, profile: 800, risk: 400, generation: 2000, notify: 8000, session: 1000, notifyAsync: 800 };

const requests = tel.counter('otp.requests', 'Login OTP requests, by result');
const completions = tel.counter('otp.login.completions', 'Login attempts finished, by result (completed|failed)');

const pending = new Map(); // customerId -> { startedAt, client, profile, deviceId }
const finished = new Map(); // customerId -> finishedAt (dedupe; pruned)

function finish(customerId, result, reason, fallbackClient) {
  if (finished.has(customerId)) return false;
  finished.set(customerId, Date.now());
  const p = pending.get(customerId);
  pending.delete(customerId);
  const client = p?.client || fallbackClient || clientOf();
  completions.add(1, reason ? { result, reason, ...client } : { result, ...client });
  tel.log[result === 'completed' ? 'info' : 'warn'](`login ${result}`, {
    customer_id: customerId,
    result,
    reason,
    ...client,
    duration_ms: p ? Date.now() - p.startedAt : undefined,
  });
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, p] of pending) if (now - p.startedAt > TIMEOUT_MS) finish(id, 'failed', 'timeout');
  for (const [id, at] of finished) if (now - at > 10 * 60_000) finished.delete(id);
}, 1000).unref();

/** Advisory call: returns the body, or null after logging a warning. */
async function advisory(what, fn) {
  try {
    const res = await fn();
    if (res.status >= 200 && res.status < 300) return res.body;
    tel.log.warn(`${what} unavailable; continuing without it`, { status: res.status });
  } catch (err) {
    tel.log.warn(`${what} unavailable; continuing without it`, { error: err.name === 'TimeoutError' ? 'timeout' : err.message });
  }
  return null;
}

serve(tel, PORTS.login, {
  'POST /login/start': async ({ body, headers }) => {
    const { customerId, phone } = body;
    const client = clientOf(headers);
    const deviceId = headers['x-device-id'];
    if (!customerId || !phone) {
      requests.add(1, { result: 'bad_request', ...client });
      throw new HttpError(400, { error: 'customerId and phone required' });
    }
    pending.set(customerId, { startedAt: Date.now(), client, deviceId });
    finished.delete(customerId);

    let idn;
    try {
      idn = await call('POST', `${url('identity')}/identity/authenticate`, { customerId, deviceId },
        { peer: 'identity', timeoutMs: BUDGET_MS.identity });
    } catch (err) {
      idn = { status: 504, body: { error: err.message } };
    }
    if (idn.status !== 200) {
      requests.add(1, { result: 'identity_failed', ...client });
      tel.log.error('identity check failed', { customer_id: customerId, status: idn.status });
      throw new HttpError(503, { error: 'sign_in_unavailable' });
    }

    const [profile] = await Promise.all([
      advisory('customer profile', () => call('GET', `${url('customer-profile')}/customers/${encodeURIComponent(customerId)}`, undefined,
        { peer: 'customer-profile', timeoutMs: BUDGET_MS.profile })),
      advisory('risk score', () => call('POST', `${url('fraud-risk')}/risk/score`, { customerId, deviceId, action: 'sign_in' },
        { peer: 'fraud-risk', timeoutMs: BUDGET_MS.risk })),
    ]);
    pending.get(customerId) && (pending.get(customerId).profile = profile);

    const gen = await call('POST', `${url('otp-generation')}/otp`, { customerId }, { peer: 'otp-generation', timeoutMs: BUDGET_MS.generation });
    if (gen.status !== 201) {
      requests.add(1, { result: 'generation_failed', ...client });
      tel.log.error('otp generation failed', { customer_id: customerId, status: gen.status });
      throw new HttpError(502, { error: 'otp_unavailable' });
    }

    let del;
    try {
      del = await call('POST', `${url('notification-hub')}/notify`, {
        channel: 'sms', template: 'otp_sign_in', customerId, to: phone, params: { code: gen.body.code }, client,
      }, { peer: 'notification-hub', timeoutMs: BUDGET_MS.notify });
    } catch (err) {
      del = { status: 504, body: { error: err.name === 'TimeoutError' ? 'timeout' : err.message } };
    }
    if (del.status !== 202) {
      requests.add(1, { result: 'delivery_failed', ...client });
      tel.log.warn('otp delivery failed', { customer_id: customerId, status: del.status, downstream_error: del.body?.error, ...client });
      throw new HttpError(502, { error: 'otp_unavailable' });
    }

    requests.add(1, { result: 'accepted', ...client });
    tel.log.info('otp sent', { customer_id: customerId, ...client });
    await bus.publish('login.otp_requested', { customerId, channel: 'sms', ...client });
    return { status: 202, body: { status: 'otp_sent' } };
  },

  'POST /login/verify': async ({ body, headers }) => {
    const { customerId, code } = body;
    if (!customerId || !code) throw new HttpError(400, { error: 'customerId and code required' });
    const res = await call('POST', `${url('otp-generation')}/otp/verify`, { customerId, code }, { peer: 'otp-generation', timeoutMs: BUDGET_MS.generation });
    if (res.status !== 200) {
      tel.log.warn('otp verification rejected', { customer_id: customerId, result: res.body?.result });
      return { status: 401, body: { error: 'invalid_code' } };
    }

    const p = pending.get(customerId);
    const sess = await call('POST', `${url('session')}/sessions`, { customerId }, { peer: 'session', timeoutMs: BUDGET_MS.session });
    if (sess.status !== 201) {
      tel.log.error('session issue failed', { customer_id: customerId, status: sess.status });
      throw new HttpError(503, { error: 'session_unavailable' });
    }
    finish(customerId, 'completed', undefined, clientOf(headers));

    const notify = (template) => advisory(`${template} notification`, () => call('POST', `${url('notification-hub')}/notify`,
      { template, customerId, params: { deviceId: p?.deviceId }, client: p?.client },
      { peer: 'notification-hub', timeoutMs: BUDGET_MS.notifyAsync }));
    await Promise.all([
      p?.profile?.notify_new_sign_in !== false ? notify('new_sign_in') : null,
      p?.profile?.email_new_device ? notify('new_device') : null,
      bus.publish('login.completed', { customerId, ...(p?.client || {}) }),
    ]);
    return { body: { status: 'signed_in', token: sess.body.token, expiresInSeconds: sess.body.expiresInSeconds } };
  },

  'POST /login/abandon': ({ body, headers }) => {
    if (!body.customerId) throw new HttpError(400, { error: 'customerId required' });
    finish(body.customerId, 'failed', body.reason || 'abandoned', clientOf(headers));
    return { body: { status: 'recorded' } };
  },
});
