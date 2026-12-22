// A tiny rolling-window counter. Every OTel counter increment is mirrored
// here so each service can answer "what happened in the last 60 s?" over
// GET /stats, with or without telemetry export.
export class Tally {
  constructor(windowMs = 60_000) {
    this.windowMs = windowMs;
    this.events = []; // [timestampMs, name, attrsKey, n]
  }

  add(name, attrs = {}, n = 1) {
    const key = Object.keys(attrs).sort().map((k) => `${k}=${attrs[k]}`).join(',');
    this.events.push([Date.now(), name, key, n]);
    this.prune();
  }

  prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    let i = 0;
    while (i < this.events.length && this.events[i][0] < cutoff) i++;
    if (i) this.events.splice(0, i);
  }

  /** { metricName: { "attr=value,...": count } } over the window. */
  snapshot() {
    this.prune();
    const out = {};
    for (const [, name, key, n] of this.events) {
      out[name] ??= {};
      out[name][key] = (out[name][key] || 0) + n;
    }
    return { window_s: this.windowMs / 1000, counters: out };
  }
}
