import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createDeliveryServer } from '../services/otp-delivery/server.mjs';
import { deliver } from '../services/otp-delivery/delivery.mjs';

for (const scenario of ['normal', 'outage']) {
  const events = [];
  let dispatches = 0;
  const server = createDeliveryServer({
    log: e => events.push(e),
    dispatch: (input, options) => {
      dispatches++;
      return deliver(input, { ...options, scenario });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/v1/otp/deliveries';
    for (const [market, to] of Object.entries({US: '+12025550123', GB: '+447700900123', IN: '+910000000001'})) {
      for (const carrier of ['metro', 'rural']) {
        const key = [scenario, market, carrier].join('-');
        const send = async () => {
          const res = await fetch(url, {
            method: 'POST',
            headers: {'content-type': 'application/json', 'idempotency-key': key},
            body: JSON.stringify({to, carrier, code: '013579'})
          });
          assert.equal(res.status, 202, key);
          return res.json();
        };
        const before = dispatches;
        events.length = 0;
        const first = await send();
        assert.equal(first.result, 'accepted');
        assert.equal(first.provider, scenario === 'normal' ? 'primary' : 'standby');
        assert.ok(first.trace_id);
        assert.deepEqual(events.map(e => e.provider_status), scenario === 'normal' ? [202] : [503, 200]);
        const snapshot = structuredClone(events);
        assert.deepEqual(await send(), first);
        assert.equal(dispatches, before + 1);
        assert.deepEqual(events, snapshot);
        console.log(key, 'OK');
      }
    }
  } finally {
    server.close();
  }
}
