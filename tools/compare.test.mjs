import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { compare, parse } from './compare.mjs';

const load = () => parse(readFileSync(new URL('../logs/retries/control.ndjson', import.meta.url), 'utf8'));
const encode = rows => rows.map(row => JSON.stringify(row)).join('\n');

test('trace identity is local to each run but request grouping is stable', () => {
  const left = load();
  const right = load();
  for (const row of right) row.trace_id = [...row.trace_id].reverse().join('');
  assert.equal(compare(left, right).changed.length, 0);
  const index = right.findIndex(r => r.attempts.length === 0);
  right[index].trace_id = 'a'.repeat(32);
  assert.deepEqual(compare(left, right).changed.map(c => c.seq), [index + 1]);
});

test('compare the attempt chain even when HTTP and delivery outcomes are unchanged', () => {
  const right = load();
  right[0].attempts.push(right[0].attempts[0]);
  assert.deepEqual(compare(load(), right).changed.map(c => c.seq), [1]);
});

test('a mixed run, missing record or changed input invalidates the comparison', () => {
  const rows = load();
  assert.throws(() => parse(encode(rows.slice(1))), /Incomplete/);
  rows[1].version = 'f'.repeat(40);
  assert.throws(() => parse(encode(rows)), /Mixed revisions/);
  rows[0].at_ms++;
  assert.throws(() => compare(load(), rows), /Input mismatch/);
});
