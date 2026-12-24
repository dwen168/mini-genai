import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config } from '../config.js';
import { createRequestLogger } from './requestLogger.js';
import {
  listRecentTraces,
  getTraceSpans,
  listSessions,
  getSessionTimeline,
  checkAndConsumeDailyQuota,
  recordTenantTokenUsage,
  listTenantFinOpsSummary,
  upsertTenantQuota,
  resetTenantDailyUsage,
  recordUsageEvent,
  getFinOpsAnalytics,
  getEvalAnalytics,
  getGuardrailsAnalytics,
  listRegisteredAgents,
  deleteInfraDemoData,
} from '../db/localDb.js';
import { verifyGuardrailToken } from '../security/attestation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'genai-gateway';
const INSTANCE_ID = process.env.GATEWAY_INSTANCE_ID || 'gw-1';
const GATEWAY_LB_URL = process.env.GATEWAY_LB_URL || 'http://localhost:4000';
const PORT = config.services.gatewayPort;
const GUARDRAILS_URL = config.services.guardrailsUrl;
const LLM_PROXY_URL = config.services.llmProxyUrl;
const EVAL_URL = config.services.evalUrl;
const tracer = trace.getTracer(SERVICE_NAME);

// Simple per-workspace sliding-window rate limiter (1 minute window)
const workspaceRequests = new Map();

function checkRateLimit(workspaceId, limitOverride) {
  const limit = Number(limitOverride || config.gateway.rateLimitRpm);
  const now = Date.now();
  const windowStart = now - 60_000;
  const timestamps = (workspaceRequests.get(workspaceId) || []).filter((t) => t > windowStart);
  if (timestamps.length >= limit) {
    workspaceRequests.set(workspaceId, timestamps);
    return { allowed: false, limit, current: timestamps.length };
  }
  timestamps.push(now);
  workspaceRequests.set(workspaceId, timestamps);
  return { allowed: true, limit, current: timestamps.length };
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use((_req, res, next) => {
  res.setHeader('x-gateway-instance', INSTANCE_ID);
  next();
});
app.use(express.static(path.join(__dirname, '../../public')));
app.use(createRequestLogger(SERVICE_NAME));

async function forwardJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  return { status: res.status, ok: res.ok, data };
}

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: SERVICE_NAME,
    instanceId: INSTANCE_ID,
    port: PORT,
    pid: process.pid,
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
    uptimeSec: Math.round(process.uptime()),
    contentInspection: false,
    rateLimitRpm: config.gateway.rateLimitRpm,
    downstream: {
      guardrails: GUARDRAILS_URL,
      llmProxy: LLM_PROXY_URL,
      eval: EVAL_URL,
    },
  });
});

app.get('/v1/models', async (_req, res) => {
  try {
    const result = await forwardJson(`${LLM_PROXY_URL}/v1/models`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `LLM Proxy unreachable: ${err.message}` } });
  }
});

app.get('/v1/guardrails/templates', async (req, res) => {
  try {
    const qs = req.query.includeBaseline === 'true' ? '?includeBaseline=true' : '';
    const result = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/templates${qs}`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Guardrails service unreachable: ${err.message}` } });
  }
});

app.get('/v1/guardrails/templates/:name', async (req, res) => {
  try {
    const result = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/templates/${encodeURIComponent(req.params.name)}`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Guardrails service unreachable: ${err.message}` } });
  }
});

app.put('/v1/guardrails/templates/:name', async (req, res) => {
  try {
    const result = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/templates/${encodeURIComponent(req.params.name)}`, {
      method: 'PUT',
      body: JSON.stringify(req.body || {}),
    });
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Guardrails service unreachable: ${err.message}` } });
  }
});

app.post('/v1/guardrails/evaluate', async (req, res) => {
  try {
    const result = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/evaluate`, {
      method: 'POST',
      body: JSON.stringify(req.body || {}),
    });
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Guardrails service unreachable: ${err.message}` } });
  }
});

app.get('/v1/guardrails/config', async (_req, res) => {
  try {
    const result = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/config`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Guardrails service unreachable: ${err.message}` } });
  }
});

