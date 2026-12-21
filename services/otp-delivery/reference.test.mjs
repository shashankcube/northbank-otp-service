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

test('long alphanumeric references are accepted and stay out of events', async () => {
  const reference = 'a'.repeat(96);
  const events = [];
  const receipt = await deliver({
    reference, traceId: 'a'.repeat(32), carrier: 'metro', code: '001234', to: '+12025550123',
  }, { onEvent: event => events.push(event) });
  assert.equal(receipt.result, 'accepted');
  assert.equal(JSON.stringify(events).includes(encodeReference(reference)), false);
});
