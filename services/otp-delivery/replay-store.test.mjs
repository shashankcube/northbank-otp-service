import assert from 'node:assert/strict';
import test from 'node:test';
import { ReplayStore } from './replay-store.mjs';

test('reservations are unique and the replay window starts at completion', () => {
  const store = new ReplayStore(1, 300_000);
  const entry = store.reserve('a', 'payload');
  assert.ok(entry);
  assert.equal(store.reserve('a', 'other'), undefined);
  assert.equal(store.get('a', 600_000), entry);
  assert.equal(store.reserve('b', 'payload'), undefined);
  store.complete('a', 600_000);
  assert.equal(store.get('a', 899_999), entry);
  assert.equal(store.get('a', 900_000), undefined);
  assert.ok(store.reserve('b', 'payload'));
});

test('short retention preserves distinct millisecond deadlines', () => {
  const store = new ReplayStore(2, 500);
  store.reserve('a', 'first');
  const second = store.reserve('b', 'second');
  store.complete('a', 17);
  store.complete('b', 18);
  assert.ok(store.get('a', 516));
  assert.equal(store.get('a', 517), undefined);
  assert.equal(store.get('b', 517), second);
  assert.equal(store.get('b', 518), undefined);
});

test('a sweep never removes a later deadline in the same minute', () => {
  const store = new ReplayStore(2, 300_000);
  store.reserve('due', 'first');
  store.complete('due', 240_000);
  const live = store.reserve('live', 'second');
  store.complete('live', 299_000);

  assert.equal(store.reserve('extra', 'third'), undefined);
  assert.equal(store.get('due', 540_000), undefined);
  assert.equal(store.get('live', 540_000), live);
  assert.equal(store.reserve('extra', 'third')?.fingerprint, 'third');
  assert.equal(store.get('live', 598_999), live);
  assert.equal(store.get('live', 599_000), undefined);
});

test('dropping a key removes its old expiry before the next reservation', () => {
  const store = new ReplayStore(1, 300_000);
  store.reserve('a', 'first');
  store.complete('a', 0);
  store.delete('a');
  const next = store.reserve('a', 'next');
  store.complete('a', 120_000);
  assert.equal(store.get('a', 300_000), next);
  assert.equal(store.get('a', 420_000), undefined);
});

test('out-of-order deadlines and deleted entries keep the expiry index accurate', () => {
  const store = new ReplayStore(4, 300_000);
  const late = store.reserve('late', 'late');
  store.complete('late', 59_000);
  store.reserve('middle', 'middle');
  store.complete('middle', 30_000);
  store.reserve('early', 'early');
  store.complete('early', 1_000);
  store.delete('middle');
  const replacement = store.reserve('middle', 'replacement');
  store.complete('middle', 45_000);

  assert.equal(store.get('missing', 301_000), undefined);
  assert.ok(store.reserve('new', 'new'));
  assert.equal(store.get('middle', 330_000), replacement);
  assert.equal(store.get('late', 358_999), late);
  assert.equal(store.get('middle', 358_999), undefined);
  assert.equal(store.get('late', 359_000), undefined);
});

test('a burst releases capacity in batches and an expired tail key can be reused immediately', () => {
  const store = new ReplayStore(256, 300_000);
  for (let i = 0; i < 256; i++) {
    store.reserve(i, 'old');
    store.complete(i, 0);
  }
  assert.equal(store.reserve('extra', 'new'), undefined);
  assert.equal(store.get(255, 300_000), undefined);
  const current = store.reserve(255, 'new');
  assert.ok(current);
  for (let i = 0; i < 255; i++) {
    assert.equal(store.get(i, 300_000), undefined);
    assert.ok(store.reserve(i, 'new'));
  }
  assert.equal(store.get(255, 300_000), current);
  assert.equal(store.reserve('extra', 'new'), undefined);
});
