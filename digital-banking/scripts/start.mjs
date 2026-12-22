// Run the service processes together on loopback, isolated from host integrations.
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { START_ORDER, url } from '../lib/config.mjs';

const children = new Set();
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => {
    for (const child of children) child.kill('SIGKILL');
  }, 4000).unref();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop(0));

async function ready(service) {
  try {
    const response = await fetch(url(service) + '/health', { signal: AbortSignal.timeout(1000) });
    const body = await response.json();
    return response.ok && body.service === service && body.status === 'ok';
  } catch { return false; }
}

for (const service of START_ORDER) {
  const child = spawn(process.execPath, ['services/' + service + '/index.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: { PATH: process.env.PATH, PORT_BASE: process.env.PORT_BASE || '7100' },
    stdio: 'inherit',
  });
  children.add(child);
  child.once('error', () => stop(1));
  child.once('exit', () => {
    children.delete(child);
    if (!stopping) {
      console.error(service + ' exited unexpectedly. Check that the ports are available.');
      stop(1);
    }
  });
}
let pending = START_ORDER;
for (let attempt = 0; !stopping && pending.length && attempt < 100; attempt++) {
  await delay(300);
  const status = await Promise.all(pending.map(ready));
  pending = pending.filter((_, i) => !status[i]);
}
if (!stopping && pending.length) {
  console.error('Health check failed for ' + pending.join(', '));
  stop(1);
} else if (!stopping) {
  console.log('All ' + START_ORDER.length + ' services ready at ' + url('api-gateway'));
}
