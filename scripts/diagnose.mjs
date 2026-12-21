import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const markets = ['GB', 'IN', 'US'];
const carriers = ['metro', 'rural'];

// A sample contains one terminal submission per trace. Refuse partial captures
// instead of comparing different traffic mixes or counting retries as new sends.
export function summarize(input) {
  const rows = input.trim().split('\n').map(line => JSON.parse(line));
  const version = rows[0]?.version;
  const traces = new Set();
  const groups = new Map();
  const totals = new Map();
  const errors = new Map();
  for (const row of rows) {
    if (row?.service !== 'otp-delivery' || row.source !== 'replay'
      || !/^[0-9a-f]{40}$/.test(version) || version !== row.version
      || !markets.includes(row.country) || !carriers.includes(row.carrier)
      || !/^[0-9a-f]{32}$/.test(row.trace_id) || traces.has(row.trace_id)
      || !Number.isFinite(row.duration_ms) || row.duration_ms < 0
      || !['accepted', 'rejected', 'unknown', 'unavailable'].includes(row.result)
      || (row.result === 'accepted' ? row.error !== null : !/^[a-z_]{1,60}$/.test(row.error ?? ''))) {
      throw new Error('Invalid or mixed capture. Regenerate the sample.');
    }
    traces.add(row.trace_id);
    const key = row.country + '/' + row.carrier;
    const group = groups.get(key) ?? { attempts: 0, accepted: 0, durations: [] };
    group.attempts++;
    group.durations.push(row.duration_ms);
    groups.set(key, group);
    totals.set(row.result, (totals.get(row.result) ?? 0) + 1);
    if (row.result === 'accepted') group.accepted++;
    else errors.set(row.error, (errors.get(row.error) ?? 0) + 1);
  }
  if (groups.size !== markets.length * carriers.length
      || [...groups.values()].some(g => g.attempts !== 4)) {
    throw new Error('Incomplete or unbalanced capture. Expected four requests per route.');
  }
  const routes = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([route, group]) => ({
    route,
    accepted: group.accepted,
    attempts: group.attempts,
    max_ms: Math.max(...group.durations),
  }));
  return { version, attempts: rows.length, results: Object.fromEntries(totals),
    errors: Object.fromEntries(errors), routes };
}

export function compare(control, candidate) {
  if (candidate.version === control.version) throw new Error('Expected distinct revisions.');
  return candidate.routes.map((route, i) => ({
    ...route, change_pp: 100 * (route.accepted - control.routes[i].accepted) / route.attempts,
  })).filter(r => r.change_pp !== 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  const samples = files.length
    ? files.map(name => summarize(readFileSync(name, 'utf8')))
    : ['control', 'blue', 'green'].map(label => summarize(execFileSync(
        'git', ['show', `origin/observability:logs/${label}.ndjson`], { encoding: 'utf8' })));
  for (const [i, sample] of samples.entries()) {
    const report = { ...sample };
    if (i > 0) report.routes = compare(samples[0], sample);
    console.log(JSON.stringify(report, null, 2));
  }
}
