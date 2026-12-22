// sandbox: stands in for everything Northbank runs but does not write.
//   Managed infrastructure:  core-db (PostgreSQL), redis-cache (Redis), event-bus (Kafka)
//   Third-party vendors:     Kestrel SMS (standby SMS gateway), Beacon Push,
//                            Mailstream (email), Callpath Voice (outbound calls),
//                            Meridian FX (exchange rates)
//   Platform signals:        file-store (statement documents), network
//                            (edge load balancer, SMS egress link)
// The vendors send no telemetry to Northbank's Grafana stack; the services see
// them only through their own client spans and metrics, as with the real
// thing. The managed infrastructure reports its own health, the way the
// infrastructure team's exporters (postgres, redis, kafka, node, blackbox)
// would: each component is its own service (job="northbank/<component>"),
// metrics only. Twilight SMS, the primary SMS gateway, is services/sms-provider.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PORTS } from '../../lib/config.mjs';
import { componentMetrics } from '../../lib/telemetry.mjs';
import { ConnectionPool, PoolWaitTimeout } from './pool.mjs';
import { volumeUtilization, ioLatency, linkLatency, linkLoss, certDaysRemaining, replicationLag, VOLUMES, LINKS, CERT } from './signals.mjs';

const VERSION = process.env.SERVICE_VERSION || 'dev';
const rand = (min, max) => min + Math.random() * (max - min);
const E164 = /^\+[1-9]\d{7,14}$/;

// ---- core-db -------------------------------------------------------------
// Query latency grows with the number of heavy (batch) queries in flight:
// they share the same connection pool and disks as online traffic. Every
// statement runs on a connection from the shared pool (see pool.mjs).
let heavyInflight = 0;
const DB_BASE_MS = {
  SELECT: [1, 4], INSERT: [2, 6], UPDATE: [2, 7], SCAN: [25, 70],
  BEGIN: [0.2, 0.6], COMMIT: [0.5, 2], ROLLBACK: [0.2, 0.6],
};
const pool = new ConnectionPool({ max: Number(process.env.CORE_DB_MAX_CONNECTIONS || 100) });
const SLOW_QUERY_MS = 100; // log_min_duration_statement
const slowQueries = []; // timestamps of statements slower than SLOW_QUERY_MS
const statementWrites = []; // timestamps of writes to the statements table (file-store documents)

function recentCount(list, windowMs, now = Date.now()) {
  while (list.length && list[0] < now - windowMs) list.shift();
  return list.length;
}

function poolError(err) {
  if (err instanceof PoolWaitTimeout) return [503, { error: 'query_wait_timeout', sqlstate: err.sqlstate }];
  return [499, { error: 'client closed request' }];
}

async function dbQuery({ op = 'SELECT', table, caller = 'unknown', connection_id }, signal) {
  const started = Date.now();
  let conn;
  const pooled = !connection_id;
  if (pooled) {
    try { conn = await pool.acquire(caller, { signal }); } catch (err) { return poolError(err); }
  } else if (!(conn = pool.get(connection_id))) {
    return [400, { error: 'connection does not exist', sqlstate: '08003' }];
  }
  const heavy = op === 'SCAN';
  if (heavy) heavyInflight++;
  conn.state = 'active';
  try {
    const [min, max] = DB_BASE_MS[op] || DB_BASE_MS.SELECT;
    const control = op === 'BEGIN' || op === 'COMMIT' || op === 'ROLLBACK';
    const contention = heavy || control ? 0 : Math.min(heavyInflight * rand(4, 9), 140);
    await sleep(rand(min, max) + contention);
    if (op === 'BEGIN') conn.inTransaction = true;
    if (op === 'COMMIT' || op === 'ROLLBACK') conn.inTransaction = false;
    if (op === 'INSERT' && table === 'statements') statementWrites.push(Date.now());
    // Concurrent balance updates occasionally lose a serialisable transaction.
    if (op === 'UPDATE' && table === 'accounts' && Math.random() < 0.015) {
      return [409, { error: 'could not serialize access due to concurrent update', sqlstate: '40001' }];
    }
    return [200, { rows: op === 'SELECT' ? 1 : 0, table }];
  } finally {
    if (heavy) heavyInflight--;
    if (Date.now() - started >= SLOW_QUERY_MS) slowQueries.push(Date.now());
    if (pooled) pool.release(conn.id);
    else conn.state = conn.inTransaction ? 'idle_in_transaction' : 'idle';
  }
}

