// core-db's connection pooler (PgBouncer in front of PostgreSQL). Every
// service shares one pool of server connections (max_connections). A single
// statement takes a connection for as long as it runs; a transaction checks
// one out until the application releases it. When every connection is taken,
// new requests wait in line (pending) until one is released or the wait
// times out, as PgBouncer's query_wait_timeout does.
export class PoolWaitTimeout extends Error {
  constructor() {
    super('query_wait_timeout');
    this.sqlstate = '08P01';
  }
}

export class ConnectionPool {
  constructor({ max = 100, minOpen = 10, waitTimeoutMs = 30_000, idleCloseMs = 5 * 60_000, now = () => Date.now() } = {}) {
    Object.assign(this, { max, minOpen, waitTimeoutMs, idleCloseMs, now });
    this.connections = new Map(); // id -> { id, app, state: active|idle|idle_in_transaction, since }
    this.waiters = [];
    this.apps = new Set();
    this.seq = 0;
    this.peak = { used: 0, at: 0 };
  }

  get used() { return this.connections.size; }

  /** Takes a connection for `app`; resolves once one is free. signal aborts the wait. */
  acquire(app, { signal, state = 'active' } = {}) {
    this.apps.add(app);
    if (this.used < this.max && !this.waiters.length) return Promise.resolve(this.#open(app, state));
    return new Promise((resolve, reject) => {
      const waiter = { app, state, resolve, reject };
      const drop = (err) => {
        clearTimeout(waiter.timer);
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(err);
      };
      waiter.timer = setTimeout(() => drop(new PoolWaitTimeout()), this.waitTimeoutMs);
      waiter.abort = () => drop(new Error('client went away'));
      signal?.addEventListener('abort', waiter.abort, { once: true });
      waiter.signal = signal;
      this.waiters.push(waiter);
    });
  }

  release(id) {
    if (!this.connections.delete(id)) return false;
    this.#grant();
    return true;
  }

  get(id) { return this.connections.get(id); }

  #open(app, state) {
    const conn = { id: `c${(++this.seq).toString(36)}`, app, state, since: this.now() };
    this.connections.set(conn.id, conn);
    const t = this.now();
    if (this.used >= this.peak.used || t - this.peak.at > this.idleCloseMs) this.peak = { used: this.used, at: t };
    return conn;
  }

  #grant() {
    while (this.used < this.max && this.waiters.length) {
      const w = this.waiters.shift();
      clearTimeout(w.timer);
      w.signal?.removeEventListener('abort', w.abort);
      w.resolve(this.#open(w.app, w.state));
    }
  }

  /**
   * Server connections: used (held by an application) and idle (open in the
   * pool, ready). The pooler keeps what it recently needed open, at least
   * minOpen, and closes the rest after idleCloseMs.
   */
  stats() {
    const t = this.now();
    const recentPeak = t - this.peak.at <= this.idleCloseMs ? this.peak.used : 0;
    const open = Math.min(this.max, Math.max(this.minOpen, recentPeak, this.used));
    const byApp = Object.fromEntries([...this.apps].sort().map((a) => [a, { active: 0, idle: 0, idle_in_transaction: 0 }]));
    for (const c of this.connections.values()) byApp[c.app][c.state]++;
    return { used: this.used, idle: open - this.used, max: this.max, pending: this.waiters.length, byApp };
  }
}
