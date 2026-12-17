import express from 'express';
import cors from 'cors';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config } from '../config.js';
import { createRequestLogger } from './requestLogger.js';

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'genai-cm';
const PORT = config.services.cmPort;
const AGENT_URL = config.services.agentUrl;
const GUARDRAILS_URL = config.services.guardrailsUrl;
const tracer = trace.getTracer(SERVICE_NAME);

// Shared multi-channel session store: sessionId -> { sessionId, channels: Set, history: [], updatedAt }
const sessions = new Map();

const AGENT_PROFILES = {
  'support-agent': {
    id: 'support-agent',
    description: 'Handles customer support, tickets, orders, refunds, and account issues',
    systemPrompt: 'You are a helpful Customer Support Agent. Be concise, polite, and solution-oriented.',
    template: 'customer-support',
    keywords: ['ticket', 'order', 'refund', 'support', 'account', 'password', 'billing', 'help'],
  },
  'coding-agent': {
    id: 'coding-agent',
    description: 'Handles programming, debugging, APIs, and technical questions',
    systemPrompt: 'You are a Senior Software Engineer Agent. Provide clear, accurate technical answers.',
    template: 'default',
    keywords: ['code', 'bug', 'api', 'javascript', 'node', 'python', 'sql', 'error', 'debug'],
  },
  'general-agent': {
    id: 'general-agent',
    description: 'General-purpose conversational assistant',
    systemPrompt: 'You are a helpful General AI Assistant.',
    template: 'default',
    keywords: [],
  },
};

function routeToAgent(messageText, requestedAgent) {
  if (requestedAgent && AGENT_PROFILES[requestedAgent]) {
    return AGENT_PROFILES[requestedAgent];
  }
  const lower = String(messageText || '').toLowerCase();
  for (const agentId of ['support-agent', 'coding-agent']) {
    const profile = AGENT_PROFILES[agentId];
    if (profile.keywords.some((kw) => lower.includes(kw))) {
      return profile;
    }
  }
  return AGENT_PROFILES['general-agent'];
}

function getOrCreateSession(sessionId) {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, {
      sessionId,
      channels: new Set(),
      history: [],
      updatedAt: new Date().toISOString(),
    });
  }
  return sessions.get(sessionId);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(createRequestLogger(SERVICE_NAME));

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: SERVICE_NAME,
    port: PORT,
    activeSessions: sessions.size,
  });
});

app.get('/v1/conversations/agents', (_req, res) => {
  res.json({
    object: 'list',
    data: Object.values(AGENT_PROFILES).map(({ id, description, template }) => ({
      id,
      description,
      template,
    })),
  });
});

app.get('/v1/conversations/:sessionId', (req, res) => {
  const session = sessions.get(req.params.sessionId);
  if (!session) {
    return res.status(404).json({ error: { message: `Session "${req.params.sessionId}" not found` } });
  }
  return res.json({
    sessionId: session.sessionId,
    channels: Array.from(session.channels),
    history: session.history,
    updatedAt: session.updatedAt,
  });
});

app.delete('/v1/conversations/:sessionId', (req, res) => {
  const deleted = sessions.delete(req.params.sessionId);
  return res.json({ sessionId: req.params.sessionId, cleared: deleted });
});

/**
 * Multi-channel conversation turn endpoint:
 * 1. Runs general conversational guardrail check on CM
 * 2. Routes to the appropriate agent profile
 * 3. Appends to shared session history & invokes genai-gateway
 */
