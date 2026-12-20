import { spawn } from 'node:child_process';

const services = [
  { name: 'genai-guardrails', entry: './src/services/guardrailsService.js' },
  { name: 'genai-llm-proxy', entry: './src/services/llmProxyService.js' },
  { name: 'genai-eval', entry: './src/services/evalService.js' },
  { name: 'genai-registry', entry: './src/services/registryService.js' },
  { name: 'genai-gateway', entry: './src/services/gatewayService.js' },
  { name: 'genai-cm', entry: './src/services/cmService.js' },
];

const children = [];

for (const svc of services) {
  const child = spawn(
    process.execPath,
    ['--import', './src/telemetry/instrumentation.js', svc.entry],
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
