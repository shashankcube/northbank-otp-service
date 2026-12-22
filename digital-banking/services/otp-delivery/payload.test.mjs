import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSmsRequest, SENDER_ID } from './payload.mjs';

test('builds a v2 messages request carrying the code', () => {
  const req = buildSmsRequest({ phone: '+14155550123', code: '482913', reference: 'cust-1' });
  assert.equal(req.path, '/v2/messages');
  assert.equal(req.body.destination.number, '+14155550123');
  assert.equal(req.body.sender_id, SENDER_ID);
  assert.equal(req.body.message.type, 'otp');
  assert.equal(req.body.client_reference, 'cust-1');
  assert.match(req.body.message.text, /482913/);
});

test('strips formatting characters from the destination', () => {
  const req = buildSmsRequest({ phone: '+1 (415) 555-0123', code: '482913' });
  assert.equal(req.body.destination.number, '+14155550123');
});

test('normalizes stored international destinations in the v2 payload', () => {
  for (const [phone, expected] of [
    ['447700900123', '+447700900123'],
    ['00 44 7700 900123', '+447700900123'],
    ['0091 98123-45678', '+919812345678'],
  ]) {
    const req = buildSmsRequest({ phone, code: '482913' });
    assert.equal(req.destination, expected);
    assert.equal(req.body.destination.number, expected);
  }
});
