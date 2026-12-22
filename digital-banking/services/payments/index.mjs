// payments: domestic and international transfers. Scores the payment with
// fraud-risk, prices international payments with a live FX rate (Meridian FX;
// last good rate if the feed is down, for up to 15 minutes), debits the
// account and publishes payment.created.
//   POST /payments {customerId, amount, currency, payee}
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient, HttpError } from '../../lib/http.mjs';
import { PORTS, url } from '../../lib/config.mjs';
import { infra } from '../../lib/infra.mjs';
import { clientOf } from '../../lib/client.mjs';

const tel = startTelemetry('payments', { release: '9.0.7' });
const call = makeClient(tel);
const { bus } = infra(tel, call);
const SANDBOX = process.env.SANDBOX_URL || url('sandbox');
const RATE_MAX_AGE_MS = 15 * 60_000;

const payments = tel.counter('payments.created', 'Payments, by type, result and calling app');
const fxLookups = tel.counter('payments.fx.lookups', 'FX rate lookups, by source (live|cached|none)');

const lastRates = new Map(); // pair -> { rate, at }

async function fxRate(pair) {
  try {
    const res = await call('GET', `${SANDBOX}/meridian-fx/v2/rates?pair=${pair}`, undefined, { peer: 'meridian-fx', timeoutMs: 800 });
    if (res.status === 200) {
      lastRates.set(pair, { rate: res.body.rate, at: Date.now() });
      fxLookups.add(1, { source: 'live' });
      return res.body.rate;
    }
    tel.log.error('fx rate feed error', { pair, vendor_status: res.status, vendor_error_code: res.body?.code });
  } catch (err) {
    tel.log.error('fx rate feed error', { pair, vendor_status: err.name === 'TimeoutError' ? 'timeout' : 'unreachable' });
  }
  const last = lastRates.get(pair);
  if (last && Date.now() - last.at < RATE_MAX_AGE_MS) {
    fxLookups.add(1, { source: 'cached' });
    return last.rate;
  }
  fxLookups.add(1, { source: 'none' });
  return null;
}

serve(tel, PORTS.payments, {
  'POST /payments': async ({ body, headers }) => {
    const { customerId, amount, currency = 'USD', payee } = body;
    const client = clientOf(headers);
    if (!customerId || !(amount > 0) || !payee) throw new HttpError(400, { error: 'customerId, amount and payee required' });
    const type = currency === 'USD' ? 'domestic' : 'international';
    const done = (result, status, out) => {
      payments.add(1, { type, result, ...client });
      return { status, body: out };
    };

    let decision = 'allow';
    try {
      const risk = await call('POST', `${url('fraud-risk')}/risk/score`, { customerId, action: 'payment', amount },
        { peer: 'fraud-risk', timeoutMs: 800 });
      if (risk.status === 200) decision = risk.body.decision;
    } catch {
      decision = 'review'; // no score: hold for review rather than pay blind
    }

    let rate = 1;
    if (type === 'international') {
      rate = await fxRate(`USD${currency}`);
      if (rate === null) return done('rejected', 503, { error: 'fx_unavailable' });
    }
    if (decision === 'review') {
      await call('POST', `${url('notification-hub')}/notify`, { template: 'payment_review', customerId, client },
        { peer: 'notification-hub', timeoutMs: 800 }).catch(() => null);
      await bus.publish('payment.held', { customerId, amount, currency });
      return done('held', 202, { status: 'held_for_review' });
    }

    const debit = await call('POST', `${url('accounts')}/accounts/${encodeURIComponent(customerId)}-cur/debit`,
      { amount: +(amount / rate).toFixed(2), currency, rate }, { peer: 'accounts', timeoutMs: 3000 });
    if (debit.status !== 201) return done('failed', 503, { error: 'debit_failed' });
    await bus.publish('payment.created', { customerId, amount, currency, type });
    return done('created', 201, { status: 'created', rate });
  },
});
