// sms-provider: a stand-in for "Twilight SMS", the bank's third-party SMS
// gateway. Like real gateways it:
//   - only accepts E.164 destinations (error 21211 otherwise)
//   - requires a registered alphanumeric sender ID for UK numbers (error 21612)
//   - takes longer to hand off to some carriers (see HANDOFF_LATENCY_MS)
//   - discards a message if the client hangs up before it was accepted
// Delivered messages land in a per-handset inbox that the load generator reads
// (GET /inbox/:phone), playing the role of the customer's phone.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, HttpError } from '../../lib/http.mjs';
import { PORTS } from '../../lib/config.mjs';
import { carrierOf } from '../../lib/numbering.mjs';

const tel = startTelemetry('sms-provider', { release: 'twilight-2026.10' });
const E164 = /^\+[1-9]\d{7,14}$/;
const INBOX_LIMIT = 5;

// UK carriers only deliver alphanumeric sender IDs registered with Twilight.
const REGISTERED_SENDERS = { '+44': ['NORTHBANK'] };

// Hand-off latency [min, max] in ms: by carrier first, then by destination
// prefix, default otherwise. Indian routes go through an aggregator; Jio's
// aggregator route is much slower than Airtel's and Vi's.
const HANDOFF_LATENCY_MS = {
  carrier: { jio: [500, 1800] },
  prefix: { '+91': [80, 300] },
  default: [15, 75],
};
const handoffLatency = (to) => {
  const carrier = carrierOf(to);
  if (HANDOFF_LATENCY_MS.carrier[carrier]) return HANDOFF_LATENCY_MS.carrier[carrier];
  const p = Object.keys(HANDOFF_LATENCY_MS.prefix).find((x) => to.startsWith(x));
  return p ? HANDOFF_LATENCY_MS.prefix[p] : HANDOFF_LATENCY_MS.default;
};

const messages = tel.counter('sms.provider.messages', 'Messages received by the gateway, by result, api_version and carrier');
const inboxes = new Map(); // digits -> [{ text, from, receivedAt }]

const handset = (phone) => String(phone).replace(/\D/g, '');
const prefixed = (table, to) => Object.keys(table).find((p) => p !== 'default' && to.startsWith(p));

function reject(apiVersion, error, code, to) {
  const carrier = carrierOf(to);
  messages.add(1, { api_version: apiVersion, result: 'rejected', carrier });
  tel.log.warn('message rejected', { api_version: apiVersion, error, code, carrier });
  throw new HttpError(400, { error, code });
}

async function accept(apiVersion, { to, text, from }, signal) {
  if (typeof to !== 'string' || !E164.test(to)) reject(apiVersion, 'invalid_destination', 21211, to);
  if (!text) reject(apiVersion, 'missing_body', 21602, to);
  const senderRule = prefixed(REGISTERED_SENDERS, to);
  if (senderRule && !REGISTERED_SENDERS[senderRule].includes(from)) reject(apiVersion, 'unregistered_sender_id', 21612, to);

  const carrier = carrierOf(to);
  const [min, max] = handoffLatency(to);
  await sleep(min + Math.random() * (max - min));
  if (signal?.aborted) {
    messages.add(1, { api_version: apiVersion, result: 'client_disconnected', carrier });
    tel.log.warn('client disconnected before acceptance; message discarded', { api_version: apiVersion, carrier });
    throw new HttpError(499, { error: 'client_closed_request' });
  }

  const box = inboxes.get(handset(to)) || [];
  box.push({ text, from, receivedAt: new Date().toISOString() });
  inboxes.set(handset(to), box.slice(-INBOX_LIMIT));
  messages.add(1, { api_version: apiVersion, result: 'accepted', carrier });
  const id = randomUUID();
  tel.log.info('message accepted', { api_version: apiVersion, message_id: id, carrier });
  return id;
}

serve(tel, PORTS['sms-provider'], {
  // Legacy API.
  'POST /v1/sms': async ({ body, signal }) => {
    const sid = await accept('v1', { to: body.to, text: body.text, from: body.from }, signal);
    return { status: 200, body: { sid, status: 'queued' } };
  },

  // Current API.
  'POST /v2/messages': async ({ body, signal }) => {
    const id = await accept('v2', { to: body.destination?.number, text: body.message?.text, from: body.sender_id }, signal);
    return { status: 202, body: { message_id: id, status: 'accepted', client_reference: body.client_reference } };
  },

  'GET /inbox/:phone': ({ params }) => ({ body: { messages: inboxes.get(handset(params.phone)) || [] } }),

  'DELETE /inbox': () => {
    inboxes.clear();
    return { status: 204 };
  },
});
