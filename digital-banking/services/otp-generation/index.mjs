// otp-generation: issues 6-digit one-time passwords and verifies them.
// Codes live in memory with a TTL; one active code per customer.
import { randomInt } from 'node:crypto';
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, HttpError } from '../../lib/http.mjs';
import { PORTS } from '../../lib/config.mjs';

const tel = startTelemetry('otp-generation');
const TTL_MS = Number(process.env.OTP_TTL_MS || 5 * 60_000);
const MAX_ATTEMPTS = 5;

const generated = tel.counter('otp.generated', 'OTP codes generated, by result');
const verified = tel.counter('otp.verifications', 'OTP verification checks, by result');

const codes = new Map(); // customerId -> { code, expiresAt, attempts }

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of codes) if (entry.expiresAt < now) codes.delete(id);
}, 30_000).unref();

serve(tel, PORTS['otp-generation'], {
  'POST /otp': ({ body }) => {
    if (!body.customerId) {
      generated.add(1, { result: 'rejected' });
      throw new HttpError(400, { error: 'customerId required' });
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    codes.set(body.customerId, { code, expiresAt: Date.now() + TTL_MS, attempts: 0 });
    generated.add(1, { result: 'success' });
    tel.log.info('otp generated', { customer_id: body.customerId, ttl_s: TTL_MS / 1000 });
    return { status: 201, body: { code, expiresInSeconds: TTL_MS / 1000 } };
  },

  'POST /otp/verify': ({ body }) => {
    const entry = codes.get(body.customerId);
    let result;
    if (!entry || entry.expiresAt < Date.now()) result = 'expired';
    else if (++entry.attempts > MAX_ATTEMPTS) result = 'locked';
    else if (entry.code !== String(body.code)) result = 'mismatch';
    else result = 'valid';

    verified.add(1, { result });
    if (result === 'valid') codes.delete(body.customerId);
    tel.log.info('otp verification', { customer_id: body.customerId, result });
    return { status: result === 'valid' ? 200 : 401, body: { valid: result === 'valid', result } };
  },
});
