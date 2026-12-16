import 'dotenv/config';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { ConsoleSpanExporter, SimpleSpanProcessor, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import resourcesPkg from '@opentelemetry/resources';
const { Resource } = resourcesPkg;
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

const serviceName = process.env.OTEL_SERVICE_NAME || 'genai-platform';
const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318/v1/traces';
const useConsole = process.env.OTEL_CONSOLE_EXPORTER === 'true';

// If exporting directly to HoneyHive (instead of via OTel Collector), attach HoneyHive headers
const headers = {};
if (process.env.HONEYHIVE_API_KEY && otlpEndpoint.includes('honeyhive.ai')) {
  headers['Authorization'] = `Bearer ${process.env.HONEYHIVE_API_KEY}`;
  headers['hh-project'] = process.env.HONEYHIVE_PROJECT || 'mini-genai-demo';
  headers['hh-source'] = process.env.HONEYHIVE_SOURCE || 'dev';
}

const otlpExporter = new OTLPTraceExporter({
  url: otlpEndpoint,
  headers,
});

const spanProcessors = [new BatchSpanProcessor(otlpExporter)];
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