/** Checks a connection out to the application until it calls /db/release. */
async function dbConnect({ caller = 'unknown' }, signal) {
  let conn;
  try { conn = await pool.acquire(caller, { signal, state: 'idle' }); } catch (err) { return poolError(err); }
  if (signal?.aborted) { pool.release(conn.id); return poolError(new Error('client went away')); }
  return [200, { connection_id: conn.id }];
}

// ---- redis-cache ---------------------------------------------------------
// Memory is accounted per key (key, value and Redis's per-key overhead) on top
// of the part of the dataset the demo does not model. Over maxmemory, the
// least recently used keys are evicted (allkeys-lru).
const REDIS_MAXMEMORY = Number(process.env.REDIS_MAXMEMORY_BYTES || 512 * 2 ** 20);
const REDIS_BASE_BYTES = 188 * 2 ** 20; // product catalogue, feature flags, FX snapshots
const KEY_OVERHEAD = 72;
const cache = new Map(); // key -> { value, expiresAt, bytes }  (Map order = recency)
let cacheBytes = 0;
const evictions = []; // timestamps

function cacheDelete(key) {
  const e = cache.get(key);
  if (!e) return;
  cacheBytes -= e.bytes;
  cache.delete(key);
}

function cachePut(key, value, expiresAt) {
  cacheDelete(key);
  const bytes = KEY_OVERHEAD + key.length + JSON.stringify(value ?? null).length;
  cache.set(key, { value, expiresAt, bytes });
  cacheBytes += bytes;
  for (const k of cache.keys()) {
    if (REDIS_BASE_BYTES + cacheBytes <= REDIS_MAXMEMORY) break;
    cacheDelete(k);
    evictions.push(Date.now());
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of cache) if (v.expiresAt < now) cacheDelete(k);
}, 10_000).unref();

const cacheOps = {
  get: ({ key }) => {
    const e = cache.get(key);
    if (!e || e.expiresAt <= Date.now()) return { hit: false };
    cache.delete(key); // move to most recently used
    cache.set(key, e);
    return { hit: true, value: e.value };
  },
  set: ({ key, value, ttl_s = 300 }) => {
    cachePut(String(key), value, Date.now() + ttl_s * 1000);
    return { ok: true };
  },
  incr: ({ key, ttl_s = 60 }) => {
    const e = cache.get(key);
    const live = e && e.expiresAt > Date.now();
    const value = (live ? Number(e.value) : 0) + 1;
    cachePut(String(key), value, live ? e.expiresAt : Date.now() + ttl_s * 1000);
    return { value };
  },
};

// ---- event-bus -----------------------------------------------------------
const TOPIC_LIMIT = 20_000;
const topics = new Map(); // topic -> { base, events: [] }  (base = offset of events[0])
const groups = new Map(); // `${group}/${topic}` -> next offset

function publish({ topic, event }) {
  const t = topics.get(topic) || { base: 0, events: [] };
  t.events.push(event);
  if (t.events.length > TOPIC_LIMIT) {
    const drop = t.events.length - TOPIC_LIMIT;
    t.events.splice(0, drop);
    t.base += drop;
  }
  topics.set(topic, t);
  return { offset: t.base + t.events.length - 1 };
}

function poll({ topic, group, max = 200 }) {
  const t = topics.get(topic) || { base: 0, events: [] };
  const key = `${group}/${topic}`;
  const end = t.base + t.events.length;
  const from = Math.max(groups.get(key) ?? t.base, t.base);
  const to = Math.min(from + max, end);
  groups.set(key, to);
  return { events: t.events.slice(from - t.base, to - t.base), lag: end - to };
}

