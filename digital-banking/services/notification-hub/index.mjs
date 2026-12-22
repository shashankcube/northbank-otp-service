// notification-hub: one front door for every customer notification. Picks the
// channel adapter for a template and dispatches:
//   sms   -> otp-delivery (Twilight SMS, Kestrel SMS standby)   synchronous
//   push  -> Beacon Push                                         queued, best effort
//   email -> Mailstream                                          queued, best effort
//   voice -> Callpath Voice (outbound call)                      queued, best effort
//   POST /notify {channel, template, customerId, to, params, client}
// Sign-in codes are sent synchronously: the caller needs to know the code
// went out. Everything else is acknowledged with 202 and sent in the
// background (still inside the caller's trace).
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient, HttpError } from '../../lib/http.mjs';
import { PORTS, url } from '../../lib/config.mjs';
import { clientOf } from '../../lib/client.mjs';

const tel = startTelemetry('notification-hub', { release: '6.0.2' });
const call = makeClient(tel);
const SANDBOX = process.env.SANDBOX_URL || url('sandbox');
const SMS_TIMEOUT_MS = 7500; // otp-delivery's own provider timeout plus a failover attempt

const dispatches = tel.counter('notification.dispatches', 'Notifications dispatched, by channel, template, vendor and result');

const TEMPLATES = {
  otp_sign_in: 'sms',
  new_sign_in: 'push',
  new_device: 'email',
  payment_review: 'voice',
};
const VENDOR = { sms: 'otp-delivery', push: 'beacon-push', email: 'mailstream', voice: 'callpath-voice' };

async function sendSms({ customerId, to, params, client }) {
  const res = await call('POST', `${url('otp-delivery')}/deliver`,
    { customerId, phone: to, code: params?.code, client }, { peer: 'otp-delivery', timeoutMs: SMS_TIMEOUT_MS });
  return res;
}

async function sendVoice({ customerId, to }) {
  return call('POST', `${SANDBOX}/callpath/v1/calls`, {
    to: to || null, script: 'payment_review', customer_ref: customerId,
  }, { peer: 'callpath-voice', timeoutMs: 3000 });
}

async function sendPush({ customerId, params }) {
  const res = await call('POST', `${SANDBOX}/beacon/v3/push`, {
    device_token: params?.deviceId || `dev-${customerId}`,
    title: 'New sign-in to Northbank',
    body: 'If this was not you, call us on the number on the back of your card.',
  }, { peer: 'beacon-push', timeoutMs: 1500 });
  return res;
}

async function sendEmail({ customerId }) {
  return call('POST', `${SANDBOX}/mailstream/v1/send`, {
    to: `${customerId}@customers.northbank.example`, template: 'new_device', stream: 'security',
  }, { peer: 'mailstream', timeoutMs: 2000 });
}

function background(dims, customerId, send) {
  // Runs after the 202, in the same trace context.
  send().then((res) => {
    const ok = res.status >= 200 && res.status < 300;
    dispatches.add(1, { ...dims, result: ok ? 'sent' : 'failed' });
    if (!ok) {
      tel.log.error(`${dims.channel} delivery failed`, {
        customer_id: customerId, ...dims, vendor_status: res.status, vendor_error: res.body?.error,
      });
    }
  }).catch((err) => {
    dispatches.add(1, { ...dims, result: 'failed' });
    tel.log.error(`${dims.channel} delivery failed`, {
      customer_id: customerId, ...dims, vendor_status: err.name === 'TimeoutError' ? 'timeout' : 'unreachable', error: err.message,
    });
  });
}

serve(tel, PORTS['notification-hub'], {
  'POST /notify': async ({ body }) => {
    const { template, customerId, to, params } = body;
    const channel = body.channel || TEMPLATES[template];
    if (!channel || !TEMPLATES[template]) throw new HttpError(400, { error: 'unknown template' });
    const client = clientOf(body.client);
    const dims = { channel, template, vendor: VENDOR[channel], ...client };

    if (channel === 'sms') {
      if (!to) throw new HttpError(400, { error: 'to required for sms' });
      let res;
      try {
        res = await sendSms({ customerId, to, params, client });
      } catch (err) {
        dispatches.add(1, { ...dims, sms_vendor: 'unknown', result: 'failed' });
        tel.log.warn('sms dispatch failed', { customer_id: customerId, ...dims, error: err.message });
        throw new HttpError(504, { error: 'dispatch_timeout', channel });
      }
      if (res.status === 202) {
        dispatches.add(1, { ...dims, sms_vendor: res.body?.vendor || 'unknown', result: 'sent' });
        return { status: 202, body: { status: 'sent', channel } };
      }
      dispatches.add(1, { ...dims, sms_vendor: res.body?.vendor || 'unknown', result: 'failed' });
      tel.log.warn('sms dispatch failed', {
        customer_id: customerId, ...dims, sms_vendor: res.body?.vendor, downstream_status: res.status, downstream_error: res.body?.error,
        provider_status: res.body?.provider_status,
      });
      throw new HttpError(502, { error: 'dispatch_failed', channel, provider_status: res.body?.provider_status });
    }

    const send = { push: sendPush, email: sendEmail, voice: sendVoice }[channel];
    background(dims, customerId, () => send({ customerId, to, params }));
    return { status: 202, body: { status: 'queued', channel } };
  },
});
