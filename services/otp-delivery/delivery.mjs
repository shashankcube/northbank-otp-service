import { createHash } from 'node:crypto';
import { submit } from './providers.mjs';
import { marketFor, routesFor } from './routing.mjs';

// Keep time for the caller to persist its receipt before its one-second deadline.
const submissionBudgetMs = 1000 - 200;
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
export async function deliver(input, {
  scenario = 'normal',
  onEvent = () => {},
  budgetMs = submissionBudgetMs,
} = {}) {
  if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0) {
    throw new TypeError('Invalid submission budget');
  }
  validate(input);
  if (!scenarios.has(scenario) || typeof onEvent !== 'function') {
    throw new TypeError('Invalid delivery options');
  }
  const country = marketFor(input.to);
  const routes = routesFor(country);
  let totalMs = 0;
  for (const route of routes) {
    const remainingMs = budgetMs - totalMs;
    const attempt = { ...route, timeoutMs: Math.min(route.timeoutMs, remainingMs) };
    const reply = await submit(attempt, input, scenario);
    const result = classify(reply);
    totalMs += reply.elapsed;
    const retry = result === 'unavailable' && route.provider === 'primary' && totalMs < budgetMs;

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
      duration_ms: reply.elapsed,
      result,
      error: reply.error ?? null,
    });
    if (!retry) {
      const receipt = { result, provider: route.provider, duration_ms: totalMs };
      if (reply.error) receipt.error = reply.error;
      return receipt;
    }
  }
}