/** Per consumer group and topic: events published but not yet consumed. */
function groupLags() {
  const out = [];
  for (const [key, offset] of groups) {
    const i = key.indexOf('/');
    const [group, topic] = [key.slice(0, i), key.slice(i + 1)];
    const t = topics.get(topic) || { base: 0, events: [] };
    out.push({ group, topic, lag: Math.max(0, t.base + t.events.length - Math.max(offset, t.base)) });
  }
  return out;
}

/** Per topic: events not yet consumed by every group reading it (the slowest group's lag). */
function queueDepths() {
  const depth = Object.fromEntries([...topics.keys()].map((t) => [t, 0]));
  for (const { topic, lag } of groupLags()) depth[topic] = Math.max(depth[topic] ?? 0, lag);
  return depth;
}

// ---- third-party vendors -------------------------------------------------
const kestrelInbox = new Map(); // digits -> [{ text, from, receivedAt }]
const digits = (p) => String(p).replace(/\D/g, '');

async function kestrelSend(body) {
  if (typeof body.to !== 'string' || !E164.test(body.to)) return [422, { error: 'invalid_msisdn', code: 'K-1001' }];
  if (!body.body) return [422, { error: 'empty_message', code: 'K-1004' }];
  await sleep(rand(40, 140));
  const box = kestrelInbox.get(digits(body.to)) || [];
  box.push({ text: body.body, from: body.sender, receivedAt: new Date().toISOString() });
  kestrelInbox.set(digits(body.to), box.slice(-5));
  return [201, { id: `kst_${randomUUID()}`, state: 'submitted' }];
}

async function beaconPush() {
  if (Math.random() < 0.005) await sleep(rand(1800, 2600));
  else await sleep(rand(20, 70));
  if (Math.random() < 0.04) return [503, { error: 'upstream_unavailable', retry_after_s: 1 }];
  return [200, { delivery_id: randomUUID(), status: 'queued' }];
}

async function callpathCall() {
  await sleep(rand(60, 160));
  return [201, { call_id: randomUUID(), state: 'dialing' }];
}

async function mailstreamSend() {
  await sleep(rand(30, 90));
  return [202, { message_id: randomUUID() }];
}

async function meridianRate(pair) {
  await sleep(rand(20, 55));
  if (Math.random() < 0.03) return [503, { error: 'rate feed temporarily unavailable', code: 'MFX-503' }];
  const mid = { USDGBP: 0.79, USDEUR: 0.92, USDINR: 83.4, USDAUD: 1.52, USDSGD: 1.34 }[pair] || 1;
  return [200, { pair, rate: +(mid * rand(0.998, 1.002)).toFixed(5), as_of: new Date().toISOString() }];
}

// ---- infrastructure telemetry ------------------------------------------------
/** Every infrastructure reading, as the gauges export it (also GET /infra). */
function infraSnapshot(t = Date.now()) {
  const p = pool.stats();
  const groupsOut = {};
  for (const { group, topic, lag } of groupLags()) (groupsOut[group] ??= {})[topic] = lag;
  return {
    'core-db': {
      connections: { used: p.used, idle: p.idle, max: p.max, pending: p.pending },
      sessions: p.byApp,
      slow_queries_1m: recentCount(slowQueries, 60_000, t),
      replication_lag_s: replicationLag(t, heavyInflight * 0.12),
      volume: volume('core-db', t, heavyInflight * 0.0018),
    },
    'redis-cache': {
      memory_used_bytes: REDIS_BASE_BYTES + cacheBytes,
      maxmemory_bytes: REDIS_MAXMEMORY,
      keys: cache.size,
      evictions_1m: recentCount(evictions, 60_000, t),
    },
    'event-bus': { queue_depth: queueDepths(), consumer_lag: groupsOut },
    'file-store': {
      volume: volume('file-store', t, recentCount(statementWrites, 10_000, t) * 0.00002),
    },
    network: {
      links: Object.fromEntries(Object.keys(LINKS).map((l) => [l, { latency_s: linkLatency(l, t), packet_loss: linkLoss(l, t) }])),
      tls: { endpoint: CERT.host, days_remaining: certDaysRemaining(t) },
    },
  };
}

