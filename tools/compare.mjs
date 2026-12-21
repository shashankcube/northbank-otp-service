import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const read = path => readFileSync(path, 'utf8');
const series = ['retries', 'regional', 'handoff', 'reconciliation', 'clients'];

export function parse(text) {
  const rows = text.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 12, 'Incomplete capture');
  const first = rows[0];
  assert.match(first.version, /^[a-f0-9]{40}$/);
  assert.ok(series.includes(first.workload));
  for (const [i, row] of rows.entries()) {
    assert.equal(row.source, 'replay');
    assert.equal(row.service, 'otp-delivery');
    assert.equal(row.seq, i + 1, 'Sequence gap or duplicate');
    assert.equal(row.version, first.version, 'Mixed revisions');
    assert.equal(row.workload, first.workload);
    assert.ok(Array.isArray(row.attempts));
    assert.ok(['accepted', 'unknown', 'unavailable', 'refused', 'rejected'].includes(row.result));
    if (row.result !== 'refused') assert.match(row.trace_id, /^[a-f0-9]{32}$/);
  }
  return rows;
}

// Map a trace back to its first request within a capture. Its raw ID changes
// on each run, but an idempotent retry should reuse the same earlier receipt.
function outcomes(rows) {
  const first = new Map();
  return rows.map(row => {
    if (row.trace_id && !first.has(row.trace_id)) first.set(row.trace_id, row.seq);
    return {
      result: row.result, error: row.error, http: row.http_status,
      first_seen: first.get(row.trace_id),
      attempts: row.attempts.map(a => [a.provider, a.status]),
    };
  });
}

export function compare(control, candidate) {
  const before = outcomes(control);
  const after = outcomes(candidate);
  const changed = [];
  for (const [i, row] of candidate.entries()) {
    for (const key of ['workload', 'seq', 'at_ms', 'country', 'carrier', 'scenario', 'request_group',
      'content_type', 'client', 'reference_format', 'input_bytes']) {
      assert.equal(row[key], control[i][key], 'Input mismatch at ' + row.seq + ' on ' + key);
    }
    if (JSON.stringify(before[i]) !== JSON.stringify(after[i])) {
      changed.push({ seq: row.seq, before: before[i], after: after[i] });
    }
  }
  return { workload: control[0].workload, control: control[0].version,
    candidate: candidate[0].version, changed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (files.length !== 0 && files.length !== 2) throw new Error('Pass two NDJSON paths or no arguments.');
  const pairs = files.length ? [files.map(file => resolve(file))]
    : series.map(key => ['control', 'candidate'].map(label =>
      new URL(`../logs/${key}/${label}.ndjson`, import.meta.url)));
  for (const [base, head] of pairs) {
    const result = compare(parse(read(base)), parse(read(head)));
    console.log(JSON.stringify(result));
  }
}
