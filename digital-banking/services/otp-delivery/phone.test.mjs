import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toE164, countryOf, maskPhone } from './phone.mjs';

test('toE164 adds the plus and strips formatting', () => {
  assert.equal(toE164('+14155550123'), '+14155550123');
  assert.equal(toE164('447700900123'), '+447700900123');
  assert.equal(toE164('0091 98123-45678'), '+919812345678');
  assert.equal(toE164('+1 (415) 555-0123'), '+14155550123');
});

test('countryOf recognises stored formats', () => {
  assert.equal(countryOf('+14155550123'), 'US');
  assert.equal(countryOf('447700900123'), 'GB');
  assert.equal(countryOf('919812345678'), 'IN');
  assert.equal(countryOf('99999'), 'unknown');
});

test('maskPhone keeps prefix and last two digits', () => {
  assert.equal(maskPhone('+447700900123'), '+44770*****23');
});
