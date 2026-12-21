import assert from 'node:assert/strict';
import test from 'node:test';
import { deliver } from './delivery.mjs';

test('India primary outage uses the registered standby sender', async () => {
  for (const carrier of ['metro', 'rural']) {
    const events = [];
    const receipt = await deliver({
      to: '+910000000001',
      carrier,
      reference: 'india-outage-test',
      code: '013579',
      traceId: 'b155ca61caf04d68a8531960a113a558',
    }, { scenario: 'outage', onEvent: event => events.push(event) });

    assert.deepEqual(events.map(({ provider, sender_id, provider_status, result, error }) =>
      [provider, sender_id, provider_status, result, error]), [
      ['primary', 'NBANKS', 503, 'unavailable', 'admission_unavailable'],
      ['standby', 'NBTOTP', 200, 'accepted', null],
    ], carrier);
    assert.equal(receipt.result, 'accepted');
    assert.equal(receipt.provider, 'standby');
    assert.equal(receipt.duration_ms, events[0].duration_ms + events[1].duration_ms);
  }
});
