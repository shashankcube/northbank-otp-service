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