app.put('/v1/guardrails/config', async (req, res) => {
  try {
    const result = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/config`, {
      method: 'PUT',
      body: JSON.stringify(req.body || {}),
    });
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Guardrails service unreachable: ${err.message}` } });
  }
});

app.post('/v1/eval/offline', async (req, res) => {
  try {
    const result = await forwardJson(`${EVAL_URL}/v1/eval/offline`, {
      method: 'POST',
      body: JSON.stringify(req.body || {}),
    });
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Eval service unreachable: ${err.message}` } });
  }
});

app.get('/v1/eval/config', async (_req, res) => {
  try {
    const result = await forwardJson(`${EVAL_URL}/v1/eval/config`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Eval service unreachable: ${err.message}` } });
  }
});

app.put('/v1/eval/config', async (req, res) => {
  try {
    const result = await forwardJson(`${EVAL_URL}/v1/eval/config`, {
      method: 'PUT',
      body: JSON.stringify(req.body || {}),
    });
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Eval service unreachable: ${err.message}` } });
  }
});

app.get('/v1/eval/datasets', async (_req, res) => {
  try {
    const result = await forwardJson(`${EVAL_URL}/v1/eval/datasets`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Eval service unreachable: ${err.message}` } });
  }
});

app.get('/v1/eval/datasets/:name', async (req, res) => {
  try {
    const result = await forwardJson(`${EVAL_URL}/v1/eval/datasets/${encodeURIComponent(req.params.name)}`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Eval service unreachable: ${err.message}` } });
  }
});

app.put('/v1/eval/datasets/:name', async (req, res) => {
  try {
    const result = await forwardJson(`${EVAL_URL}/v1/eval/datasets/${encodeURIComponent(req.params.name)}`, {
      method: 'PUT',
      body: JSON.stringify(req.body || {}),
    });
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Eval service unreachable: ${err.message}` } });
  }
});

app.get('/v1/eval/runs', async (_req, res) => {
  try {
    const result = await forwardJson(`${EVAL_URL}/v1/eval/runs`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Eval service unreachable: ${err.message}` } });
  }
});

app.get('/v1/console/eval-analytics', (_req, res) => {
  res.json(getEvalAnalytics());
});

app.get('/v1/console/guardrails-analytics', (_req, res) => {
  res.json(getGuardrailsAnalytics());
});

// Console APIs: live service health + local SQLite trace explorer
app.get('/v1/console/health', async (_req, res) => {
  const targets = [
    { name: 'genai-gateway', url: `http://localhost:${PORT}/health` },
    { name: 'genai-guardrails', url: `${GUARDRAILS_URL}/health` },
    { name: 'genai-llm-proxy', url: `${LLM_PROXY_URL}/health` },
    { name: 'genai-eval', url: `${EVAL_URL}/health` },
    { name: 'genai-cm', url: `${config.services.cmUrl}/health` },
    { name: 'genai-registry', url: `${config.services.registryUrl}/health` },
    { name: 'genai-app-registry', url: `${config.services.appRegistryUrl}/health` },
    { name: 'genai-otel-collector', url: `${config.services.otelCollectorUrl}/health` },
    { name: 'genai-agent', url: `${config.services.agentUrl}/health` },
  ];
  const results = await Promise.all(
    targets.map(async (t) => {
      try {
        const r = await fetch(t.url, { signal: AbortSignal.timeout(1500) });
        const data = await r.json();
        return { name: t.name, ok: r.ok, ...data };
      } catch (err) {
        return { name: t.name, ok: false, status: 'down', error: err.message };
      }
    })
  );
  res.json({ services: results });
});

async function probeJson(url, timeoutMs = 1000) {
  const start = performance.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, latencyMs: Math.round(performance.now() - start), data };
  } catch (err) {
    return { ok: false, latencyMs: Math.round(performance.now() - start), error: err.message };
  }
}

