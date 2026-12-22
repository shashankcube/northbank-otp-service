// statement-batch: generates customer statements and interest accruals.
// Scheduled every 10 minutes (at :x7) and runs for about 45 s, scanning
// accounts in core-db in pages of PAGE_SIZE with STATEMENT_CONCURRENCY workers.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, makeClient } from '../../lib/http.mjs';
import { PORTS } from '../../lib/config.mjs';
import { infra } from '../../lib/infra.mjs';
import { onWindow, MINUTE } from '../../lib/schedule.mjs';

const tel = startTelemetry('statement-batch', { release: '3.1.0' });
const { db } = infra(tel, makeClient(tel));
const SCHEDULE = { everyMs: 10 * MINUTE, atMs: 7 * MINUTE, forMs: 45_000 };
const CONCURRENCY = Number(process.env.STATEMENT_CONCURRENCY || 6);
const PAGE_SIZE = 200;
const JOB = 'monthly-statements';

const runs = tel.counter('batch.job.runs', 'Batch runs, by job and result');
const processed = tel.counter('batch.records.processed', 'Accounts processed, by job');
const runDuration = tel.histogram('batch.job.duration', 'Batch run duration, by job');

let current = null;

async function worker(run) {
  while (run.active) {
    await tel.inSpan('statement.page', { attributes: { 'batch.job': JOB, 'batch.run_id': run.id, 'batch.page_size': PAGE_SIZE } }, async () => {
      await db('SCAN', 'transactions', { timeoutMs: 5000 });
      await db('INSERT', 'statements', { timeoutMs: 5000 });
    }).catch(() => run.errors++);
    run.count += PAGE_SIZE;
    processed.add(PAGE_SIZE, { job: JOB });
    await sleep(100);
  }
}

onWindow(SCHEDULE, {
  onOpen: () => {
    const run = { id: randomUUID().slice(0, 8), active: true, count: 0, errors: 0, started: Date.now() };
    current = run;
    tel.log.info('batch run started', { job: JOB, run_id: run.id, workers: CONCURRENCY });
    run.done = Promise.all(Array.from({ length: CONCURRENCY }, () => worker(run)));
  },
  onClose: async () => {
    const run = current;
    if (!run) return;
    run.active = false;
    await run.done;
    const skipped = Math.floor(run.count * 0.002);
    if (skipped) tel.log.warn('accounts skipped: no statement address on file', { job: JOB, run_id: run.id, skipped });
    runs.add(1, { job: JOB, result: run.errors ? 'partial' : 'success' });
    runDuration.record((Date.now() - run.started) / 1000, { job: JOB });
    tel.log.info('batch run finished', { job: JOB, run_id: run.id, accounts: run.count, errors: run.errors, duration_s: Math.round((Date.now() - run.started) / 1000) });
    current = null;
  },
});

serve(tel, PORTS['statement-batch'], {});
