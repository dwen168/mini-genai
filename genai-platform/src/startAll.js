import { spawn } from 'node:child_process';

const services = [
  { name: 'genai-otel-collector', entry: './src/services/otelCollectorService.js', instrument: false },
  { name: 'genai-guardrails', entry: './src/services/guardrailsService.js', instrument: true },
  { name: 'genai-llm-proxy', entry: './src/services/llmProxyService.js', instrument: true },
  { name: 'genai-eval', entry: './src/services/evalService.js', instrument: true },
  { name: 'genai-registry', entry: './src/services/registryService.js', instrument: true },
  { name: 'genai-gateway', entry: './src/services/gatewayService.js', instrument: true },
  { name: 'genai-cm', entry: './src/services/cmService.js', instrument: true },
];

const children = [];

for (const svc of services) {
  const args = svc.instrument
    ? ['--import', './src/telemetry/instrumentation.js', svc.entry]
    : [svc.entry];
  const child = spawn(
    process.execPath,
    args,
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        OTEL_SERVICE_NAME: svc.name,
      },
    }
  );
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      console.error(`[startAll] ${svc.name} exited with code ${code}`);
    }
  });
  children.push(child);
}

const shutdown = (signal) => {
  for (const child of children) {
    if (!child.killed) {
      child.kill(signal);
    }
  }
  process.exit(0);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