app.post('/v1/conversations/turns', async (req, res) => {
  return tracer.startActiveSpan('cm.conversation_turn', async (span) => {
    const traceId = span.spanContext().traceId;
    try {
      const {
        sessionId = `session-${Date.now()}`,
        channel = 'web',
        message,
        model = 'mock/demo',
        agent: requestedAgent,
        guardrails: appGuardrails = {},
      } = req.body || {};

      if (!message || typeof message !== 'string') {
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'Missing message string' });
        return res.status(400).json({
          error: { message: 'Request body must include a non-empty "message" string.' },
          traceId,
        });
      }

      span.setAttribute('cm.session_id', sessionId);
      span.setAttribute('cm.channel', channel);

      // 1. General rule check on CM (via centralised genai-guardrails)
      const generalCheckRes = await fetch(`${GUARDRAILS_URL}/v1/guardrails/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: message,
          direction: 'input',
          agent_id: `cm-${channel}`,
          session_id: sessionId,
          guardrails: { template: 'default' },
        }),
      });
      const generalCheck = await generalCheckRes.json();

      if (!generalCheckRes.ok || !generalCheck.allowed) {
        span.setAttribute('cm.general_guardrail_blocked', true);
        return res.status(generalCheckRes.ok ? 403 : generalCheckRes.status).json({
          error: {
            type: 'guardrail_violation',
            message: `Blocked by CM general guardrails: ${(generalCheck.reasons || []).join('; ') || generalCheck.error?.message}`,
          },
          traceId,
        });
      }

      const sanitizedUserText = generalCheck.sanitizedMessages?.[0]?.content || message;

      // 2. Route to target agent
      const agentProfile = routeToAgent(sanitizedUserText, requestedAgent);
      span.setAttribute('cm.routed_agent', agentProfile.id);

      // 3. Update shared multi-channel session history
      const session = getOrCreateSession(sessionId);
      session.channels.add(channel);
      session.history.push({ role: 'user', content: sanitizedUserText, channel });
      session.updatedAt = new Date().toISOString();

      const messagesForGateway = [
        { role: 'system', content: agentProfile.systemPrompt },
        ...session.history.map(({ role, content }) => ({ role, content })),
      ];

      // Merge agent template with any app-level customRules
      const effectiveGuardrails = {
        template: appGuardrails.template || agentProfile.template,
        customRules: Array.isArray(appGuardrails.customRules) ? appGuardrails.customRules : [],
      };

      // 4. Route to Layer 3 Tenant Agent Runtime (/v1/agents/:agentId/handle)
      const agentRes = await fetch(`${AGENT_URL}/v1/agents/${encodeURIComponent(agentProfile.id)}/handle`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-unit': req.header('x-business-unit') || 'retail-banking',
          'x-client-id': req.header('x-client-id') || `cm-${channel}`,
          'x-workspace-id': req.header('x-workspace-id') || `ws-${agentProfile.id}`,
        },
        body: JSON.stringify({
          model,
          messages: messagesForGateway,
          sessionId,
          guardrails: effectiveGuardrails,
        }),
      });
      const gwData = await agentRes.json();

      if (!agentRes.ok) {
        // Roll back user turn if downstream agent/gateway blocked it
        session.history.pop();
        return res.status(agentRes.status).json({ ...gwData, routedAgent: agentProfile.id, traceId });
      }

      const reply = gwData.choices?.[0]?.message?.content || '';
      session.history.push({ role: 'assistant', content: reply, agent: agentProfile.id });
      session.updatedAt = new Date().toISOString();

      return res.json({
        sessionId,
        channel,
        channelsUsed: Array.from(session.channels),
        routedAgent: agentProfile.id,
        historyLength: session.history.length,
        model: gwData.model,
        reply,
        usage: gwData.usage,
        platform_meta: {
          ...gwData.platform_meta,
          cmTraceId: traceId,
        },
      });
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      return res.status(502).json({
        error: {
          type: 'cm_error',
          message: err.message || 'Conversation Manager error',
        },
        traceId,
      });
    } finally {
      span.end();
    }
  });
});

app.listen(PORT, () => {
  console.log(`🧠 ${SERVICE_NAME} listening on http://localhost:${PORT}`);
  console.log(`   -> Guardrails: ${GUARDRAILS_URL}`);
  console.log(`   -> Agent Runtime: ${AGENT_URL}`);
});
