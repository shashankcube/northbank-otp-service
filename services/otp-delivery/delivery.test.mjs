import assert from 'node:assert/strict';
import test from 'node:test';
import { deliver } from './delivery.mjs';
import { providerState } from './providers.mjs';

const request = {
  to: '+447700900123',
  carrier: 'metro',
  reference: 'login-742a01',
  code: '013579',
  traceId: 'b155ca61caf04d68a8531960a113a558',
};

async function observe(changes = {}, scenario = 'normal') {
  const events = [];
  const receipt = await deliver({ ...request, ...changes }, {
    scenario,
    onEvent: event => events.push(event),
  });
  return { receipt, events };
}

for (const [country, to, sender] of [
  ['GB', '+447700900123', 'NorthbankGB'],
  ['US', '+12025550123', '74236'],
  ['IN', '+910000000001', 'NBANKS'],
]) {
  test(`${country} uses the local registered sender`, async () => {
    const { receipt, events } = await observe({ to });
    assert.equal(receipt.result, 'accepted');
    assert.equal(events.length, 1);
    assert.equal(events[0].country, country);
    assert.equal(events[0].sender_id, sender);
    assert.equal(events[0].provider_status, 202);
    assert.equal(events[0].provider_state, 'queued');
    assert.equal(events[0].duration_ms, receipt.duration_ms);
  });
}

test('a slower rural route still receives a primary acknowledgement', async () => {
  const { receipt, events } = await observe({ carrier: 'rural', to: '+12025550123' });
  assert.equal(receipt.result, 'accepted');
  assert.equal(receipt.provider, 'primary');
  assert.ok(receipt.duration_ms >= 1000 && receipt.duration_ms <= 1200);
  assert.equal(events.length, 1);
});

test('a refused admission tries standby once and accounts for both attempts', async () => {
  const { receipt, events } = await observe({}, 'outage');
  assert.deepEqual(events.map(e => [e.provider, e.provider_status, e.level]), [
    ['primary', 503, 'warn'],
    ['standby', 200, 'info'],
  ]);
  assert.equal(receipt.provider, 'standby');
  assert.equal(receipt.result, 'accepted');
  assert.deepEqual(events.map(e => e.provider_state), [null, 'accepted']);
  assert.equal(receipt.duration_ms, events[0].duration_ms + events[1].duration_ms);
  assert.ok(events.every(e => e.trace_id === request.traceId));
  assert.notEqual(events[0].span_id, events[1].span_id);
});

test('standby reports a deferred handoff on the rural carrier', async () => {
  const { events } = await observe({ carrier: 'rural' }, 'outage');
  assert.equal(events.length, 2);
  assert.equal(events[1].provider, 'standby');
  assert.equal(events[1].provider_status, 200);
  assert.equal(events[1].provider_state, 'deferred');
});

test('deferred standby handoffs are accepted after primary admission refusal', async () => {
  for (const to of ['+12025550123', '+447700900123', '+910000000001']) {
    const { receipt, events } = await observe({ to, carrier: 'rural' }, 'outage');
    assert.deepEqual(events.map(e => [e.provider, e.provider_status, e.provider_state, e.result]), [
      ['primary', 503, null, 'unavailable'],
      ['standby', 200, 'deferred', 'accepted'],
    ]);
    assert.equal(events[1].level, 'info');
    assert.equal(events[1].error, null);
    assert.equal(receipt.result, 'accepted');
    assert.equal(receipt.provider, 'standby');
    assert.equal(receipt.error, undefined);
    assert.equal(receipt.duration_ms, events[0].duration_ms + events[1].duration_ms);
  }
});

test('receipt codes are normalized without exposing provider diagnostics', () => {
  assert.equal(providerState('primary', { body: { message: { state: ' QUEUED ' } } }), 'queued');
  assert.equal(providerState('standby', { body: { status: 'Accepted' } }), 'accepted');
  assert.equal(providerState('standby', { body: { status: request.to } }), null);
  assert.equal(providerState('standby', { body: { status: { details: request.code } } }), null);
  assert.equal(providerState('primary', { status: 202 }), null);
});

test('two unavailable gateways terminate the attempt chain', async () => {
  const { receipt, events } = await observe({}, 'unavailable');
  assert.equal(receipt.result, 'unavailable');
  assert.equal(events.length, 2);
  assert.equal(events[1].level, 'error');
});

test('a timeout leaves acceptance unknown and prevents a duplicate submission', async () => {
  const { receipt, events } = await observe({}, 'timeout');
  assert.equal(receipt.result, 'unknown');
  assert.equal(receipt.error, 'provider_timeout');
  assert.equal(events.length, 1);
  assert.equal(events[0].provider_status, null);
  assert.equal(events[0].provider_state, null);
});

test('a blocked destination is terminal', async () => {
  const { receipt, events } = await observe({}, 'rejected');
  assert.equal(receipt.result, 'rejected');
  assert.equal(events.length, 1);
  assert.equal(events[0].provider_status, 403);
});

test('the receipt and attempt events exclude the destination, OTP and reference', async () => {
  for (const scenario of ['normal', 'outage', 'unavailable', 'timeout', 'rejected']) {
    const output = JSON.stringify(await observe({}, scenario));
    for (const value of [request.to, request.code, request.reference]) {
      assert.ok(!output.includes(value));
    }
  }
});

test('invalid requests fail before any provider is contacted', async () => {
  let attempts = 0;
  for (const change of [
    { to: '07700900123' }, { to: '+337700900123' }, { code: 123456 },
    { code: '12345' }, { reference: 'x'.repeat(97) }, { traceId: '0'.repeat(32) },
    { carrier: 'unsupported' },
  ]) {
    await assert.rejects(deliver({ ...request, ...change }, {
      onEvent: () => attempts++,
    }), TypeError);
  }
  assert.equal(attempts, 0);
});
