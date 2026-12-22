// audit-consumer: consumes sign-in and payment events from the event bus and
// writes them to the audit store (core-db), as the regulator requires. Runs as
// consumer group "audit-writer"; the group rebalances when a partition moves
// (every few minutes on this cluster), pausing consumption for a few seconds.
import { setTimeout as sleep } from 'node:timers/promises';
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient } from '../../lib/http.mjs';
import { PORTS } from '../../lib/config.mjs';
import { infra } from '../../lib/infra.mjs';
import { windowAt, MINUTE } from '../../lib/schedule.mjs';

const tel = startTelemetry('audit-consumer', { release: '1.9.3' });
const { db, bus } = infra(tel, makeClient(tel));
const GROUP = 'audit-writer';
const TOPICS = ['login.otp_requested', 'login.completed', 'payment.created', 'payment.held'];
const REBALANCE = { everyMs: 4 * MINUTE, atMs: 50_000, forMs: 6000 };

const written = tel.counter('audit.events.written', 'Audit events written, by topic');
const lag = new Map(TOPICS.map((t) => [t, 0]));
tel.gauge('messaging.consumer.lag', 'Events waiting for the audit-writer group, by topic',
  () => [...lag].map(([topic, n]) => [n, { topic, consumer_group: GROUP }]));

let rebalancing = false;
async function loop() {
  for (;;) {
    const rb = windowAt(REBALANCE).open;
    if (rb && !rebalancing) tel.log.warn('consumer group rebalancing; partitions revoked', { consumer_group: GROUP });
    if (!rb && rebalancing) tel.log.info('consumer group rebalance complete; partitions assigned', { consumer_group: GROUP });
    rebalancing = rb;
    if (!rb) {
      for (const topic of TOPICS) {
        try {
          const { events, lag: left } = await bus.poll(topic, GROUP, 200);
          lag.set(topic, left);
          if (events.length) {
            await db('INSERT', 'audit_events', { timeoutMs: 2000 });
            written.add(events.length, { topic });
          }
        } catch (err) {
          tel.log.warn('audit poll failed', { topic, error: err.message });
        }
      }
    }
    await sleep(1000);
  }
}

serve(tel, PORTS['audit-consumer'], {});
loop();
