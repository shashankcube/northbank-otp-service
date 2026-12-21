import assert from 'node:assert/strict';
import test from 'node:test';
import { summarize, compare } from './diagnose.mjs';

function capture(version) {
  return Array.from({ length: 24 }, (_, i) => ({
    source: 'replay', service: 'otp-delivery', version: version.repeat(40),
    country: ['US', 'GB', 'IN'][i % 3], carrier: i % 2 ? 'metro' : 'rural',
    trace_id: (i + 1).toString(16).padStart(32, '0'), duration_ms: 100 + i,
    result: 'accepted', error: null,
  }));
}
const encode = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

test('compares route acceptance independently of line order', () => {
  const control = summarize(encode(capture('a')));
  const rows = capture('b');
  rows[1].result = 'unknown';
  rows[1].error = 'transport_error';
  const candidate = summarize(encode(rows.reverse()));
  assert.deepEqual(candidate.errors, { transport_error: 1 });
  assert.deepEqual(compare(control, candidate), [
    { route: 'GB/metro', accepted: 3, attempts: 4, max_ms: 119, change_pp: -25 },
  ]);
  assert.throws(() => compare(control, control), /distinct/);
});

test('refuses incomplete, repeated, mixed and malformed samples', () => {
  const rows = capture('c');
  assert.throws(() => summarize(encode(rows.slice(1))), /Incomplete/);
  assert.throws(() => summarize(encode([...rows, rows[0]])), /Invalid/);
  for (const changes of [{ version: 'd'.repeat(40) }, { result: 'unknown' }, { duration_ms: -1 }]) {
    assert.throws(() => summarize(encode([{ ...rows[0], ...changes }, ...rows.slice(1)])), /Invalid/);
  }
});
