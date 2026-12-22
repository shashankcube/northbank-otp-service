// Clients for the estate's managed dependencies: the core PostgreSQL
// database, the Redis cache and the Kafka event bus. Every call is a CLIENT
// span with the usual db.* / messaging.* attributes and a peer.service, so the
// dependencies show up in traces and in http.client.request.duration like any
// other downstream. (In the demo all three are served by services/sandbox.)
import { url } from './config.mjs';

const SANDBOX = () => process.env.SANDBOX_URL || url('sandbox');

export class DependencyError extends Error {
  constructor(peer, status, body) {
    super(`${peer}: ${body?.error || `HTTP ${status}`}`);
    this.peer = peer;
    this.status = status;
    this.body = body;
  }
}

export function infra(tel, call) {
  const caller = tel.serviceName;

  const pg = (op, table) => ({
    'db.system': 'postgresql',
    'db.namespace': 'northbank',
    'db.operation.name': op,
    ...(table ? { 'db.collection.name': table } : {}),
    'server.address': 'core-db.northbank.internal',
  });

  /** One statement on a pooled connection (taken and returned by core-db's pooler). */
  async function db(op, table, { timeoutMs = 1500, key, connectionId } = {}) {
    const res = await call('POST', `${SANDBOX()}/db/query`, { op, table, key, caller, connection_id: connectionId }, {
      peer: 'core-db',
      timeoutMs,
      spanName: table ? `${op} northbank.${table}` : op,
      attributes: pg(op, table),
    });
    if (res.status >= 400) throw new DependencyError('core-db', res.status, res.body);
    return res.body;
  }

  /**
   * Checks a connection out of the pool for a multi-statement transaction.
   * The caller owns it until release(); always release in a finally block.
   */
  db.connect = async ({ timeoutMs = 1500 } = {}) => {
    const res = await call('POST', `${SANDBOX()}/db/connect`, { caller }, {
      peer: 'core-db', timeoutMs, spanName: 'connect', attributes: pg('connect'),
    });
    if (res.status >= 400) throw new DependencyError('core-db', res.status, res.body);
    const connectionId = res.body.connection_id;
    return {
      id: connectionId,
      query: (op, table, opts = {}) => db(op, table, { timeoutMs, ...opts, connectionId }),
      release: () => call('POST', `${SANDBOX()}/db/release`, { connection_id: connectionId }, {
        peer: 'core-db', timeoutMs, spanName: 'release', attributes: pg('release'),
      }).catch((err) => tel.log.warn('connection release failed', { error: err.message })),
    };
  };

  const redis = (command, body, timeoutMs = 300) =>
    call('POST', `${SANDBOX()}/cache/${command.toLowerCase()}`, body, {
      peer: 'redis-cache',
      timeoutMs,
      spanName: command,
      attributes: { 'db.system': 'redis', 'db.operation.name': command, 'server.address': 'redis.northbank.internal' },
    }).then((res) => {
      if (res.status >= 400) throw new DependencyError('redis-cache', res.status, res.body);
      return res.body;
    });

  const cache = {
    get: (key) => redis('GET', { key }),
    set: (key, value, ttlS = 300) => redis('SET', { key, value, ttl_s: ttlS }),
    incr: (key, ttlS = 60) => redis('INCR', { key, ttl_s: ttlS }),
  };

  const kafka = (op, topic, body, timeoutMs = 500) =>
    call('POST', `${SANDBOX()}/bus/${op}`, { topic, ...body }, {
      peer: 'event-bus',
      timeoutMs,
      spanName: `${op} ${topic}`,
      attributes: {
        'messaging.system': 'kafka',
        'messaging.operation.name': op,
        'messaging.destination.name': topic,
        'server.address': 'kafka.northbank.internal',
      },
    }).then((res) => {
      if (res.status >= 400) throw new DependencyError('event-bus', res.status, res.body);
      return res.body;
    });

  const bus = {
    /** Best effort: a publish failure is logged and swallowed, never fails the request. */
    async publish(topic, event) {
      try {
        return await kafka('publish', topic, { event: { ...event, at: new Date().toISOString() } });
      } catch (err) {
        tel.log.warn('event publish failed', { topic, error: err.message });
        return null;
      }
    },
    poll: (topic, group, max = 200) => kafka('poll', topic, { group, max }),
  };

  return { db, cache, bus };
}