const volume = (component, t, load) => ({
  device: VOLUMES[component].device,
  mountpoint: VOLUMES[component].mountpoint,
  utilization: volumeUtilization(component, t),
  io_latency_s: ioLatency(component, t, load),
});

const volumeGauges = (m, component) => {
  const attrs = () => ({ 'system.device': VOLUMES[component].device, 'system.filesystem.mountpoint': VOLUMES[component].mountpoint });
  m.gauge('system.filesystem.utilization', 'Share of the volume in use', () =>
    [[infraSnapshot()[component].volume.utilization, attrs()]], { unit: '1' });
  m.gauge('storage.io.latency', 'Average IO latency on the volume', () =>
    [[infraSnapshot()[component].volume.io_latency_s, { 'system.device': VOLUMES[component].device }]], { unit: 's' });
};

function startInfraTelemetry() {
  const POOL = { 'db.client.connection.pool.name': 'core-db' };
  const db = componentMetrics('core-db', { release: 'postgresql-16.4' });
  db.gauge('db.client.connection.count', 'Server connections in the shared pool, by state (used, idle)', () => {
    const c = infraSnapshot()['core-db'].connections;
    return [[c.used, { ...POOL, 'db.client.connection.state': 'used' }], [c.idle, { ...POOL, 'db.client.connection.state': 'idle' }]];
  }, { unit: '{connection}' });
  db.gauge('db.client.connection.max', 'Most server connections the pool may open (max_connections)', () =>
    [[pool.max, POOL]], { unit: '{connection}' });
  db.gauge('db.client.connection.pending_requests', 'Requests waiting for a free connection', () =>
    [[pool.stats().pending, POOL]], { unit: '{request}' });
  db.gauge('db.server.sessions', 'Connections held, by application and state (pg_stat_activity)', () =>
    Object.entries(pool.stats().byApp).flatMap(([app, st]) => Object.entries(st).map(([state, n]) => [n, { application_name: app, state }])),
  { unit: '{connection}' });
  db.gauge('db.server.slow_queries', `Statements slower than ${SLOW_QUERY_MS} ms (pool wait included) in the last 60 s`, () =>
    [[recentCount(slowQueries, 60_000), {}]], { unit: '{query}' });
  db.gauge('db.server.replication.lag', 'Replica apply lag behind the primary', () =>
    [[infraSnapshot()['core-db'].replication_lag_s, { replica: 'core-db-replica-1' }]], { unit: 's' });
  volumeGauges(db, 'core-db');

  const redis = componentMetrics('redis-cache', { release: 'redis-7.2.5' });
  redis.gauge('redis.memory.used', 'Memory used by the dataset', () => [[REDIS_BASE_BYTES + cacheBytes, {}]], { unit: 'By' });
  redis.gauge('redis.maxmemory', 'maxmemory (allkeys-lru eviction above it)', () => [[REDIS_MAXMEMORY, {}]], { unit: 'By' });
  redis.gauge('redis.db.keys', 'Keys in the database', () => [[cache.size, { db: '0' }]], { unit: '{key}' });
  redis.gauge('redis.evictions', 'Keys evicted for maxmemory in the last 60 s', () => [[recentCount(evictions, 60_000), {}]], { unit: '{key}' });

  const bus = componentMetrics('event-bus', { release: 'kafka-3.7.1' });
  bus.gauge('messaging.queue.depth', 'Events published but not yet consumed by every group, by topic', () =>
    Object.entries(queueDepths()).map(([topic, n]) => [n, { topic }]), { unit: '{message}' });
  bus.gauge('kafka.consumer_group.lag', 'Events a consumer group has yet to read, by group and topic (broker view)', () =>
    groupLags().map(({ group, topic, lag }) => [lag, { consumer_group: group, topic }]), { unit: '{message}' });

  const files = componentMetrics('file-store', { release: 'efs' });
  volumeGauges(files, 'file-store');

  const net = componentMetrics('network');
  net.gauge('network.link.latency', 'Round-trip latency on the link', () =>
    Object.keys(LINKS).map((l) => [linkLatency(l, Date.now()), { link: l }]), { unit: 's' });
  net.gauge('network.link.packet_loss', 'Share of packets lost on the link', () =>
    Object.keys(LINKS).map((l) => [linkLoss(l, Date.now()), { link: l }]), { unit: '1' });
  net.gauge('tls.certificate.time_left', 'Days until the endpoint certificate expires', () =>
    [[certDaysRemaining(Date.now()), { endpoint: CERT.host }]], { unit: 'd' });

  return [db, redis, bus, files, net];
}

