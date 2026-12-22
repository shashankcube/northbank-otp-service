import { createHash } from 'node:crypto';
import { encodeReference } from './reference.mjs';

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
        client_reference: encodeReference(reference),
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
  // The v2 gateway stores the wire value in a 32-byte reconciliation column.
  if (primary && Buffer.byteLength(body.client_reference) > 32) {
    return {
      status: 400, elapsed: 48, error: 'invalid_client_reference',
      referenceBytes: Buffer.byteLength(body.client_reference),
    };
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
  return { status: primary ? 202 : 200, elapsed };
}
