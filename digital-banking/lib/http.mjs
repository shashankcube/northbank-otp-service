// Minimal JSON-over-HTTP server and client with W3C trace-context
// propagation, so one request is one trace from api-gateway through every
// service it touches (and the managed dependencies they call).
import { createServer } from 'node:http';
import { context, propagation, SpanKind, SpanStatusCode } from '@opentelemetry/api';

export class HttpError extends Error {
  constructor(status, body) {
    super(body?.error || `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

function compile(routes) {
  return Object.entries(routes).map(([spec, handler]) => {
    const [method, path] = spec.split(' ');
    const names = [];
    const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, n) => (names.push(n), '([^/]+)')) + '$');
    return { method, path, re, names, handler };
  });
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, { error: 'invalid_json' });
  }
}

/**
 * Starts a JSON server. Handlers receive { body, params, query, headers, signal } and return
 * { status, body } (status defaults to 200). GET /health and GET /stats are
 * built in.
 */
export function serve(tel, port, routes) {
  const duration = tel.histogram('http.server.request.duration', 'Inbound HTTP request duration');
  const table = compile({
    'GET /health': () => ({ body: { service: tel.serviceName, version: tel.version, release: tel.release, status: 'ok' } }),
    'GET /stats': () => ({ body: { service: tel.serviceName, version: tel.version, ...tel.tally.snapshot() } }),
    ...routes,
  });

  const server = createServer(async (req, res) => {
    const started = performance.now();
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    const route = table.find((r) => r.method === req.method && r.re.test(pathname));
    const routeName = route ? route.path : 'unmatched';
    const parent = propagation.extract(context.active(), req.headers);
    // Aborted if the caller hangs up before we respond (e.g. its timeout fired).
    const hangup = new AbortController();
    res.on('close', () => { if (!res.writableEnded) hangup.abort(); });

    await context.with(parent, () =>
      tel.inSpan(`${req.method} ${routeName}`, {
        kind: SpanKind.SERVER,
        attributes: { 'http.request.method': req.method, 'http.route': routeName },
      }, async (span) => {
        let status = 200;
        let body;
        try {
          if (!route) throw new HttpError(404, { error: 'not_found' });
          const m = pathname.match(route.re);
          const params = Object.fromEntries(route.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
          const out = await route.handler({ body: await readJson(req), params, query: searchParams, headers: req.headers, signal: hangup.signal });
          status = out?.status ?? 200;
          body = out?.body ?? {};
        } catch (err) {
          status = err instanceof HttpError ? err.status : 500;
          body = err instanceof HttpError ? err.body : { error: 'internal_error' };
          if (!(err instanceof HttpError)) tel.log.error('unhandled error', { route: routeName, error: err.message });
        }
        span.setAttribute('http.response.status_code', status);
        if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
        if (!res.destroyed) {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        }
        duration.record((performance.now() - started) / 1000, {
          'http.request.method': req.method,
          'http.route': routeName,
          'http.response.status_code': status,
        });
      }),
    );
  });

  server.listen(port, '127.0.0.1', () => tel.log.info(`${tel.serviceName} listening`, { port }));
  return server;
}

/**
 * Calls a JSON endpoint inside a CLIENT span, injecting trace context.
 * Returns { status, body } for any HTTP response; throws on network errors.
 */
export function makeClient(tel) {
  const duration = tel.histogram('http.client.request.duration', 'Outbound HTTP request duration');
  return async function call(method, url, body, { peer, timeoutMs = 5000, spanName, attributes = {}, metricAttributes = {}, headers: extra = {} } = {}) {
    const started = performance.now();
    const target = new URL(url);
    return tel.inSpan(spanName || `${method} ${peer || target.host}${target.pathname}`, {
      kind: SpanKind.CLIENT,
      attributes: { 'http.request.method': method, 'url.full': url, 'peer.service': peer, ...attributes },
    }, async (span) => {
      const headers = { 'content-type': 'application/json', ...extra };
      propagation.inject(context.active(), headers);
      let status = 'error';
      try {
        const res = await fetch(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = res.status;
        const text = await res.text();
        let parsed;
        try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
        span.setAttribute('http.response.status_code', status);
        if (status >= 400) span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${status}` });
        return { status, body: parsed, text };
      } finally {
        duration.record((performance.now() - started) / 1000, {
          ...metricAttributes,
          'http.request.method': method,
          'peer.service': peer || target.host,
          'http.response.status_code': status,
        });
      }
    });
  };
}
