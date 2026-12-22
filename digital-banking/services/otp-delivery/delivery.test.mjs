import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createTcpServer } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let dependenciesAvailable = true;
try {
  for (const name of ['@opentelemetry/api', '@opentelemetry/api-logs', '@opentelemetry/resources', '@opentelemetry/sdk-logs', '@opentelemetry/sdk-metrics', '@opentelemetry/sdk-trace-node']) require.resolve(name);
} catch {
  dependenciesAvailable = false;
}

async function freePort() {
  const server = createTcpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startService(t, entry, port, offset, extraEnv = {}) {
  const child = spawn(process.execPath, [fileURLToPath(entry)], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PORT_BASE: String(port - offset),
      SERVICE_VERSION: 'test',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(async () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await exited; } finally { clearTimeout(timer); }
  });

  const service = offset === 4 ? 'sms-provider' : 'otp-delivery';
  const lines = createInterface({ input: child.stdout });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`Service did not start: ${entry}`)), 5000);
    function finish(error) {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onExit);
      lines.off('line', onLine);
      if (error) reject(error); else resolve();
    }
    function onError(error) { finish(error); }
    function onExit() { finish(new Error(`Service exited before listening: ${entry}`)); }
    function onLine(line) {
      try {
        const log = JSON.parse(line);
        if (log.service === service && log.message === `${service} listening` && log.port === port) finish();
      } catch { /* Ignore other output. */ }
    }
    child.once('error', onError);
    child.once('exit', onExit);
    lines.on('line', onLine);
  });
  return `http://127.0.0.1:${port}`;
}

test('delivers normalized international numbers to the v2 provider', {
  timeout: 15000,
  skip: dependenciesAvailable ? false : 'Install digital-banking dependencies to run the provider integration test',
}, async t => {
  let standbyRequests = 0;
  const standby = createServer((_req, res) => {
    standbyRequests++;
    res.writeHead(503);
    res.end();
  });
  standby.listen(0, '127.0.0.1');
  await once(standby, 'listening');
  t.after(() => new Promise(resolve => { standby.closeAllConnections(); standby.close(resolve); }));
  t.after(() => assert.equal(standbyRequests, 0, 'The standby provider must not be contacted'));

  const providerPort = await freePort();
  const provider = await startService(t, new URL('../sms-provider/index.mjs', import.meta.url), providerPort, 4);
  const requests = [];
  const proxy = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      requests.push({ path: req.url, body: JSON.parse(body) });
      const response = await fetch(provider + req.url, {
        method: req.method,
        headers: { 'content-type': 'application/json' },
        body,
      });
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(await response.text());
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => { proxy.closeAllConnections(); proxy.close(resolve); }));

  const deliveryPort = await freePort();
  const delivery = await startService(t, new URL('./index.mjs', import.meta.url), deliveryPort, 3, {
    SMS_PROVIDER_URL: `http://127.0.0.1:${proxy.address().port}`,
    SANDBOX_URL: `http://127.0.0.1:${standby.address().port}`,
  });

  for (const [phone, expected] of [
    ['447700900123', '+447700900123'],
    ['00 44 7700 900124', '+447700900124'],
  ]) {
    await t.test(`sends ${phone} as ${expected}`, async () => {
      const response = await fetch(`${delivery}/deliver`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ customerId: 'test-customer', phone, code: '482913' }),
      });
      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), { status: 'sent', vendor: 'twilight-sms' });
      const request = requests.at(-1);
      assert.equal(request.path, '/v2/messages');
      assert.equal(request.body.destination.number, expected);
      assert.equal(request.body.sender_id, 'NORTHBANK');
      const inbox = await (await fetch(`${provider}/inbox/${encodeURIComponent(expected)}`)).json();
      assert.match(inbox.messages.at(-1).text, /482913/);
    });
  }
});
