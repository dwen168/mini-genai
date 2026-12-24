import 'dotenv/config';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { ConsoleSpanExporter, SimpleSpanProcessor, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import resourcesPkg from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { insertSpans } from '../db/localDb.js';

const { Resource } = resourcesPkg;

const serviceName = process.env.OTEL_SERVICE_NAME || 'genai-platform';
const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318/v1/traces';
const useConsole = process.env.OTEL_CONSOLE_EXPORTER === 'true';
const useDirectSqlite = process.env.LOCAL_DIRECT_SQLITE_EXPORTER === 'true';
const useOtlp = process.env.OTEL_OTLP_ENABLED !== 'false';

/**
 * Custom OTel SpanExporter that persists spans into local SQLite (replacing HoneyHive for local demos).
 */
class LocalSqliteSpanExporter {
  export(spans, resultCallback) {
    try {
      const rows = spans.map((s) => {
        const ctx = s.spanContext();
        const startMs = s.startTime[0] * 1000 + s.startTime[1] / 1e6;
        const durationMs = s.duration[0] * 1000 + s.duration[1] / 1e6;
        return {
          traceId: ctx.traceId,
          spanId: ctx.spanId,
          parentSpanId: s.parentSpanId || null,
          serviceName: s.resource?.attributes?.[ATTR_SERVICE_NAME] || serviceName,
          spanName: s.name,
          sessionId: s.attributes?.['session.id'] || s.attributes?.['cm.session_id'] || null,
          statusCode: s.status?.code ?? 0,
          durationMs: Number(durationMs.toFixed(2)),
          startTimeMs: Math.round(startMs),
          attributes: s.attributes || {},
          createdAt: new Date(startMs).toISOString(),
        };
      });
      insertSpans(rows);
      resultCallback({ code: 0 });
    } catch (err) {
      resultCallback({ code: 1, error: err });
    }
  }
  shutdown() {
    return Promise.resolve();
  }
}

const spanProcessors = [];

if (useOtlp) {
  const headers = {};
  if (process.env.HONEYHIVE_API_KEY && otlpEndpoint.includes('honeyhive.ai')) {
    headers['Authorization'] = `Bearer ${process.env.HONEYHIVE_API_KEY}`;
    headers['hh-project'] = process.env.HONEYHIVE_PROJECT || 'mini-genai-demo';
    headers['hh-source'] = process.env.HONEYHIVE_SOURCE || 'dev';
  }
  const otlpExporter = new OTLPTraceExporter({ url: otlpEndpoint, headers });
  spanProcessors.push(new BatchSpanProcessor(otlpExporter, { scheduledDelayMillis: 400 }));
}

if (useDirectSqlite) {
  spanProcessors.push(new SimpleSpanProcessor(new LocalSqliteSpanExporter()));
}

if (useConsole) {
  spanProcessors.push(new SimpleSpanProcessor(new ConsoleSpanExporter()));
}

const sdk = new NodeSDK({
  resource: new Resource({
    [ATTR_SERVICE_NAME]: serviceName,
    [ATTR_SERVICE_VERSION]: '0.1.0',
    'honeyhive.project': process.env.HONEYHIVE_PROJECT || 'mini-genai-demo',
    'honeyhive.source': process.env.HONEYHIVE_SOURCE || 'dev',
  }),
  spanProcessors,
  instrumentations: [
    getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-http': {
        ignoreIncomingRequestHook: (req) => {
          const url = req.url || '';
          return (
            url === '/' ||
            url === '/favicon.ico' ||
            url.startsWith('/health') ||
            url.startsWith('/v1/console') ||
            url.startsWith('/v1/models') ||
            url.startsWith('/v1/guardrails/templates') ||
            url.startsWith('/v1/guardrails/config') ||
            url.startsWith('/v1/eval/datasets') ||
            url.startsWith('/v1/eval/runs') ||
            url.startsWith('/v1/eval/config') ||
            url.startsWith('/v1/proxy/providers') ||
            url.startsWith('/v1/finops') ||
            url.startsWith('/v1/registry/agents') ||
            url.startsWith('/v1/registry/apps')
          );
        },
        ignoreOutgoingRequestHook: (req) => {
          const p = req.path || '';
          return p.includes('/v1/traces');
        },
      },
    }),
  ],
});

sdk.start();

const shutdown = () => {
  sdk
    .shutdown()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Error shutting down OTel SDK', err);
      process.exit(1);
    });
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
