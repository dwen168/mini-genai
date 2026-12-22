import path from 'node:path';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import resourcesPkg from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

const { Resource } = resourcesPkg;

let startedSdk = null;

/**
 * Initializes OpenTelemetry NodeSDK for standalone agents.
 * Must be imported before express/http so auto-instrumentations can hook them.
 */
export function initAgentTelemetry(options = {}) {
  if (startedSdk) return startedSdk;
  if (process.env.OTEL_OTLP_ENABLED === 'false') return null;

  const serviceName =
    options.serviceName ||
    process.env.OTEL_SERVICE_NAME ||
    path.basename(process.cwd()) ||
    'genai-agent';
  const otlpEndpoint =
    options.otlpEndpoint ||
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT ||
    'http://localhost:4318/v1/traces';

  const otlpExporter = new OTLPTraceExporter({ url: otlpEndpoint });
  const sdk = new NodeSDK({
    resource: new Resource({
      [ATTR_SERVICE_NAME]: serviceName,
      [ATTR_SERVICE_VERSION]: '0.1.0',
    }),
    spanProcessors: [new BatchSpanProcessor(otlpExporter, { scheduledDelayMillis: 400 })],
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-http': {
          ignoreIncomingRequestHook: (req) => {
            const url = req.url || '';
            return url === '/' || url === '/favicon.ico' || url.startsWith('/health');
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
  startedSdk = sdk;

  const shutdown = () => {
    sdk.shutdown().finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  return sdk;
}

initAgentTelemetry();
