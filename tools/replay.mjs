import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [workload, checkout] = process.argv.slice(2);
if (!checkout) throw new Error('Supply a workload and a clean service checkout.');
const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
if (git('status', '--porcelain', '--', 'services')) throw new Error('Commit service changes before replay.');
const version = git('rev-parse', 'HEAD');
const moduleURL = name => pathToFileURL(resolve(checkout, 'services/otp-delivery', name));
const { deliver } = await import(moduleURL('delivery.mjs'));
const numbers = { US: '+12025550123', GB: '+447700900123', IN: '+910000000001' };
const captured = new Date().toISOString();
let sequence = 0;

// One line per client operation, including cache hits and pre-dispatch errors.
// The attempt list distinguishes gateway acceptance from client-visible status.
function record(context, trace, receipt, events) {
  const attempts = events.map(e => ({
    provider: e.provider, status: e.provider_status, elapsed_ms: e.duration_ms,
    ...(e.provider_state && { state: e.provider_state }),
    ...(e.wire_reference_bytes && { wire_reference_bytes: e.wire_reference_bytes }),
    ...(e.error && { error: e.error }),
  }));
  console.log(JSON.stringify({
    source: 'replay', service: 'otp-delivery', captured_at: captured, version,
    workload, seq: ++sequence, ...context, trace_id: trace,
    result: receipt.result ?? 'refused', error: receipt.error ?? null, attempts,
  }));
}

async function submit(country, carrier, scenario, at, ref, tags = {}) {
  const events = [];
  const traceId = randomBytes(16).toString('hex');
  const receipt = await deliver({
    to: numbers[country], code: '013579', carrier, reference: ref, traceId,
  }, { scenario, now: () => at, onEvent: e => events.push(e) });
  record({ at_ms: at, country, carrier, scenario, ...tags }, traceId, receipt, events);
}

async function httpReplay(run) {
  const { createDeliveryServer } = await import(moduleURL('server.mjs'));
  let clock = 0;
  const events = [];
  const server = createDeliveryServer({ now: () => clock, log: event => events.push(event) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/v1/otp/deliveries';
    await run(async (at, requestGroup, media, tags = {}) => {
      clock = at;
      const response = await fetch(url, {
        method: 'POST', redirect: 'error',
        headers: { 'idempotency-key': 'request-' + requestGroup, 'content-type': media },
        body: JSON.stringify({ to: numbers.US, carrier: 'metro', code: '013579' }),
      });
      const receipt = await response.json();
      record({
        at_ms: at, country: 'US', carrier: 'metro', request_group: requestGroup,
        content_type: media, http_status: response.status, ...tags,
      }, receipt.trace_id ?? null, receipt, events.splice(0));
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const runs = {
  async retries() {
    await httpReplay(async post => {
      // Independent requests complete at different offsets within the same minute.
      const schedule = [[240000, 1], [265000, 2], [290000, 3], [299000, 4],
        [305000, 4], [539999, 4], [541000, 4], [542000, 3],
        [543000, 2], [544000, 1], [601000, 5], [606000, 5]];
      for (const [time, group] of schedule) await post(time, group, 'application/json');
    });
  },
  async regional() {
    const schedule = [
      [0, 'GB'], [500, 'IN'], [1000, 'US', 'unavailable'],
      [2000, 'US', 'unavailable'], [3000, 'US', 'unavailable'],
      [4000, 'GB'], [4800, 'IN'], [5100, 'GB', 'normal', 'rural'],
      [6500, 'IN', 'normal', 'rural'], [33001, 'US'], [34000, 'GB'], [35000, 'IN'],
    ];
    for (const [time, market, mode = 'normal', carrier = 'metro'] of schedule) {
      await submit(market, carrier, mode, time, 'regional-' + time);
    }
  },
  async handoff() {
    for (const mode of ['normal', 'outage']) {
      for (const market of Object.keys(numbers)) {
        for (const carrier of ['metro', 'rural']) {
          await submit(market, carrier, mode, sequence * 1500, 'handoff-' + sequence);
        }
      }
    }
  },
  async reconciliation() {
    for (const market of Object.keys(numbers)) {
      for (const [kind, prefix, length] of [
        ['legacy', 'auth-', 64], ['scoped', 'auth:login.', 22],
        ['scoped', 'auth:login.', 31], ['scoped', 'auth:login.', 64],
      ]) {
        const ref = prefix + String(sequence).padStart(length - prefix.length, '0');
        await submit(market, 'metro', 'normal', sequence * 500, ref,
          { reference_format: kind, input_bytes: Buffer.byteLength(ref) });
      }
    }
  },
  async clients() {
    await httpReplay(async post => {
      for (const [client, media] of [
        ['web', 'application/json'], ['mobile-a', 'application/json; charset=UTF-8'],
        ['worker', 'application/json; charset=utf-8'], ['mobile-b', 'application/json; charset="Utf-8"'],
      ]) {
        for (let n = 0; n < 3; n++) await post(sequence * 500, sequence + 1, media, { client });
      }
    });
  },
};

if (!Object.hasOwn(runs, workload)) throw new Error('Unknown workload.');
await runs[workload]();
