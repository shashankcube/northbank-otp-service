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

for (const phone of ['447700900123', '00447700900123', '00 44 (7700) 900-123']) {
  test(`normalizes stored destination ${phone} for v2`, () => {
    const req = buildSmsRequest({ phone, code: '482913', reference: 'cust-1' });
    assert.equal(req.path, '/v2/messages');
    assert.equal(req.destination, '+447700900123');
    assert.equal(req.body.destination.number, '+447700900123');
    assert.equal(req.body.message.type, 'otp');
    assert.equal(req.body.client_reference, 'cust-1');
  });
}
