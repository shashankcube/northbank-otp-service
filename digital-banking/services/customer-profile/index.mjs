// customer-profile: the customer master record (segment, locale, contact
// preferences). Read-through cache in Redis, source of truth in core-db.
//   GET /customers/:id
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient } from '../../lib/http.mjs';
import { PORTS } from '../../lib/config.mjs';
import { infra } from '../../lib/infra.mjs';

const tel = startTelemetry('customer-profile', { release: '2.18.0' });
const { db, cache } = infra(tel, makeClient(tel));

const lookups = tel.counter('profile.lookups', 'Customer profile reads, by source (cache|db)');

const SEGMENTS = ['retail', 'retail', 'retail', 'premier', 'business'];
const LOCALES = ['en-US', 'en-GB', 'en-IN', 'en-AU', 'de-DE'];
const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

serve(tel, PORTS['customer-profile'], {
  'GET /customers/:id': async ({ params }) => {
    const key = `profile:${params.id}`;
    const cached = await cache.get(key);
    if (cached.hit) {
      lookups.add(1, { source: 'cache' });
      return { body: cached.value };
    }
    await db('SELECT', 'customer_profile', { key: params.id, timeoutMs: 800 });
    const h = hash(params.id);
    const profile = {
      customerId: params.id,
      segment: SEGMENTS[h % SEGMENTS.length],
      locale: LOCALES[(h >> 3) % LOCALES.length],
      otp_channel: 'sms',
      notify_new_sign_in: (h >> 5) % 10 !== 0,
      email_new_device: (h >> 7) % 10 === 0,
    };
    await cache.set(key, profile, 900);
    lookups.add(1, { source: 'db' });
    return { body: profile };
  },
});