app.get('/v1/console/infra', async (_req, res) => {
  const serviceTargets = [
    { name: 'genai-llm-proxy', port: config.services.llmProxyPort, url: `${LLM_PROXY_URL}/health`, role: 'Model router · 1 instance' },
    { name: 'genai-eval', port: config.services.evalPort, url: `${EVAL_URL}/health`, role: 'Evaluation · 1 instance' },
    { name: 'genai-registry', port: config.services.registryPort, url: `${config.services.registryUrl}/health`, role: 'Agent directory · 1 instance' },
    { name: 'genai-app-registry', port: config.services.appRegistryPort, url: `${config.services.appRegistryUrl}/health`, role: 'App directory · 1 instance' },
    { name: 'genai-otel-collector', port: config.services.otelCollectorPort, url: `${config.services.otelCollectorUrl}/health`, role: 'Telemetry ingest · 1 instance' },
    { name: 'genai-cm', port: config.services.cmPort, url: `${config.services.cmUrl}/health`, role: 'Conversation manager -> agents' },
  ];

  const registeredAgents = listRegisteredAgents({ enabledOnly: true });
  const uniqueHealthUrls = new Map();
  for (const a of registeredAgents) {
    const hUrl = a.healthUrl || (a.endpointUrl ? `${a.endpointUrl.replace(/\/+$/, '')}/health` : '');
    if (hUrl && !uniqueHealthUrls.has(hUrl)) uniqueHealthUrls.set(hUrl, a.agentId);
  }

  const [gwLbRes, grLbRes, svcResults, agentResults] = await Promise.all([
    probeJson(`${GATEWAY_LB_URL}/lb/status`),
    probeJson(`${GUARDRAILS_URL}/lb/status`),
    Promise.all(serviceTargets.map(async (t) => ({ ...t, ...(await probeJson(t.url)) }))),
    Promise.all(
      Array.from(uniqueHealthUrls.entries()).map(async ([url, label]) => ({
        label,
        url,
        ...(await probeJson(url, 700)),
      }))
    ),
  ]);

  const dbPath = process.env.LOCAL_DB_PATH || path.join(__dirname, '../../data/platform.db');
  const walPath = `${dbPath}-wal`;
  const dbMb = fs.existsSync(dbPath) ? Number((fs.statSync(dbPath).size / 1048576).toFixed(1)) : 0;
  const walMb = fs.existsSync(walPath) ? Number((fs.statSync(walPath).size / 1048576).toFixed(1)) : 0;

  res.json({
    servedBy: {
      instanceId: INSTANCE_ID,
      port: PORT,
      pid: process.pid,
    },
    gatewayLb: gwLbRes.ok ? gwLbRes.data : null,
    guardrailsLb: grLbRes.ok ? grLbRes.data : null,
    services: svcResults,
    agents: {
      registeredCount: registeredAgents.length,
      processesUp: agentResults.filter((a) => a.ok).length,
      processesTotal: agentResults.length,
      details: agentResults,
    },
    datastore: {
      mode: 'WAL',
      dbMb,
      walMb,
    },
    host: {
      cpus: os.cpus().length,
      load1m: Number(os.loadavg()[0].toFixed(2)),
      platform: `${os.type()} ${os.arch()}`,
    },
  });
});

