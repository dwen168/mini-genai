import express from 'express';
import cors from 'cors';
import { trace } from '@opentelemetry/api';
import { config } from '../config.js';
import { createRequestLogger } from './requestLogger.js';
import {
  listRegisteredAgents,
  getRegisteredAgent,
  upsertRegisteredAgent,
  deleteRegisteredAgent,
} from '../db/localDb.js';

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'genai-registry';
const PORT = config.services.registryPort;
const tracer = trace.getTracer(SERVICE_NAME);

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(createRequestLogger(SERVICE_NAME));

async function probeHealth(url) {
  if (!url) return 'unknown';
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1200) });
    return res.ok ? 'up' : 'down';
  } catch {
    return 'down';
  }
}

app.get('/health', (_req, res) => {
  const agents = listRegisteredAgents();
  res.json({
    status: 'ok',
    service: SERVICE_NAME,
    port: PORT,
    registeredAgents: agents.length,
  });
});

app.get('/v1/registry/agents', async (req, res) => {
  const enabledOnly = req.query.enabledOnly === 'true';
  const cmRoutableOnly = req.query.cmRoutableOnly === 'true';
  const checkHealth = req.query.checkHealth === 'true';

  const agents = listRegisteredAgents({ enabledOnly, cmRoutableOnly });
  if (!checkHealth) {
    return res.json({ agents });
  }

  // Deduplicate health URLs (e.g. tenant-agent hosts 3 agents on :4005)
  const uniqueUrls = [...new Set(agents.map((a) => a.healthUrl).filter(Boolean))];
  const statusMap = new Map();
  await Promise.all(
    uniqueUrls.map(async (u) => {
      statusMap.set(u, await probeHealth(u));
    })
  );

  return res.json({
    agents: agents.map((a) => ({
      ...a,
      healthStatus: statusMap.get(a.healthUrl) || 'unknown',
    })),
  });
});

app.get('/v1/registry/agents/:agentId', (req, res) => {
  const agent = getRegisteredAgent(req.params.agentId);
  if (!agent) {
    return res.status(404).json({ error: { message: `Agent "${req.params.agentId}" not found in registry.` } });
  }
  return res.json({ agent });
});

app.post('/v1/registry/agents', (req, res) => {
  const body = req.body || {};
  const agentId = String(body.agentId || '').trim();
  if (!agentId || !body.endpointUrl) {
    return res.status(400).json({ error: { message: 'agentId and endpointUrl are required.' } });
  }
  const saved = upsertRegisteredAgent({ ...body, agentId });
  return res.status(201).json({ saved: true, agent: saved });
});

app.put('/v1/registry/agents/:agentId', (req, res) => {
  const agentId = String(req.params.agentId || '').trim();
  const body = req.body || {};
  if (!agentId) {
    return res.status(400).json({ error: { message: 'agentId is required.' } });
  }
  const existing = getRegisteredAgent(agentId);
  if (!existing && !body.endpointUrl) {
    return res.status(400).json({ error: { message: 'endpointUrl is required when creating a new agent.' } });
  }
  const saved = upsertRegisteredAgent({ ...body, agentId });
  return res.json({ saved: true, agent: saved });
});

app.delete('/v1/registry/agents/:agentId', (req, res) => {
  const deleted = deleteRegisteredAgent(req.params.agentId);
  if (!deleted) {
    return res.status(404).json({ error: { message: `Agent "${req.params.agentId}" not found.` } });
  }
  return res.json({ deleted: true, agentId: req.params.agentId });
});

app.post('/v1/registry/resolve', (req, res) => {
  return tracer.startActiveSpan('registry.resolve', (span) => {
    try {
      const { message = '', requestedAgent, capability } = req.body || {};
      const lower = String(message || '').toLowerCase();
      const handoffKeywords = ['human agent', 'live agent', 'transfer to human', 'speak to human', '转人工', '人工客服'];
      if (handoffKeywords.some((kw) => lower.includes(kw))) {
        span.setAttribute('registry.handoff_reason', 'user_requested_handoff');
        return res.json({ agent: null, matchType: 'handoff', handoffReason: 'user_requested_handoff' });
      }

      const agents = listRegisteredAgents({ enabledOnly: true });

      if (requestedAgent) {
        const match = agents.find((a) => a.agentId === requestedAgent);
        if (match) {
          span.setAttribute('registry.matched_agent', match.agentId);
          return res.json({ agent: match, matchType: 'explicit' });
        }
        span.setAttribute('registry.handoff_reason', 'requested_agent_unavailable');
        return res.json({ agent: null, matchType: 'handoff', handoffReason: 'requested_agent_unavailable' });
      }

      if (capability) {
        const match = agents.find((a) => a.capabilities.includes(capability));
        if (match) {
          span.setAttribute('registry.matched_agent', match.agentId);
          return res.json({ agent: match, matchType: 'capability' });
        }
      }

      const routable = agents.filter((a) => a.cmRoutable);
      // Prioritize specialized agents (a2a_subagent / a2a_orchestrator / standalone) before general-agent
      const prioritized = [...routable].sort((a, b) => {
        const rank = (x) =>
          x.agentId === 'general-agent' ? 99 : x.agentType === 'a2a_subagent' ? 1 : x.agentType === 'a2a_orchestrator' ? 2 : 3;
        return rank(a) - rank(b);
      });

      for (const a of prioritized) {
        if (a.intentKeywords.some((kw) => lower.includes(kw.toLowerCase()))) {
          span.setAttribute('registry.matched_agent', a.agentId);
          return res.json({ agent: a, matchType: 'keyword' });
        }
      }

      const fallback = routable.find((a) => a.agentId === 'general-agent') || null;
      if (fallback) {
        span.setAttribute('registry.matched_agent', fallback.agentId);
        return res.json({ agent: fallback, matchType: 'fallback' });
      }

      span.setAttribute('registry.handoff_reason', 'no_agent_found');
      return res.json({ agent: null, matchType: 'handoff', handoffReason: 'no_agent_found' });
    } finally {
      span.end();
    }
  });
});

app.listen(PORT, () => {
  console.log(`📒 ${SERVICE_NAME} listening on http://localhost:${PORT}`);
});
