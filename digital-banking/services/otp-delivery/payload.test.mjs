import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSmsRequest, SENDER_ID } from './payload.mjs';

test('builds a gateway request carrying the code', () => {
  const req = buildSmsRequest({ phone: '+14155550123', code: '482913' });
  assert.equal(req.path, '/v1/sms');
  assert.equal(req.body.to, '+14155550123');
  assert.equal(req.body.from, SENDER_ID);
  assert.match(req.body.text, /482913/);
});
