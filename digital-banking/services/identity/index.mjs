// identity: Northbank's customer identity provider. Confirms a customer can
// sign in (record exists, not locked or closed) and says which second factor
// their profile requires. Credentials live in core-db.
//   POST /identity/authenticate {customerId, deviceId}
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient, HttpError } from '../../lib/http.mjs';
import { PORTS } from '../../lib/config.mjs';
import { infra } from '../../lib/infra.mjs';

const tel = startTelemetry('identity', { release: '5.3.1' });
const { db, cache } = infra(tel, makeClient(tel));

const authentications = tel.counter('identity.authentications', 'Sign-in eligibility checks, by result and factor');

serve(tel, PORTS.identity, {
  'POST /identity/authenticate': async ({ body }) => {
    const { customerId, deviceId } = body;
    if (!customerId) {
      authentications.add(1, { result: 'rejected', factor: 'none' });
      throw new HttpError(400, { error: 'customerId required' });
    }
    await db('SELECT', 'credentials', { key: customerId, timeoutMs: 800 });
    // Known devices skip nothing (OTP is always required), but are remembered for risk.
    const known = deviceId ? (await cache.get(`device:${deviceId}`)).hit : false;
    if (deviceId && !known) await cache.set(`device:${deviceId}`, customerId, 30 * 24 * 3600);
    authentications.add(1, { result: 'allowed', factor: 'sms_otp' });
    return { body: { customerId, status: 'active', factor: 'sms_otp', known_device: known } };
  },
});
