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
