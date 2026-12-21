import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { deliver } from '../services/otp-delivery/delivery.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (git('status', '--porcelain', '--', 'services', 'scripts')) {
  throw new Error('Commit service and script changes before attributing events to a revision.');
}
const version = git('rev-parse', 'HEAD');
const targets = ['+12025550123', '+447700900123', '+910000000001'];

// Stable references keep the latency distribution identical across revisions.
// A fresh trace identifies each submission, including a repeat of the same run.
for (let round = 0; round < 4; round++) {
  for (const [market, to] of targets.entries()) {
    for (const carrier of ['metro', 'rural']) {
      const request = {
        to, code: '013579', carrier, reference: `sample-${market}-${carrier}-${round}`,
        traceId: randomBytes(16).toString('hex'),
      };
      await deliver(request, {
        onEvent: event => console.log(JSON.stringify({
          timestamp: new Date().toISOString(), source: 'replay',
          service: 'otp-delivery', version, ...event,
        })),
      });
    }
  }
}