// ---- HTTP ------------------------------------------------------------------
async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { return {}; }
}

async function route(method, path, query, body, signal) {
  if (method === 'GET' && path === '/health') return [200, { service: 'sandbox', version: VERSION, status: 'ok' }];
  if (method === 'GET' && path === '/infra') return [200, infraSnapshot()];
  if (method === 'POST' && path === '/db/query') return dbQuery(body, signal);
  if (method === 'POST' && path === '/db/connect') return dbConnect(body, signal);
  if (method === 'POST' && path === '/db/release') return [200, { released: pool.release(body.connection_id) }];
  let m;
  if (method === 'POST' && (m = path.match(/^\/cache\/(get|set|incr)$/))) return [200, cacheOps[m[1]](body)];
  if (method === 'POST' && path === '/bus/publish') return [200, publish(body)];
  if (method === 'POST' && path === '/bus/poll') return [200, poll(body)];
  if (method === 'POST' && path === '/kestrel/v1/messages') return kestrelSend(body);
  if (method === 'GET' && (m = path.match(/^\/kestrel\/inbox\/([^/]+)$/))) {
    return [200, { messages: kestrelInbox.get(digits(decodeURIComponent(m[1]))) || [] }];
  }
  if (method === 'DELETE' && path === '/kestrel/inbox') { kestrelInbox.clear(); return [204, {}]; }
  if (method === 'POST' && path === '/beacon/v3/push') return beaconPush();
  if (method === 'POST' && path === '/mailstream/v1/send') return mailstreamSend();
  if (method === 'POST' && path === '/callpath/v1/calls') return callpathCall();
  if (method === 'GET' && path === '/meridian-fx/v2/rates') return meridianRate(query.get('pair'));
  return [404, { error: 'not_found' }];
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const body = req.method === 'POST' ? await readJson(req) : {};
  // Aborted if the caller hangs up first (its timeout fired), so it stops waiting for a connection.
  const hangup = new AbortController();
  res.on('close', () => { if (!res.writableEnded) hangup.abort(); });
  let status = 500;
  let out = { error: 'internal_error' };
  try { [status, out] = await route(req.method, u.pathname, u.searchParams, body, hangup.signal); } catch { /* 500 */ }
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(status === 204 ? '' : JSON.stringify(out));
});

const log = (message, attrs = {}) =>
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level: 'info', service: 'sandbox', version: VERSION, message, ...attrs }) + '\n');

const components = startInfraTelemetry();
const exporting = components[0].exportEnabled;
log(exporting ? 'OTLP export enabled' : 'OTLP export disabled', {
  components: components.map((c) => c.serviceName).join(','),
  ...(exporting ? { destinations: components[0].exportDestinations } : { reason: components[0].exportReason }),
});

server.keepAliveTimeout = 30_000;
server.listen(PORTS.sandbox, '127.0.0.1', () => log('sandbox listening', { port: PORTS.sandbox }));
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, () => Promise.race([Promise.allSettled(components.map((c) => c.shutdown())), sleep(3000)]).finally(() => process.exit(0)));
}
