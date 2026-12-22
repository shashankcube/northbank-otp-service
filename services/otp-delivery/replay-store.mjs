const sweepLimit = 64;

// Reservations count against capacity while a dispatch is in flight. Only
// completed requests enter the expiry index, including ambiguous outcomes.
export class ReplayStore {
  #entries = new Map();
  // A min-heap orders completed requests by their exact expiration time.
  #expiry = [];
  #capacity;
  #ttl;

  constructor(capacity, ttlMs) {
    this.#capacity = capacity;
    this.#ttl = ttlMs;
  }

  get(id, now) {
    this.#reclaim(now);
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
    if (entry.node) this.#remove(entry.node.index);
    entry.expires = completedAt + this.#ttl;
    const node = { id, expires: entry.expires, index: this.#expiry.length };
    entry.node = node;
    this.#expiry.push(node);
    this.#up(node.index);
  }

  delete(id) {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.#entries.delete(id);
    if (entry.node) this.#remove(entry.node.index);
  }

  #swap(a, b) {
    const heap = this.#expiry;
    [heap[a], heap[b]] = [heap[b], heap[a]];
    heap[a].index = a;
    heap[b].index = b;
  }

  #up(index) {
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.#expiry[parent].expires <= this.#expiry[index].expires) break;
      this.#swap(parent, index);
      index = parent;
    }
  }

  #down(index) {
    const heap = this.#expiry;
    for (;;) {
      const left = 2 * index + 1;
      const right = left + 1;
      let smallest = index;
      if (left < heap.length && heap[left].expires < heap[smallest].expires) smallest = left;
      if (right < heap.length && heap[right].expires < heap[smallest].expires) smallest = right;
      if (smallest === index) break;
      this.#swap(index, smallest);
      index = smallest;
    }
  }

  #remove(index) {
    const heap = this.#expiry;
    const last = heap.pop();
    if (index === heap.length) return;
    heap[index] = last;
    last.index = index;
    const parent = Math.floor((index - 1) / 2);
    if (index > 0 && heap[index].expires < heap[parent].expires) this.#up(index);
    else this.#down(index);
  }

  #reclaim(now) {
    // Limit synchronous work after idle periods, but never reclaim a live key.
    let remaining = sweepLimit;
    while (remaining > 0 && this.#expiry[0]?.expires <= now) {
      this.delete(this.#expiry[0].id);
      remaining--;
    }
  }
}
