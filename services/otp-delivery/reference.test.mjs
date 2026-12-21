import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeReference } from './reference.mjs';
import { deliver } from './delivery.mjs';

test('short punctuation escapes remain distinguishable', () => {
  assert.equal(encodeReference('session:2.5'), 'session_c2_d5');
  assert.notEqual(encodeReference('session:2.5'), encodeReference('session.2:5'));
  assert.equal(encodeReference('x'.repeat(32)), 'x'.repeat(32));
});

test('sends with a common prefix keep distinct, repeatable export keys', () => {
  const prefix = 'verification-'.repeat(5);
  const a = encodeReference(prefix + 'april');
  const b = encodeReference(prefix + 'may');
  assert.notEqual(a, b);
  assert.equal(a, encodeReference(prefix + 'april'));
  assert.equal(Buffer.byteLength(a), 32);
  assert.ok(a.startsWith('verification-'));
});

test('escaped references fit the wire limit without losing distinct suffixes', () => {
  const references = [
    'a'.repeat(29) + ':_',
    'a:'.repeat(32),
    '_'.repeat(96),
    ':'.repeat(10) + 'a'.repeat(40),
  ];
  for (const reference of references) {
    const encoded = encodeReference(reference);
    assert.ok(Buffer.byteLength(encoded) <= 32);
    assert.equal(encoded, encodeReference(reference));
    assert.match(encoded, /-[0-9a-f]{12}$/);
    assert.doesNotMatch(encoded.split('-').at(-2) ?? '', /_$/);
  }
  const prefix = 'scope:'.repeat(8);
  assert.notEqual(encodeReference(prefix + 'a'), encodeReference(prefix + 'b'));
  assert.equal(encodeReference('a'.repeat(30) + ':'), 'a'.repeat(30) + '_c');
});

test('scoped references are accepted and remain out of events', async () => {
  for (const reference of ['a'.repeat(29) + ':_', 'a:'.repeat(32)]) {
    for (const to of ['+12025550123', '+447700900123', '+910000000001']) {
      const events = [];
      const receipt = await deliver({
        reference, traceId: 'a'.repeat(32), carrier: 'metro', code: '001234', to,
      }, { onEvent: event => events.push(event) });
      assert.equal(receipt.result, 'accepted');
      assert.equal(events.length, 1);
      assert.equal(JSON.stringify(events).includes(reference), false);
      assert.equal(JSON.stringify(events).includes(encodeReference(reference)), false);
    }
  }
});

test('long alphanumeric references are accepted and stay out of events', async () => {
  const reference = 'a'.repeat(96);
  const events = [];
  const receipt = await deliver({
    reference, traceId: 'a'.repeat(32), carrier: 'metro', code: '001234', to: '+12025550123',
  }, { onEvent: event => events.push(event) });
  assert.equal(receipt.result, 'accepted');
  assert.equal(JSON.stringify(events).includes(encodeReference(reference)), false);
});
