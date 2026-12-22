// Local simulation only. Keep instrumentation in process and never read host credentials.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { trace, metrics, context, ROOT_CONTEXT, SpanStatusCode, TraceFlags } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NodeTracerProvider, ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace-node';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import { LoggerProvider } from '@opentelemetry/sdk-logs';
import { Tally } from './tally.mjs';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function gitShortSha(cwd = REPO_ROOT) {
  try {
    return execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

const LEVELS = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

// Seconds-based buckets for latency histograms (the SDK default is ms-shaped).
export const LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

// Where a service runs. Region and AZ are resource attributes and, because
// resource attributes are not series labels in Grafana Cloud, also `region`
// and `az` attributes on every metric point and log line.
const AZS = ['a', 'b', 'c'];
export function placement(serviceName) {
  const region = process.env.NORTHBANK_REGION || 'us-east-1';
  const h = [...serviceName].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 11);
  const az = process.env.NORTHBANK_AZ || `${region}${AZS[h % AZS.length]}`;
  return { region, az };
}

// service.version is the deployed commit (the whole estate ships from one
// repo); `release` is the service's own semantic version, as its team tags it.
function serviceResource(serviceName, { version, release, region, az }) {
  return resourceFromAttributes({
    'cloud.provider': 'aws',
    'cloud.region': region,
    'cloud.availability_zone': az,
    'service.name': serviceName,
    'service.namespace': 'northbank',
    'service.version': version,
    ...(release ? { 'service.release': release } : {}),
    'service.instance.id': `${serviceName}-${process.pid}`,
    'deployment.environment': 'demo',
    'deployment.environment.name': 'demo',
  });
}

/**
 * Observable gauge read at every metric export; fn returns [[value, attrs], ...].
 * `unit` is optional (UCUM, as in the OTel semantic conventions); Grafana Cloud
 * appends it to the Prometheus name (s -> _seconds, By -> _bytes, 1 -> _ratio).
 */
function makeGauge(meter, place) {
  return function gauge(name, description, fn, { unit } = {}) {
    const g = meter.createObservableGauge(name, unit ? { description, unit } : { description });
    g.addCallback((result) => { for (const [value, attrs] of fn()) result.observe(value, { ...attrs, ...place }); });
  };
}

/**
 * Metrics only, for a managed component that has no process of its own (the
 * sandbox stands in for core-db, redis-cache, event-bus and more). Each
 * component gets its own MeterProvider and resource, so it reports as its own
 * service (job="northbank/<component>") without touching the global
 * providers. Export follows the same rules as startTelemetry.
 */
export function componentMetrics(componentName, { release } = {}) {
  const version = process.env.SERVICE_VERSION || gitShortSha();
  const { region, az } = placement(componentName);
  const meterProvider = new MeterProvider({
    resource: serviceResource(componentName, { version, release, region, az }),
  });
  const meter = meterProvider.getMeter(componentName, version);
  return {
    serviceName: componentName, version, release, region, az, meter,
    gauge: makeGauge(meter, { region, az }),
    shutdown: () => meterProvider.shutdown(),
    exportEnabled: false,
    exportReason: 'local simulation',
    exportDestinations: [],
  };
}

export function startTelemetry(serviceName, { handleSignals = true, release } = {}) {
  const version = process.env.SERVICE_VERSION || gitShortSha();
  const { region, az } = placement(serviceName);
  const resource = serviceResource(serviceName, { version, release, region, az });


  // Head sampling: the edge decides, every downstream hop follows its parent.
  // NORTHBANK_TRACE_RATIO (0..1, default 1) keeps trace volume inside the backend's budget.
  const traceRatio = Math.min(1, Math.max(0, Number(process.env.NORTHBANK_TRACE_RATIO ?? 1)));
  const tracerProvider = new NodeTracerProvider({
    resource,
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(traceRatio) }),
  });
  tracerProvider.register(); // installs the W3C trace-context propagator and async context manager

  const meterProvider = new MeterProvider({ resource });
  metrics.setGlobalMeterProvider(meterProvider);

  const loggerProvider = new LoggerProvider({
    resource,
  });
  logs.setGlobalLoggerProvider(loggerProvider);

  const tracer = trace.getTracer(serviceName, version);
  const meter = metrics.getMeter(serviceName, version);
  const otelLogger = logs.getLogger(serviceName, version);
  const tally = new Tally(60_000);

  function emit(level, message, attrs = {}, eventName) {
    const span = trace.getSpan(context.active());
    // Only sampled traces exist in the trace store, so only those are worth linking from a log line.
    const sampled = Boolean(span && (span.spanContext().traceFlags & TraceFlags.SAMPLED));
    const sc = sampled ? span.spanContext() : undefined;
    const line = {
      ts: new Date().toISOString(),
      level,
      service: serviceName,
      version,
      ...(release ? { release } : {}),
      region,
      az,
      message,
      trace_id: sc?.traceId,
      span_id: sc?.spanId,
      ...attrs,
    };
    process.stdout.write(JSON.stringify(line) + '\n');
    otelLogger.emit({
      severityNumber: LEVELS[level],
      severityText: level.toUpperCase(),
      body: message,
      eventName,
      attributes: eventName ? { 'event.name': eventName, region, az, ...attrs } : { region, az, ...attrs },
      context: sampled ? context.active() : ROOT_CONTEXT,
    });
  }

  const log = {
    debug: (m, a) => emit('debug', m, a),
    info: (m, a) => emit('info', m, a),
    warn: (m, a) => emit('warn', m, a),
    error: (m, a) => emit('error', m, a),
    event: (name, m, a) => emit('info', m, a, name),
  };

  /** Counter that also feeds the in-process 60 s tally behind GET /stats. */
  function counter(name, description) {
    const c = meter.createCounter(name, { description });
    return {
      add(n, attrs = {}) {
        c.add(n, { ...attrs, region, az });
        tally.add(name, attrs, n);
      },
    };
  }

  function histogram(name, description, unit = 's') {
    const h = meter.createHistogram(name, { description, unit, advice: { explicitBucketBoundaries: LATENCY_BUCKETS } });
    return { record: (value, attrs = {}) => h.record(value, { ...attrs, region, az }) };
  }

  const gauge = makeGauge(meter, { region, az });

  /** Runs fn inside a span; records exceptions and sets error status. */
  async function inSpan(name, opts, fn) {
    return tracer.startActiveSpan(name, opts, async (span) => {
      try {
        return await fn(span);
      } catch (err) {
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw err;
      } finally {
        span.end();
      }
    });
  }

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown(), loggerProvider.shutdown()]);
  }
  if (handleSignals) {
    for (const sig of ['SIGTERM', 'SIGINT']) {
      process.once(sig, () => shutdown().finally(() => process.exit(0)));
    }
  }

  log.info('OTLP export disabled', { reason: 'local simulation' });
  return { serviceName, version, release, region, az, tracer, meter, log, counter, histogram, gauge, inSpan, tally, shutdown, exportEnabled: false };
}
