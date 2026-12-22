import { createHash } from 'node:crypto';

// Keep the gateway's registrations independent of the application's routing
// table. A configuration rollout can precede a sender's registration.
const registrations = {
  '/v2/messages': { '+1': '74236', '+44': 'NorthbankGB', '+91': 'NBANKS' },
  '/v1/sms': { '+1': '74237', '+44': 'NBankUK', '+91': 'NBTOTP' },
};

function requestFor(route, { to, code, reference }) {
  const text = `Your Northbank sign-in code is ${code}. Never share this code.`;
  if (route.provider === 'primary') {
    return {
      path: '/v2/messages',
      body: {
        destination: { number: to },
        sender_id: route.sender,
        message: { text },
        client_reference: reference,
      },
    };
  }
  return { path: '/v1/sms', body: { to, from: route.sender, text } };
}

function latency({ carrier, reference }, primary) {
  const typical = primary ? (carrier === 'rural' ? 1100 : 350) : 220;
  // Deterministic jitter keeps two runs of the same traffic comparable.
  const bucket = createHash('sha256').update(reference).digest().readUInt16BE(0);
  return typical + (bucket % 201) - 100;
}

// Only expose known receipt codes to telemetry. Some gateways also return
// free-form diagnostics and a copy of the message in the response.
const receiptStates = new Set(['queued', 'accepted', 'deferred']);

export function providerState(provider, { body }) {
  const value = provider === 'primary' ? body?.message?.state : body?.status;
  if (typeof value !== 'string') return null;
  const state = value.trim().toLowerCase();
  return receiptStates.has(state) ? state : null;
}

// In-process transport. A 503 here explicitly means the gateway refused
// admission before enqueuing. A missing response gives no such guarantee.
export async function submit(route, input, scenario) {
  const { path, body } = requestFor(route, input);
  const primary = path === '/v2/messages';
  if (scenario === 'unavailable' || (primary && scenario === 'outage')) {
    return { status: 503, elapsed: 35, error: 'admission_unavailable' };
  }

  const number = primary ? body.destination?.number : body.to;
  const sender = primary ? body.sender_id : body.from;
  const text = primary ? body.message?.text : body.text;
  const prefix = /^\+(?:1|44|91)(?=\d{10}$)/.exec(number)?.[0];
  if (!prefix || !text || (primary && !body.client_reference)) {
    return { status: 400, elapsed: 45, error: 'invalid_payload' };
  }
  if (registrations[path][prefix] !== sender) {
    return { status: 422, elapsed: 60, error: 'sender_unregistered' };
  }
  if (scenario === 'rejected') {
    return { status: 403, elapsed: 70, error: 'destination_blocked' };
  }
  const elapsed = latency(input, primary);
  if (scenario === 'timeout' || elapsed > route.timeoutMs) {
    return { status: null, elapsed: route.timeoutMs, error: 'provider_timeout' };
  }
  if (primary) {
    return { status: 202, elapsed, body: { message: { state: 'queued' } } };
  }
  // Standby takes custody immediately. Rural handoffs wait for the next
  // carrier polling window and receive a deferred acknowledgement.
  const status = input.carrier === 'rural' ? 'DEFERRED' : 'ACCEPTED';
  return { status: 200, elapsed, body: { status } };
}
