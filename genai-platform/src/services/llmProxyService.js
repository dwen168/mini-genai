import express from 'express';
import cors from 'cors';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config, MODEL_CATALOG } from '../config.js';
import { invokeLLM } from '../proxy/llmProxy.js';
import { createRequestLogger } from './requestLogger.js';

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'genai-llm-proxy';
const PORT = config.services.llmProxyPort;
const tracer = trace.getTracer(SERVICE_NAME);

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(createRequestLogger(SERVICE_NAME));

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: SERVICE_NAME,
    port: PORT,
  });
});

function withDynamicConfigured(models) {
  return models.map((m) => {
    if (m.provider === 'openai') return { ...m, configured: Boolean(config.providers.openai.apiKey) };
    if (m.provider === 'google') return { ...m, configured: Boolean(config.providers.google.apiKey) };
    return m;
  });
}

async function getDynamicModels() {
  const nonOllamaModels = withDynamicConfigured(MODEL_CATALOG.filter((m) => m.provider !== 'ollama'));
  try {
    const res = await fetch(`${config.providers.ollama.baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const ollamaModels = (data.models || []).map((m) => ({
      id: `ollama/${m.name}`,
      provider: 'ollama',
      model: m.name,
      description: `Local Ollama (${m.details?.parameter_size || 'local'})`,
      configured: true,
    }));
    return [nonOllamaModels[0], ...ollamaModels, ...nonOllamaModels.slice(1)];
  } catch {
    return withDynamicConfigured(MODEL_CATALOG);
  }
}

app.get('/v1/proxy/providers', (_req, res) => {
  res.json({
    ollama: { baseUrl: config.providers.ollama.baseUrl, configured: true },
    openai: { baseUrl: config.providers.openai.baseUrl, configured: Boolean(config.providers.openai.apiKey) },
    google: { baseUrl: config.providers.google.baseUrl, configured: Boolean(config.providers.google.apiKey) },
  });
});

app.put('/v1/proxy/providers', (req, res) => {
  const { openai, google, ollama } = req.body || {};
  if (openai) {
    if (openai.apiKey !== undefined && openai.apiKey !== '') config.providers.openai.apiKey = String(openai.apiKey);
    if (openai.baseUrl) config.providers.openai.baseUrl = String(openai.baseUrl);
  }
  if (google) {
    if (google.apiKey !== undefined && google.apiKey !== '') config.providers.google.apiKey = String(google.apiKey);
    if (google.baseUrl) config.providers.google.baseUrl = String(google.baseUrl);
  }
  if (ollama?.baseUrl) {
    config.providers.ollama.baseUrl = String(ollama.baseUrl);
  }
  res.json({
    saved: true,
    ollama: { baseUrl: config.providers.ollama.baseUrl, configured: true },
    openai: { baseUrl: config.providers.openai.baseUrl, configured: Boolean(config.providers.openai.apiKey) },
    google: { baseUrl: config.providers.google.baseUrl, configured: Boolean(config.providers.google.apiKey) },
  });
});

app.get('/v1/models', async (_req, res) => {
  const data = await getDynamicModels();
  res.json({
    object: 'list',
    data,
  });
});

app.post('/v1/proxy/completions', async (req, res) => {
  return tracer.startActiveSpan('llm_proxy.service.completions', async (span) => {
    const traceId = span.spanContext().traceId;
    try {
      const token = req.header('x-platform-internal-token');
      if (token !== config.security.internalToken) {
        span.setAttribute('proxy.auth_rejected', true);
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'Direct proxy access forbidden' });
        return res.status(403).json({
          error: {
            type: 'direct_proxy_forbidden',
            message: 'Direct access to genai-llm-proxy is forbidden. Route requests through genai-gateway (:4000).',
          },
          traceId,
        });
      }

      const {
        model = 'mock/demo',
        fallbackModel,
        retries = 1,
        messages,
        temperature,
        agent_id: agentId = 'default-agent',
        session_id: sessionId = 'default-session',
        tenant = {},
      } = req.body || {};

      if (!Array.isArray(messages) || messages.length === 0) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'Missing messages array' });
        return res.status(400).json({
          error: { message: 'Request body must include a non-empty "messages" array.' },
          traceId,
        });
      }

      const result = await invokeLLM({
        modelId: model,
        fallbackModel,
        retries,
        messages,
        temperature,
        metadata: {
          agentId,
          sessionId,
          businessUnit: tenant.businessUnit,
          clientId: tenant.clientId,
          workspaceId: tenant.workspaceId,
        },
      });

      return res.json({ ...result, traceId });
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      return res.status(502).json({
        error: {
          type: 'proxy_error',
          message: err.message || 'Upstream LLM provider error',
        },
        traceId,
      });
    } finally {
      span.end();
    }
  });
});

app.listen(PORT, () => {
  console.log(`🔀 ${SERVICE_NAME} listening on http://localhost:${PORT}`);
});
