import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionPool, PoolWaitTimeout } from './pool.mjs';

test('statements take a connection and give it back', async () => {
  const pool = new ConnectionPool({ max: 3, minOpen: 2 });
  const a = await pool.acquire('identity');
  const b = await pool.acquire('accounts', { state: 'idle' });
  let s = pool.stats();
  assert.equal(s.used, 2);
  assert.deepEqual(s.byApp.identity, { active: 1, idle: 0, idle_in_transaction: 0 });
  assert.deepEqual(s.byApp.accounts, { active: 0, idle: 1, idle_in_transaction: 0 });
  pool.release(a.id);
  pool.release(b.id);
  s = pool.stats();
  assert.equal(s.used, 0);
  assert.equal(s.idle, 2, 'the pool keeps its recent peak open');
  assert.equal(s.max, 3);
});

test('used + idle never exceeds max', async () => {
  const pool = new ConnectionPool({ max: 4, minOpen: 10 });
  const s = pool.stats();
  assert.equal(s.used + s.idle, 4);
});

test('when every connection is held, requests wait and get the next free one', async () => {
  const pool = new ConnectionPool({ max: 2 });
  const held = [await pool.acquire('accounts', { state: 'idle' }), await pool.acquire('accounts', { state: 'idle' })];
  const waiting = pool.acquire('identity');
  assert.equal(pool.stats().pending, 1);
  pool.release(held[0].id);
  const got = await waiting;
  assert.equal(got.app, 'identity');
  assert.equal(pool.stats().pending, 0);
});

test('a connection that is never released starves everyone else (waits time out)', async () => {
  const pool = new ConnectionPool({ max: 2, waitTimeoutMs: 50 });
  await pool.acquire('accounts', { state: 'idle' });
  await pool.acquire('accounts', { state: 'idle' });
  await assert.rejects(pool.acquire('identity'), PoolWaitTimeout);
  assert.equal(pool.stats().pending, 0, 'timed-out waiter leaves the queue');
  assert.equal(pool.stats().byApp.accounts.idle, 2);
});

test('a caller that hangs up leaves the queue', async () => {
  const pool = new ConnectionPool({ max: 1 });
  await pool.acquire('accounts');
  const ac = new AbortController();
  const p = pool.acquire('identity', { signal: ac.signal });
  ac.abort();
  await assert.rejects(p);
  assert.equal(pool.stats().pending, 0);
});
