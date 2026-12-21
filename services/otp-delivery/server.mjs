import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { deliver } from './delivery.mjs';
import { validateMedia } from './media.mjs';

const maxBytes = 4096;
const status = { accepted: 202, rejected: 422, unknown: 504, unavailable: 503 };

function reply(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readPayload(req) {
  const chunks = [];
  let length = 0;
  // Keep the socket alive long enough to return 413 for oversized chunked input.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) {
      req.resume();
      return { error: 'payload_too_large', status: 413 };
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return { error: 'invalid_json', status: 400 };
  }
  const { to, code, carrier } = body ?? {};
  if (![to, code, carrier].every(value => typeof value === 'string') || Object.keys(body).length !== 3) {
    return { error: 'invalid_delivery', status: 400 };
  }
  return { payload: { to, code, carrier } };
}

export function createDeliveryServer({
  dispatch = deliver,
  log = event => console.log(JSON.stringify(event)),
  now = Date.now,
  capacity = 4096,
  ttlMs = 300_000,
} = {}) {
  const requests = new Map();
  // Cache opaque fingerprints only. Codes have too little entropy for a plain hash.
  const secret = randomBytes(32);
  const digest = value => createHmac('sha256', secret).update(value).digest('hex');
  const onEvent = event => log({
    ...event,
    service: 'otp-delivery',
    version: process.env.REVISION || 'local',
    source: 'local',
    timestamp: new Date(now()).toISOString(),
  });

  async function submit(payload) {
    const trace_id = randomBytes(16).toString('hex');
    const reference = randomBytes(12).toString('hex');
    try {
      const outcome = await dispatch({ ...payload, traceId: trace_id, reference }, { onEvent });
      return { code: status[outcome.result], body: { ...outcome, trace_id } };
    } catch (error) {
      if (error instanceof TypeError) return { code: 400, body: { error: 'invalid_delivery' } };
      // An unexpected failure may have happened after the provider accepted the request.
      return { code: 500, body: { error: 'delivery_failed', trace_id } };
    }
  }

  async function handle(req, res) {
    if (req.method === 'GET' && req.url === '/healthz') return reply(res, 200, { status: 'ok' });
    if (req.method !== 'POST' || req.url !== '/v1/otp/deliveries') {
      return reply(res, 404, { error: 'not_found' });
    }
    const key = req.headers['idempotency-key'];
    if (!key || !/^[!-~]{1,128}$/.test(key)) {
      return reply(res, 400, { error: 'invalid_idempotency_key' });
    }
    const mediaError = validateMedia(req.headers['content-type']);
    if (mediaError) return reply(res, 415, { error: mediaError });
    const input = await readPayload(req);
    if (input.error) return reply(res, input.status, { error: input.error });

    const id = digest(key);
    const fingerprint = digest(JSON.stringify(input.payload));
    const time = now();
    for (const [key, entry] of requests) {
      if (entry.expires <= time) requests.delete(key);
    }
    let entry = requests.get(id);
    if (entry && entry.fingerprint !== fingerprint) {
      return reply(res, 409, { error: 'idempotency_conflict' });
    }
    if (!entry) {
      // Evicting a live key would let a retry send another SMS.
      if (requests.size >= capacity) return reply(res, 503, { error: 'capacity_exceeded' });
      entry = { fingerprint, expires: Infinity };
      requests.set(id, entry);
      entry.pending = submit(input.payload).then(result => {
        if (result.code === 400) requests.delete(id);
        else entry.expires = now() + ttlMs;
        return result;
      });
    }
    const result = await entry.pending;
    reply(res, result.code, result.body);
  }

  return createServer({ requestTimeout: 10_000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) reply(res, 500, { error: 'request_failed' });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createDeliveryServer().listen(3000, '127.0.0.1');
}
