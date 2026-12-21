import { createHash } from 'node:crypto';
import { providerState, submit } from './providers.mjs';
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

function classify({ status, error }, state, provider) {
  // Deferred standby handoffs transfer custody, not handset delivery.
  if ((status === 202 && state === 'queued')
      || (status === 200 && (state === 'accepted' || (provider === 'standby' && state === 'deferred')))) {
    return { result: 'accepted' };
  }
  if (status >= 200 && status < 300) {
    // A successful exchange with an ambiguous receipt is unsafe to retry.
    return { result: 'unknown', error: 'unmapped_receipt' };
  }
  if (status === 503 && error === 'admission_unavailable') return { result: 'unavailable', error };
  if (status >= 400 && status < 500) return { result: 'rejected', error };
  return { result: 'unknown', error };
}

/** Attempt times are per gateway. The caller receives cumulative elapsed time. */
export async function deliver(input, { scenario = 'normal', onEvent = () => {} } = {}) {
  validate(input);
  if (!scenarios.has(scenario) || typeof onEvent !== 'function') {
    throw new TypeError('Invalid delivery options');
  }
  const country = marketFor(input.to);
  const routes = routesFor(country);
  let totalMs = 0;
  for (const route of routes) {
    const reply = await submit(route, input, scenario);
    const state = providerState(route.provider, reply);
    const { result, error } = classify(reply, state, route.provider);
    const retry = result === 'unavailable' && route.provider === 'primary';
    totalMs += reply.elapsed;

    // Only emit approved fields. The wire payload contains the OTP and number.
    const span = createHash('sha256').update(input.traceId + route.provider).digest('hex');
    onEvent({
      level: result === 'accepted' ? 'info' : retry ? 'warn' : 'error',
      message: `sms submission ${result}`,
      trace_id: input.traceId,
      span_id: span.slice(0, 16),
      country,
      carrier: input.carrier,
      provider: route.provider,
      sender_id: route.sender,
      provider_status: reply.status,
      provider_state: state,
      duration_ms: reply.elapsed,
      result,
      error: error ?? null,
    });
    if (!retry) {
      const receipt = { result, provider: route.provider, duration_ms: totalMs };
      if (error) receipt.error = error;
      return receipt;
    }
  }
}
