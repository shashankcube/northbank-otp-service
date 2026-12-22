// accounts: current and savings accounts, balances and holds (core-db).
//   GET  /accounts?customerId=           -> balances
//   POST /accounts/:id/debit {amount, currency, rate} -> places the debit (serialisable txn)
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient, HttpError } from '../../lib/http.mjs';
import { PORTS } from '../../lib/config.mjs';
import { infra, DependencyError } from '../../lib/infra.mjs';

const tel = startTelemetry('accounts', { release: '11.2.0' });
const { db } = infra(tel, makeClient(tel));

const reads = tel.counter('accounts.balance.reads', 'Balance reads');
const debits = tel.counter('accounts.debits', 'Debits, by result');

const hash = (s) => [...String(s)].reduce((h, c) => (h * 33 + c.charCodeAt(0)) >>> 0, 5);

/** Runs fn(conn) in one transaction on a pooled connection; the connection always goes back to the pool. */
async function transaction(fn) {
  const conn = await db.connect({ timeoutMs: 2000 });
  try {
    await conn.query('BEGIN');
    const out = await fn(conn);
    await conn.query('COMMIT');
    return out;
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** Serialisable transactions can lose to a concurrent update; retry once, as the driver recommends. */
async function withRetry(fn, what) {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof DependencyError) || err.body?.sqlstate !== '40001') throw err;
    tel.log.warn('serialization failure; retrying transaction', { operation: what, sqlstate: '40001' });
    return fn();
  }
}

serve(tel, PORTS.accounts, {
  'GET /accounts': async ({ query }) => {
    const customerId = query.get('customerId');
    if (!customerId) throw new HttpError(400, { error: 'customerId required' });
    await db('SELECT', 'accounts', { key: customerId, timeoutMs: 2000 });
    await db('SELECT', 'holds', { key: customerId, timeoutMs: 2000 });
    reads.add(1);
    const h = hash(customerId || 'x');
    return {
      body: {
        accounts: [
          { type: 'current', currency: 'USD', available: (h % 900_000) / 100 },
          ...(h % 3 === 0 ? [{ type: 'savings', currency: 'USD', available: (h % 5_000_000) / 100 }] : []),
        ],
      },
    };
  },

  'POST /accounts/:id/debit': async ({ params, body }) => {
    if (!(body.amount > 0)) throw new HttpError(400, { error: 'amount must be positive' });
    try {
      await withRetry(() => transaction(async (tx) => {
        await tx.query('UPDATE', 'accounts', { key: params.id });
        await tx.query('INSERT', 'ledger_entries', { key: params.id });
      }), 'debit');
    } catch (err) {
      debits.add(1, { result: 'failed' });
      tel.log.error('debit failed', { account_id: params.id, error: err.message, sqlstate: err.body?.sqlstate });
      throw new HttpError(503, { error: 'debit_failed' });
    }
    debits.add(1, { result: 'posted' });
    return { status: 201, body: { status: 'posted' } };
  },
});
