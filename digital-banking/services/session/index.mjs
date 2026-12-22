// session: issues and validates customer sessions after a completed sign-in.
// Sessions are opaque tokens stored in Redis (15 min sliding TTL); the gateway
// validates the token on every authenticated call.
//   POST /sessions {customerId}       -> {token, expiresInSeconds}
//   POST /sessions/validate {token}   -> {valid, customerId}
import { randomBytes } from 'node:crypto';
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient, HttpError } from '../../lib/http.mjs';
import { PORTS } from '../../lib/config.mjs';
import { infra } from '../../lib/infra.mjs';

const tel = startTelemetry('session', { release: '3.7.4' });
const { cache } = infra(tel, makeClient(tel));
const TTL_S = 15 * 60;

const issued = tel.counter('session.issued', 'Sessions issued');
const validations = tel.counter('session.validations', 'Session token checks, by result');

// Sessions are also signed for partner APIs; the signing key is rotated by the
// platform team. The service reminds everyone while rotation is overdue.
const SIGNING_KID = 'nb-session-2026-q3';
const SIGNING_KEY_EXPIRES = Date.parse('2026-12-31T00:00:00Z');
setInterval(() => {
  const days = Math.max(0, Math.ceil((SIGNING_KEY_EXPIRES - Date.now()) / 86_400_000));
  tel.log.warn('session signing key nearing expiry; rotation not scheduled', { kid: SIGNING_KID, expires_in_days: days });
}, 60_000).unref();

serve(tel, PORTS.session, {
  'POST /sessions': async ({ body }) => {
    if (!body.customerId) throw new HttpError(400, { error: 'customerId required' });
    const token = `nbs_${randomBytes(18).toString('base64url')}`;
    await cache.set(`session:${token}`, { customerId: body.customerId, kid: SIGNING_KID }, TTL_S);
    issued.add(1);
    tel.log.info('session issued', { customer_id: body.customerId });
    return { status: 201, body: { token, expiresInSeconds: TTL_S } };
  },

  'POST /sessions/validate': async ({ body }) => {
    const entry = body.token ? await cache.get(`session:${body.token}`) : { hit: false };
    const result = entry.hit ? 'valid' : 'invalid';
    validations.add(1, { result });
    if (!entry.hit) return { status: 401, body: { valid: false } };
    return { body: { valid: true, customerId: entry.value.customerId } };
  },
});
