const minute = 60_000;
const sweepLimit = 64;

// Reservations count against capacity while a dispatch is in flight. Only
// completed requests enter the expiry index, including ambiguous outcomes.
export class ReplayStore {
  #entries = new Map();
  #buckets = new Map();
  #nextSweep = Infinity;
  #capacity;
  #ttl;
  #resolution;

  constructor(capacity, ttlMs) {
    this.#capacity = capacity;
    this.#ttl = ttlMs;
    this.#resolution = ttlMs < minute ? 1 : minute;
  }

  get(id, now) {
    if (now >= this.#nextSweep) this.#reclaim(now);
    const entry = this.#entries.get(id);
    // A burst of completions can leave this key beyond the current sweep.
    if (entry && entry.expires <= now) {
      this.delete(id);
      return undefined;
    }
    return entry;
  }

  reserve(id, fingerprint) {
    if (this.#entries.size >= this.#capacity || this.#entries.has(id)) return undefined;
    const entry = { fingerprint, expires: Infinity };
    this.#entries.set(id, entry);
    return entry;
  }

  complete(id, completedAt) {
    const entry = this.#entries.get(id);
    entry.expires = completedAt + this.#ttl;
    const slot = Math.floor(entry.expires / this.#resolution) * this.#resolution;
    entry.slot = slot;
    if (!this.#buckets.has(slot)) this.#buckets.set(slot, new Set());
    this.#buckets.get(slot).add(id);
    this.#nextSweep = Math.min(this.#nextSweep, slot);
  }

  delete(id) {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.#entries.delete(id);
    const keys = this.#buckets.get(entry.slot);
    if (keys) {
      keys.delete(id);
      if (!keys.size) this.#buckets.delete(entry.slot);
    }
  }

  #reclaim(now) {
    // Limit synchronous work after idle periods. A full store can admit a
    // new request as soon as the first batch of expired keys is reclaimed.
    let remaining = sweepLimit;
    this.#nextSweep = Infinity;
    for (const [slot, keys] of this.#buckets) {
      if (slot > now) {
        this.#nextSweep = Math.min(this.#nextSweep, slot);
        continue;
      }
      for (const id of keys) {
        this.delete(id);
        if (--remaining === 0) {
          this.#nextSweep = now;
          return;
        }
      }
    }
  }
}
