// otp-delivery: sends the one-time password to the customer's phone through
// the Twilight SMS gateway, with Kestrel SMS as the standby gateway
// (see failover.mjs for when it is used).
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient, HttpError } from '../../lib/http.mjs';
import { PORTS, url } from '../../lib/config.mjs';
import { carrierOf } from '../../lib/numbering.mjs';
import { clientOf } from '../../lib/client.mjs';
import { buildSmsRequest, SENDER_ID } from './payload.mjs';
import { countryOf, maskPhone } from './phone.mjs';
import { buildFailoverRequest, FAILOVER_VENDOR, FAILOVER_SENDER_ID } from './failover.mjs';

const tel = startTelemetry('otp-delivery', { release: '4.9.0' });
const call = makeClient(tel);
const PROVIDER = 'twilight-sms';
const PROVIDER_URL = process.env.SMS_PROVIDER_URL || url('sms-provider');
const PROVIDER_TIMEOUT_MS = 5000; // Twilight's documented upper bound for acceptance

const attempts = tel.counter('otp.delivery.attempts', 'SMS delivery attempts, by result, provider_status and country');
const deliveryDuration = tel.histogram('otp.delivery.duration', 'Time to hand an OTP to an SMS gateway, by result, country, carrier and sms_vendor');
const FAILOVER_URL = process.env.SANDBOX_URL || url('sandbox');
const FAILOVER_TIMEOUT_MS = 2000;

async function failover({ customerId, phone, code, dims, fields, record, reason }) {
  const request = buildFailoverRequest({ phone, code, reference: customerId });
  const vendorDims = { ...dims, sms_vendor: FAILOVER_VENDOR, sender_id: FAILOVER_SENDER_ID };
  tel.log.warn('primary sms provider unavailable; failing over', { ...fields, provider_status: reason, failover_vendor: FAILOVER_VENDOR });
  let res;
  try {
    res = await call('POST', FAILOVER_URL + request.path, request.body, {
      peer: FAILOVER_VENDOR, timeoutMs: FAILOVER_TIMEOUT_MS,
      metricAttributes: { country: dims.country, carrier: dims.carrier, sms_vendor: FAILOVER_VENDOR },
    });
  } catch (err) {
    const providerStatus = err.name === 'TimeoutError' ? 'timeout' : 'unreachable';
    record('failed', providerStatus, vendorDims);
    tel.log.error(`failover sms provider ${providerStatus}`, { ...fields, ...vendorDims, provider: FAILOVER_VENDOR, provider_status: providerStatus, error: err.message });
    throw new HttpError(502, { error: 'delivery_failed', provider_status: providerStatus, vendor: FAILOVER_VENDOR });
  }
  if (res.status >= 200 && res.status < 300) {
    record('sent', String(res.status), vendorDims);
    tel.log.info('otp sms sent', { ...fields, ...vendorDims, provider: FAILOVER_VENDOR, provider_status: res.status });
    return { status: 202, body: { status: 'sent', vendor: FAILOVER_VENDOR } };
  }
  record('failed', String(res.status), vendorDims);
  tel.log.error('failover sms provider rejected message', {
    ...fields, ...vendorDims, provider: FAILOVER_VENDOR, provider_status: res.status,
    provider_error_code: res.body?.code, provider_error_body: res.text, provider_path: request.path,
  });
  throw new HttpError(502, { error: 'delivery_failed', provider_status: res.status, vendor: FAILOVER_VENDOR });
}

serve(tel, PORTS['otp-delivery'], {
  'POST /deliver': async ({ body }) => {
    const { customerId, phone, code } = body;
    if (!phone || !code) throw new HttpError(400, { error: 'phone and code required' });

    const country = countryOf(phone);
    const carrier = carrierOf(phone);
    const request = buildSmsRequest({ phone, code, reference: customerId });
    const dims = { channel: 'sms', country, carrier, sms_vendor: PROVIDER, sender_id: SENDER_ID, ...clientOf(body.client) };
    const fields = { customer_id: customerId, country, provider: PROVIDER, destination: maskPhone(request.destination), ...dims };
    const started = performance.now();
    const record = (result, providerStatus, d = dims) => {
      attempts.add(1, { ...d, result, provider_status: providerStatus, country });
      deliveryDuration.record((performance.now() - started) / 1000, { result, country: d.country, carrier: d.carrier, sms_vendor: d.sms_vendor });
    };

    let res;
    try {
      res = await call('POST', PROVIDER_URL + request.path, request.body, {
        peer: PROVIDER, timeoutMs: PROVIDER_TIMEOUT_MS,
        metricAttributes: { country, carrier, sms_vendor: PROVIDER },
      });
    } catch (err) {
      const providerStatus = err.name === 'TimeoutError' ? 'timeout' : 'unreachable';
      if (providerStatus === 'unreachable') return failover({ customerId, phone, code, dims, fields, record, reason: providerStatus });
      record('failed', providerStatus);
      tel.log.error(`sms provider ${providerStatus}`, { ...fields, provider_status: providerStatus, timeout_ms: PROVIDER_TIMEOUT_MS, error: err.message });
      throw new HttpError(502, { error: 'delivery_failed', provider_status: providerStatus, vendor: PROVIDER });
    }

    const providerStatus = String(res.status);
    if (res.status >= 200 && res.status < 300) {
      record('sent', providerStatus);
      tel.log.info('otp sms sent', { ...fields, provider_status: res.status });
      return { status: 202, body: { status: 'sent', vendor: PROVIDER } };
    }
    if (res.status >= 500) return failover({ customerId, phone, code, dims, fields, record, reason: providerStatus });

    record('failed', providerStatus);
    tel.log.error('sms provider rejected message', {
      ...fields,
      provider_status: res.status,
      provider_error_code: res.body?.code,
      provider_error_body: res.text,
      provider_path: request.path,
    });
    throw new HttpError(502, { error: 'delivery_failed', provider_status: res.status, vendor: PROVIDER });
  },
});
