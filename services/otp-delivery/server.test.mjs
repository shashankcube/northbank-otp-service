import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { deliver } from './delivery.mjs';
import { createDeliveryServer } from './server.mjs';

const payload = { to: '+12025550123', code: '123456', carrier: 'metro' };
const accepted = { result: 'accepted', provider: 'primary', duration_ms: 350 };

async function start(t, options = {}) {
  const events = [];
  const server = createDeliveryServer({ log: event => events.push(event), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  async function send(key, body = payload, type = 'application/json') {
    const response = await fetch(url + '/v1/otp/deliveries', {
      method: 'POST',
      headers: { 'content-type': type, 'idempotency-key': key },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  return { send, url, events };
}

test('health and delivery use separate paths and share no sensitive fields', async t => {
  const { send, url, events } = await start(t);
  assert.deepEqual(await (await fetch(url + '/healthz')).json(), { status: 'ok' });
  assert.equal(events.length, 0);
  const first = await send('private-key-001');
  assert.equal(first.status, 202);
  assert.match(first.data.trace_id, /^[a-f0-9]{32}$/);
  const { code, carrier, to } = payload;
  assert.deepEqual(await send('private-key-001', { code, carrier, to }), first);
  assert.equal(events.length, 1);
  assert.equal(events[0].trace_id, first.data.trace_id);
  assert.equal(events[0].source, 'local');
  assert.equal(events[0].service, 'otp-delivery');
  const values = Object.values({ ...events[0], ...first.data });
  for (const secret of [code, to, 'private-key-001']) assert.ok(!values.includes(secret));
});

test('concurrent retries share an in-flight request even past the replay window', async t => {
  let time = 0;
  let calls = 0;
  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const { send } = await start(t, {
    now: () => time, capacity: 1, ttlMs: 100,
    dispatch: () => { calls++; started(); return pending; },
  });
  const first = send('a');
  await ready;
  time = 200;
  const retry = send('a');
  try {
    assert.equal((await send('a', { ...payload, code: '456789' })).status, 409);
    assert.equal((await send('b')).status, 503);
  } finally {
    release(accepted);
  }
  assert.deepEqual(await first, await retry);
  assert.equal(calls, 1);
  time += 100;
  assert.equal((await send('b')).status, 202);
  assert.equal(calls, 2);
});

test('invalid requests do not consume a key or reach a provider', async t => {
  const { send, events } = await start(t);
  assert.equal((await send('')).status, 400);
  assert.equal((await send('bad key')).status, 400);
  assert.equal((await send('a', '{')).status, 400);
  assert.equal((await send('a', payload, 'text/plain')).status, 415);
  assert.equal((await send('a', 'x'.repeat(4097))).status, 413);
  assert.equal((await send('a', { ...payload, code: 123456 })).status, 400);
  assert.equal((await send('a', { ...payload, to: '123' })).status, 400);
  assert.equal(events.length, 0);
  assert.equal((await send('a')).status, 202);
});

for (const [country, to] of [
  ['US', '+12025550123'],
  ['GB', '+447900123456'],
  ['IN', '+919876543210'],
]) {
  test(`rural ${country} deferred standby acceptance is replayed without another attempt`, async t => {
    let dispatches = 0;
    const { send, events } = await start(t, {
      dispatch: (input, { onEvent }) => {
        dispatches++;
        return deliver(input, { scenario: 'outage', onEvent });
      },
    });
    const body = { ...payload, to, carrier: 'rural' };
    const first = await send('rural-replay', body);
    assert.equal(first.status, 202);
    assert.equal(first.data.result, 'accepted');
    assert.equal(first.data.provider, 'standby');
    assert.match(first.data.trace_id, /^[a-f0-9]{32}$/);
    assert.equal(dispatches, 1);
    assert.deepEqual(events.map(({ provider, provider_status, provider_state, result, error, trace_id, country, carrier }) =>
      ({ provider, provider_status, provider_state, result, error, trace_id, country, carrier })), [
      { provider: 'primary', provider_status: 503, provider_state: null, result: 'unavailable',
        error: 'admission_unavailable', trace_id: first.data.trace_id, country, carrier: 'rural' },
      { provider: 'standby', provider_status: 200, provider_state: 'deferred', result: 'accepted',
        error: null, trace_id: first.data.trace_id, country, carrier: 'rural' },
    ]);
    const firstEvents = structuredClone(events);
    assert.deepEqual(await send('rural-replay', body), first);
    assert.equal(dispatches, 1);
    assert.deepEqual(events, firstEvents);
  });
}

test('provider failures are replayed without leaking exceptions or sending twice', async t => {
  let calls = 0;
  const outcomes = ['unknown', 'unavailable', 'rejected'];
  const { send } = await start(t, {
    dispatch: () => {
      const result = outcomes[calls++];
      if (!result) throw new Error('private upstream details');
      return { ...accepted, result };
    },
  });
  for (const status of [504, 503, 422, 500]) {
    const key = String(status);
    const first = await send(key);
    assert.equal(first.status, status);
    assert.deepEqual(await send(key), first);
    assert.doesNotMatch(JSON.stringify(first), /private upstream/);
  }
  assert.equal(calls, 4);
});