app.post('/v1/console/infra/drain/:id', async (req, res) => {
  try {
    const r = await forwardJson(`${GATEWAY_LB_URL}/lb/backends/${encodeURIComponent(req.params.id)}/drain`, { method: 'POST' });
    res.status(r.status).json(r.data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/v1/console/infra/undrain/:id', async (req, res) => {
  try {
    const r = await forwardJson(`${GATEWAY_LB_URL}/lb/backends/${encodeURIComponent(req.params.id)}/undrain`, { method: 'POST' });
    res.status(r.status).json(r.data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.put('/v1/console/infra/strategy', async (req, res) => {
  try {
    const r = await forwardJson(`${GATEWAY_LB_URL}/lb/strategy`, {
      method: 'PUT',
      body: JSON.stringify(req.body || {}),
    });
    res.status(r.status).json(r.data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.delete('/v1/console/infra/demo-data', (_req, res) => {
  try {
    const result = deleteInfraDemoData();
    res.json({ deleted: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/v1/console/traces', (req, res) => {
  const limit = Number(req.query.limit || 30);
  res.json({ data: listRecentTraces(limit) });
});

app.get('/v1/console/traces/:traceId', (req, res) => {
  const spans = getTraceSpans(req.params.traceId);
  res.json({ traceId: req.params.traceId, spans });
});

app.get('/v1/console/sessions', (req, res) => {
  const limit = Number(req.query.limit || 30);
  res.json({ data: listSessions(limit) });
});

app.get('/v1/console/sessions/:sessionId', (req, res) => {
  const turns = getSessionTimeline(req.params.sessionId);
  res.json({ sessionId: req.params.sessionId, turnCount: turns.length, turns });
});

app.get('/v1/console/proxy-config', async (_req, res) => {
  let models = [];
  let providers = {
    ollama: { baseUrl: config.providers.ollama.baseUrl, configured: true },
    openai: { baseUrl: config.providers.openai.baseUrl, configured: Boolean(config.providers.openai.apiKey) },
    google: { baseUrl: config.providers.google.baseUrl, configured: Boolean(config.providers.google.apiKey) },
  };
  try {
    const [mRes, pRes] = await Promise.all([
      forwardJson(`${LLM_PROXY_URL}/v1/models`),
      forwardJson(`${LLM_PROXY_URL}/v1/proxy/providers`),
    ]);
    models = mRes.data?.data || [];
    if (pRes.ok) providers = pRes.data;
  } catch {
    // fallback to gateway defaults
  }
  res.json({
    rateLimitRpm: config.gateway.rateLimitRpm,
    defaultFallbackModel: config.gateway.defaultFallbackModel,
    defaultRetries: config.gateway.defaultRetries ?? 1,
    onlineEvalEnabled: config.eval.onlineEnabled,
    providers,
    models,
  });
});

app.put('/v1/console/proxy-config', async (req, res) => {
  const { rateLimitRpm, defaultFallbackModel, defaultRetries, onlineEvalEnabled, ollamaBaseUrl, openai, google } = req.body || {};
  if (rateLimitRpm != null) config.gateway.rateLimitRpm = Math.max(1, Number(rateLimitRpm));
  if (defaultFallbackModel != null) config.gateway.defaultFallbackModel = String(defaultFallbackModel);
  if (defaultRetries != null) config.gateway.defaultRetries = Math.max(0, Number(defaultRetries));
  if (onlineEvalEnabled != null) config.eval.onlineEnabled = Boolean(onlineEvalEnabled);
  if (ollamaBaseUrl) config.providers.ollama.baseUrl = String(ollamaBaseUrl);

  try {
    await forwardJson(`${LLM_PROXY_URL}/v1/proxy/providers`, {
      method: 'PUT',
      body: JSON.stringify({
        ollama: ollamaBaseUrl ? { baseUrl: ollamaBaseUrl } : undefined,
        openai,
        google,
      }),
    });
  } catch {
    // ignore if proxy unreachable
  }

  res.json({
    saved: true,
    rateLimitRpm: config.gateway.rateLimitRpm,
    defaultFallbackModel: config.gateway.defaultFallbackModel,
    defaultRetries: config.gateway.defaultRetries,
    onlineEvalEnabled: config.eval.onlineEnabled,
    ollamaBaseUrl: config.providers.ollama.baseUrl,
  });
});

// Proxy Agent Registry endpoints for Console UI & external callers
app.get('/v1/registry/agents', async (req, res) => {
  try {
    const qs = new URLSearchParams(req.query).toString();
    const url = `${config.services.registryUrl}/v1/registry/agents${qs ? `?${qs}` : ''}`;
    const r = await forwardJson(url);
    return res.status(r.status).json(r.data);
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.post('/v1/registry/agents', async (req, res) => {
  try {
    const r = await forwardJson(`${config.services.registryUrl}/v1/registry/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}),
    });
    return res.status(r.status).json(r.data);
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.put('/v1/registry/agents/:agentId', async (req, res) => {
  try {
    const r = await forwardJson(`${config.services.registryUrl}/v1/registry/agents/${encodeURIComponent(req.params.agentId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}),
    });
    return res.status(r.status).json(r.data);
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.delete('/v1/registry/agents/:agentId', async (req, res) => {
  try {
    const r = await forwardJson(`${config.services.registryUrl}/v1/registry/agents/${encodeURIComponent(req.params.agentId)}`, {
      method: 'DELETE',
    });
    return res.status(r.status).json(r.data);
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.get('/v1/registry/apps', async (req, res) => {
  try {
    const qs = new URLSearchParams(req.query).toString();
    const url = `${config.services.appRegistryUrl}/v1/registry/apps${qs ? `?${qs}` : ''}`;
    const r = await forwardJson(url);
    return res.status(r.status).json(r.data);
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.post('/v1/registry/apps', async (req, res) => {
  try {
    const r = await forwardJson(`${config.services.appRegistryUrl}/v1/registry/apps`, {
      method: 'POST',
      body: JSON.stringify(req.body || {}),
    });
    return res.status(r.status).json(r.data);
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.put('/v1/registry/apps/:appId', async (req, res) => {
  try {
    const r = await forwardJson(`${config.services.appRegistryUrl}/v1/registry/apps/${encodeURIComponent(req.params.appId)}`, {
      method: 'PUT',
      body: JSON.stringify(req.body || {}),
    });
    return res.status(r.status).json(r.data);
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.delete('/v1/registry/apps/:appId', async (req, res) => {
  try {
    const r = await forwardJson(`${config.services.appRegistryUrl}/v1/registry/apps/${encodeURIComponent(req.params.appId)}`, {
      method: 'DELETE',
    });
    return res.status(r.status).json(r.data);
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

// FinOps Control Plane APIs (Daily Tenant Quotas & Token/Cost Metering)
app.get('/v1/finops/quotas', (_req, res) => {
  return res.json(listTenantFinOpsSummary());
});

app.put('/v1/finops/quotas/:workspaceId', (req, res) => {
  const workspaceId = String(req.params.workspaceId || '').trim();
  const { dailyRequestLimit, enabled = true } = req.body || {};
  if (!workspaceId || dailyRequestLimit === undefined || Number.isNaN(Number(dailyRequestLimit))) {
    return res.status(400).json({ error: { message: 'workspaceId and numeric dailyRequestLimit are required.' } });
  }
  const saved = upsertTenantQuota({ workspaceId, dailyRequestLimit: Number(dailyRequestLimit), enabled });
  return res.json({ saved: true, quota: saved });
});

app.post('/v1/finops/usage/:workspaceId/reset', (req, res) => {
  const result = resetTenantDailyUsage(req.params.workspaceId);
  return res.json(result);
});

app.get('/v1/finops/analytics', (_req, res) => {
  return res.json(getFinOpsAnalytics());
});

/**
 * Portkey-style LLM Gateway:
 * - Multi-tenant headers (x-business-unit, x-client-id, x-workspace-id)
 * - Workspace rate limiting (429)
 * - Routing + Retry + Fallback via genai-llm-proxy
 * - NO content inspection (caller-invoked guardrails architecture)
 */
app.post('/v1/chat/completions', async (req, res) => {
  return tracer.startActiveSpan('genai.gateway.chat_completion', async (span) => {
    const traceId = span.spanContext().traceId;
    try {
      const businessUnit = req.header('x-business-unit') || 'default-bu';
      const clientId = req.header('x-client-id') || 'default-client';
      const workspaceId = req.header('x-workspace-id') || 'ws-default';
      const rateLimitOverride = req.header('x-rate-limit-rpm');

      span.setAttribute('tenant.business_unit', businessUnit);
      span.setAttribute('tenant.client_id', clientId);
      span.setAttribute('tenant.workspace_id', workspaceId);

      // 1. Workspace Rate Limit Check
      const rateCheck = checkRateLimit(workspaceId, rateLimitOverride);
      if (!rateCheck.allowed) {
        span.setAttribute('gateway.rate_limited', true);
        return res.status(429).json({
          error: {
            type: 'rate_limit_exceeded',
            message: `Workspace "${workspaceId}" exceeded ${rateCheck.limit} requests/min`,
          },
          traceId,
        });
      }

      const {
        model = 'mock/demo',
        fallbackModel = config.gateway.defaultFallbackModel,
        retries = config.gateway.defaultRetries ?? 1,
        messages,
        temperature,
        agent_id: agentId = 'default-agent',
        session_id: sessionId = 'default-session',
      } = req.body || {};

      if (!Array.isArray(messages) || messages.length === 0) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'Missing messages array' });
        return res.status(400).json({
          error: { message: 'Request body must include a non-empty "messages" array.' },
          traceId,
        });
      }

      span.setAttribute('agent.id', agentId);
      span.setAttribute('session.id', sessionId);
      span.setAttribute('llm.requested_model', model);

      // 1a. FinOps Daily Tenant Quota Check (cuts off LLM authorization before Guardrails L2 / Proxy)
      let quotaCheck = null;
      if (agentId !== 'offline-eval-runner' && agentId !== 'eval-llm-judge') {
        quotaCheck = checkAndConsumeDailyQuota(workspaceId);
        span.setAttribute('finops.daily_limit', quotaCheck.limit);
        span.setAttribute('finops.daily_used', quotaCheck.used);
        if (!quotaCheck.allowed) {
          span.setAttribute('finops.quota_exceeded', true);
          recordUsageEvent({
            traceId,
            sessionId,
            workspaceId,
            businessUnit,
            agentId,
            model,
            statusCode: 429,
            blockedReason: 'daily_quota_exceeded',
          });
          return res.status(429).json({
            error: {
              type: 'daily_quota_exceeded',
              message: `Workspace "${workspaceId}" exceeded daily FinOps quota (${quotaCheck.used}/${quotaCheck.limit} requests on ${quotaCheck.date}). LLM authorization cut off.`,
            },
            quota: quotaCheck,
            traceId,
          });
        }
      }

      // 1b. Hybrid Guardrail Enforcement:
      // If caller presents a valid signed x-guardrail-token (from @mini-genai/sdk -> genai-guardrails),
      // skip duplicate baseline check; otherwise Gateway forcibly enforces baseline inline.
      const guardrailToken = req.header('x-guardrail-token');
      const attestation = verifyGuardrailToken(guardrailToken, messages);
      let effectiveMessages = messages;
      let guardrailMode = 'attested_by_sdk';

      if (!attestation.valid) {
        guardrailMode = 'gateway_enforced_baseline';
        span.setAttribute('guardrail.attestation_reason', attestation.reason);
        const baselineInRes = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/evaluate`, {
          method: 'POST',
          body: JSON.stringify({
            messages,
            direction: 'input',
            agent_id: agentId,
            session_id: sessionId,
            guardrails: { template: 'baseline' },
          }),
        });
        if (!baselineInRes.ok || !baselineInRes.data.allowed) {
          span.setAttribute('guardrail.blocked', true);
          recordUsageEvent({
            traceId,
            sessionId,
            workspaceId,
            businessUnit,
            agentId,
            model,
            statusCode: baselineInRes.ok ? 403 : baselineInRes.status,
            guardrailMode,
            blockedReason: (baselineInRes.data?.reasons || []).join('; ') || 'baseline_input_block',
          });
          return res.status(baselineInRes.ok ? 403 : baselineInRes.status).json({
            error: {
              type: 'guardrail_violation',
              message: `Blocked by Gateway mandatory baseline guardrails: ${(baselineInRes.data?.reasons || []).join('; ') || baselineInRes.data?.error?.message}`,
            },
            guardrails: { input: baselineInRes.data },
            guardrailMode,
            traceId,
          });
        }
        effectiveMessages = baselineInRes.data.sanitizedMessages || messages;
      }
      span.setAttribute('guardrail.mode', guardrailMode);

      // 2. Route to LLM Proxy Service (with internal auth token + retry & fallback)
      const proxyRes = await forwardJson(`${LLM_PROXY_URL}/v1/proxy/completions`, {
        method: 'POST',
        headers: { 'x-platform-internal-token': config.security.internalToken },
        body: JSON.stringify({
          model,
          fallbackModel,
          retries,
          messages: effectiveMessages,
          temperature,
          agent_id: agentId,
          session_id: sessionId,
          tenant: { businessUnit, clientId, workspaceId },
        }),
      });
      if (!proxyRes.ok) {
        return res.status(proxyRes.status).json({ ...proxyRes.data, traceId });
      }
      const llmResult = proxyRes.data;

      if (guardrailMode === 'gateway_enforced_baseline') {
        const baselineOutRes = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/evaluate`, {
          method: 'POST',
          body: JSON.stringify({
            text: llmResult.content || '',
            direction: 'output',
            agent_id: agentId,
            session_id: sessionId,
            guardrails: { template: 'baseline' },
          }),
        });
        if (!baselineOutRes.ok || !baselineOutRes.data.allowed) {
          span.setAttribute('guardrail.output_blocked', true);
          return res.status(baselineOutRes.ok ? 403 : baselineOutRes.status).json({
            error: {
              type: 'guardrail_violation',
              message: `Output blocked by Gateway mandatory baseline guardrails: ${(baselineOutRes.data?.reasons || []).join('; ') || baselineOutRes.data?.error?.message}`,
            },
            guardrails: { output: baselineOutRes.data },
            guardrailMode,
            traceId,
          });
        }
        if (baselineOutRes.data.sanitizedText !== undefined) {
          llmResult.content = baselineOutRes.data.sanitizedText;
        }
      }

      if (llmResult.fallbackUsed) {
        span.setAttribute('llm.fallback_used', true);
        span.setAttribute('llm.fallback_from', llmResult.fallbackFrom);
      }

      let estimatedCostUsd = 0;
      const totalTokens = Number(llmResult.usage?.total_tokens || 0);
      const ratePer1k = llmResult.provider === 'openai' ? 0.005 : llmResult.provider === 'google' ? 0.002 : 0.0005;
      estimatedCostUsd = Number(((totalTokens / 1000) * ratePer1k).toFixed(6));
      if (quotaCheck) {
        recordTenantTokenUsage(workspaceId, { totalTokens, estimatedCostUsd });
      }
      recordUsageEvent({
        traceId,
        sessionId,
        workspaceId,
        businessUnit,
        agentId,
        model: llmResult.modelId || model,
        provider: llmResult.provider || '',
        promptTokens: llmResult.usage?.prompt_tokens || 0,
        completionTokens: llmResult.usage?.completion_tokens || 0,
        totalTokens,
        estimatedCostUsd,
        latencyMs: llmResult.latencyMs || 0,
        statusCode: 200,
        guardrailMode,
      });

      // 3. Async Online Eval (fire-and-forget)
      if (config.eval.onlineEnabled && agentId !== 'offline-eval-runner' && agentId !== 'eval-llm-judge') {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user');
        fetch(`${EVAL_URL}/v1/eval/online`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            traceId,
            agentId,
            sessionId,
            model: llmResult.modelId,
            prompt: lastUser?.content || '',
            response: llmResult.content,
            latencyMs: llmResult.latencyMs,
          }),
        }).catch(() => {});
      }

      return res.json({
        id: `chatcmpl-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: llmResult.modelId,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: llmResult.content,
            },
            finish_reason: 'stop',
          },
        ],
        usage: llmResult.usage,
        platform_meta: {
          traceId,
          tenant: { businessUnit, clientId, workspaceId },
          rateLimit: { limit: rateCheck.limit, remaining: Math.max(0, rateCheck.limit - rateCheck.current) },
          provider: llmResult.provider,
          latencyMs: llmResult.latencyMs,
          fallbackUsed: Boolean(llmResult.fallbackUsed),
          fallbackFrom: llmResult.fallbackFrom || null,
          attempts: llmResult.attempts || 1,
          guardrailMode,
          ...(quotaCheck ? { finops: { dailyLimit: quotaCheck.limit, dailyUsed: quotaCheck.used, remaining: quotaCheck.remaining } } : {}),
        },
      });
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      return res.status(502).json({
        error: {
          type: 'gateway_error',
          message: err.message || 'Gateway routing error',
        },
        traceId,
      });
    } finally {
      span.end();
    }
  });
});

app.listen(PORT, () => {
  console.log(`🚀 ${SERVICE_NAME} listening on http://localhost:${PORT} (Portkey-style: no content inspection)`);
  console.log(`   -> LLM Proxy:  ${LLM_PROXY_URL}`);
  console.log(`   -> Guardrails: ${GUARDRAILS_URL} (caller-invoked proxy)`);
  console.log(`   -> Eval:       ${EVAL_URL}`);
});
