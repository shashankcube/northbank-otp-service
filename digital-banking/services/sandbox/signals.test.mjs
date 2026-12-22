import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noise, volumeUtilization, ioLatency, linkLatency, linkLoss, certDaysRemaining, replicationLag, VOLUMES, LINKS } from './signals.mjs';

const T0 = Date.UTC(2026, 11, 2, 9, 0, 0);
const day = 86_400_000;
const across = (fn, hours = 48) => Array.from({ length: hours * 6 }, (_, i) => fn(T0 + i * 600_000));

test('readings are a function of wall-clock time only (same across restarts)', () => {
  assert.equal(volumeUtilization('core-db', T0), volumeUtilization('core-db', T0));
  assert.equal(linkLatency('edge-lb', T0), linkLatency('edge-lb', T0));
  assert.equal(noise(T0, 3), noise(T0 + 5000, 3), 'constant within a 10 s slot');
});

test('noise stays in [-1, 1]', () => {
  for (const v of across((t) => noise(t, 7))) assert.ok(v >= -1 && v <= 1, String(v));
});

test('volumes drift slowly in a plausible band', () => {
  for (const vol of Object.keys(VOLUMES)) {
    const vals = across((t) => volumeUtilization(vol, t));
    assert.ok(Math.min(...vals) > 0.4 && Math.max(...vals) < 0.7, vol);
    const steps = vals.slice(1).map((v, i) => Math.abs(v - vals[i]));
    assert.ok(Math.max(...steps) < 0.01, `${vol} moves less than 1 point per 10 min`);
  }
});

test('IO latency and replication lag rise with load', () => {
  assert.ok(ioLatency('core-db', T0, 0.01) > ioLatency('core-db', T0) + 0.009);
  assert.ok(replicationLag(T0, 0.7) > replicationLag(T0) + 0.6);
  assert.ok(replicationLag(T0) < 0.2);
});

test('links: latency in milliseconds, loss well under 1%', () => {
  for (const link of Object.keys(LINKS)) {
    for (const v of across((t) => linkLatency(link, t))) assert.ok(v > 0.001 && v < 0.03, `${link} ${v}`);
    for (const v of across((t) => linkLoss(link, t))) assert.ok(v >= 0 && v < 0.001, `${link} ${v}`);
  }
});

test('the edge certificate renews 30 days before expiry (saw-tooth 90 -> 30)', () => {
  const vals = across(certDaysRemaining, 24 * 130);
  assert.ok(Math.min(...vals) >= 30 && Math.max(...vals) <= 90);
  assert.ok(certDaysRemaining(T0) - certDaysRemaining(T0 + day) > 0.99, 'counts down a day per day');
});
