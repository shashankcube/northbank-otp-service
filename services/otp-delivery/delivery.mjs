import { createHash } from 'node:crypto';
import { submit } from './providers.mjs';
import { reserveRoute } from './route-health.mjs';
import { marketFor, routesFor } from './routing.mjs';

const scenarios = new Set(['normal', 'outage', 'unavailable', 'rejected', 'timeout']);

function validate({ code, reference, carrier, traceId }) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    throw new TypeError('Expected a six-digit code');
  }
  if (typeof reference !== 'string' || !/^[A-Za-z0-9._:-]{1,96}$/.test(reference)) {
    throw new TypeError('Invalid delivery reference');
  }
  if (!['metro', 'rural'].includes(carrier)) throw new TypeError('Unknown carrier');
  if (typeof traceId !== 'string' || !/^[a-f0-9]{32}$/.test(traceId) || /^0+$/.test(traceId)) {
    throw new TypeError('Invalid trace ID');
  }
}

function classify({ status, error }) {
  if (status === 202 || status === 200) return 'accepted';
  if (status === 503 && error === 'admission_unavailable') return 'unavailable';
  if (status >= 400 && status < 500) return 'rejected';
  return 'unknown';
}

/** Attempt times are per gateway. The caller receives cumulative elapsed time. */
export async function deliver(input, { scenario = 'normal', onEvent = () => {}, now = Date.now } = {}) {
  validate(input);
  if (!scenarios.has(scenario) || typeof onEvent !== 'function' || typeof now !== 'function') {
    throw new TypeError('Invalid delivery options');
  }
  const country = marketFor(input.to);
  const routes = routesFor(country);
  function report(route, reply, result, retry = false) {
    // Only emit approved fields. The wire payload contains the OTP and number.
    const span = createHash('sha256').update(input.traceId + route.provider).digest('hex');
    onEvent({
      level: result === 'accepted' ? 'info' : retry ? 'warn' : 'error',
      message: reply.error === 'circuit_open' ? 'sms route suspended' : `sms submission ${result}`,
      trace_id: input.traceId,
      span_id: span.slice(0, 16),
      country,
      carrier: input.carrier,
      provider: route.provider,
      sender_id: route.sender,
      provider_status: reply.status,
      duration_ms: reply.elapsed,
      result,
      error: reply.error ?? null,
    });
  }

  // Sender registrations and delivery health are independent per market and carrier.
  const record = reserveRoute(`${country}/${input.carrier}`, now);
  if (!record) {
    report(routes[0], { elapsed: 0, status: null, error: 'circuit_open' }, 'unavailable');
    return { result: 'unavailable', provider: 'primary', duration_ms: 0, error: 'circuit_open' };
  }

  let totalMs = 0;
  let receipt;
  try {
    for (const route of routes) {
      const reply = await submit(route, input, scenario);
      const result = classify(reply);
      const retry = result === 'unavailable' && route.provider === 'primary';
      totalMs += reply.elapsed;
      report(route, reply, result, retry);
      if (!retry) {
        receipt = { result, provider: route.provider, duration_ms: totalMs };
        if (reply.error) receipt.error = reply.error;
        return receipt;
      }
    }
  } finally {
    record(receipt?.result);
  }
}
