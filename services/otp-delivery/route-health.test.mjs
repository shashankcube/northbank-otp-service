import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { deliver } from './delivery.mjs';

function traffic() {
  let time = 0;
  const events = [];
  return {
    events,
    advance(ms) { time += ms; },
    send(scenario = 'normal', carrier = 'metro', to = '+12025550123', onEvent = event => events.push(event)) {
      const traceId = randomBytes(16).toString('hex');
      return deliver({
        to, code: '010203', reference: traceId, traceId, carrier,
      }, { scenario, now: () => time, onEvent });
    },
  };
}

async function trip(send) {
  for (let i = 0; i < 3; i++) {
    const receipt = await send('unavailable');
    assert.equal(receipt.provider, 'standby');
    assert.equal(receipt.error, 'admission_unavailable');
  }
}

test('three exhausted routes suspend submissions for thirty seconds', async () => {
  const { send, advance, events } = traffic();
  await trip(send);
  advance(29_999);
  assert.deepEqual(await send(), {
    result: 'unavailable', provider: 'primary', duration_ms: 0, error: 'circuit_open',
  });
  assert.equal(events.length, 7);
  assert.equal(events.at(-1).provider_status, null);
  assert.equal(events.at(-1).duration_ms, 0);
  assert.equal(events.at(-1).error, 'circuit_open');
  assert.equal((await send('normal', 'rural')).result, 'accepted');
  advance(1);
  assert.equal((await send()).result, 'accepted');
});

test('an open route does not suspend the same carrier in other markets', async () => {
  const { send, advance, events } = traffic();
  await trip(send);
  for (const [to, country, sender] of [
    ['+447700900123', 'GB', 'NorthbankGB'],
    ['+910000000001', 'IN', 'NBANKS'],
  ]) {
    assert.equal((await send('normal', 'metro', to)).result, 'accepted');
    assert.equal(events.at(-1).country, country);
    assert.equal(events.at(-1).sender_id, sender);
    assert.equal(events.at(-1).provider_status, 202);
  }
  assert.equal((await send('normal', 'rural')).result, 'accepted');
  assert.equal((await send()).error, 'circuit_open');
  advance(30_000);
  assert.equal((await send()).result, 'accepted');
});

test('another market cannot clear a route failure streak', async () => {
  const { send, advance } = traffic();
  const gb = '+447700900123';
  assert.equal((await send('unavailable', 'metro', gb)).error, 'admission_unavailable');
  assert.equal((await send('unavailable', 'metro', gb)).error, 'admission_unavailable');
  assert.equal((await send()).result, 'accepted');
  assert.equal((await send('unavailable', 'metro', gb)).error, 'admission_unavailable');
  assert.equal((await send('normal', 'metro', gb)).error, 'circuit_open');
  assert.equal((await send()).result, 'accepted');
  advance(30_000);
  assert.equal((await send('normal', 'metro', gb)).result, 'accepted');
});

test('standby acceptance interrupts the failure streak', async () => {
  const { send } = traffic();
  await send('unavailable');
  await send('unavailable');
  assert.equal((await send('outage')).result, 'accepted');
  await send('unavailable');
  assert.equal((await send()).result, 'accepted');
});

test('an interrupted delivery does not erase a failure streak', async () => {
  const { send, advance } = traffic();
  const to = '+12025550123';
  await send('unavailable');
  await send('unavailable');
  await assert.rejects(send('unavailable', 'metro', to, () => { throw new Error('log failed'); }), /log failed/);
  assert.equal((await send('unavailable')).error, 'admission_unavailable');
  assert.equal((await send()).error, 'circuit_open');
  advance(30_000);
  assert.equal((await send()).result, 'accepted');
});

test('an interrupted recovery probe starts a fresh cooldown', async () => {
  const { send, advance } = traffic();
  await trip(send);
  advance(30_000);
  await assert.rejects(
    send('unavailable', 'metro', '+12025550123', () => { throw new Error('log failed'); }),
    /log failed/,
  );
  assert.equal((await send()).error, 'circuit_open');
  advance(29_999);
  assert.equal((await send()).error, 'circuit_open');
  advance(1);
  assert.equal((await send()).result, 'accepted');
});

test('only one probe runs and a failed probe starts a fresh cooldown', async () => {
  const { send, advance } = traffic();
  await trip(send);
  advance(30_000);
  const [probe, concurrent] = await Promise.all([send('unavailable'), send()]);
  assert.equal(probe.error, 'admission_unavailable');
  assert.equal(concurrent.error, 'circuit_open');
  advance(29_999);
  assert.equal((await send()).error, 'circuit_open');
  advance(1);
  assert.equal((await send()).result, 'accepted');
  assert.equal((await send()).result, 'accepted');
});
