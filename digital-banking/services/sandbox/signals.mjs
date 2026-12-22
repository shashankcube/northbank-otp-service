// Readings for the parts of the managed estate the sandbox has no live state
// for (disks, network links, the edge certificate, the database replica).
// Each is a pure function of wall-clock time: a slow drift plus a little
// noise, so values are identical across restarts and deploys, and plausible.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Deterministic noise in [-1, 1], constant within each `stepMs` slot. */
export function noise(t, seed = 1, stepMs = 10_000) {
  let x = (Math.floor(t / stepMs) * 2654435761 + seed * 40503) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 0x7fffffff - 1;
}

/** A slow sine wave of period `periodMs`, in [-1, 1]. */
export const drift = (t, periodMs, phase = 0) => Math.sin((2 * Math.PI * t) / periodMs + phase);

const round = (v, digits) => Number(v.toFixed(digits));

/** Share of a volume in use, 0..1. */
export const VOLUMES = {
  'core-db': { device: 'nvme1n1', mountpoint: '/var/lib/postgresql/data', base: 0.63, swing: 0.025, periodMs: 6 * HOUR },
  'file-store': { device: 'efs-statements', mountpoint: '/mnt/statements', base: 0.47, swing: 0.02, periodMs: DAY },
};
export function volumeUtilization(volume, t) {
  const v = VOLUMES[volume];
  return round(Math.min(1, v.base + v.swing * drift(t, v.periodMs) + 0.002 * noise(t, v.base * 100)), 4);
}

/** Average IO latency in seconds; `load` (0..) is the extra pressure from live work. */
export function ioLatency(volume, t, load = 0) {
  const base = volume === 'core-db' ? 0.0011 : 0.0042;
  return round(base * (1 + 0.15 * noise(t, volume.length)) + load, 5);
}

/** Network links Northbank watches: the internet edge and the egress to the SMS provider. */
export const LINKS = {
  'edge-lb': { latency: 0.0021, jitter: 0.0004, loss: 0.00012 },
  'twilight-sms': { latency: 0.0185, jitter: 0.003, loss: 0.0004 },
};
export function linkLatency(link, t) {
  const l = LINKS[link];
  return round(l.latency + l.jitter * noise(t, link.length * 7) + 0.1 * l.jitter * drift(t, HOUR), 5);
}
export function linkLoss(link, t) {
  const l = LINKS[link];
  return round(Math.max(0, l.loss * (1 + 0.5 * noise(t, link.length * 13, 30_000))), 6);
}

/**
 * Days until the public endpoint's certificate expires. It is a 90-day
 * certificate renewed automatically 30 days before expiry, so in steady state
 * the value saw-tooths between 90 and 30.
 */
export const CERT = { host: 'api.northbank.example', lifetimeDays: 90, renewAtDays: 30 };
export function certDaysRemaining(t) {
  const cycle = (CERT.lifetimeDays - CERT.renewAtDays) * DAY;
  return round(CERT.renewAtDays + (cycle - (t % cycle)) / DAY, 2);
}

/** Replica apply lag in seconds; `writeLoad` (0..) raises it while heavy writes run. */
export function replicationLag(t, writeLoad = 0) {
  return round(Math.max(0.01, 0.06 + 0.02 * noise(t, 3) + 0.01 * drift(t, HOUR)) + writeLoad, 3);
}
