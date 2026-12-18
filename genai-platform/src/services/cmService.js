import express from 'express';
import cors from 'cors';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config } from '../config.js';
import { createRequestLogger } from './requestLogger.js';

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'genai-cm';
const PORT = config.services.cmPort;
const AGENT_URL = config.services.agentUrl;
const POLISH_AGENT_URL = config.services.polishAgentUrl;
const CALCULATOR_AGENT_URL = config.services.calculatorAgentUrl;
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

const POLISH_KEYWORDS = ['polish', 'rewrite', 'article', '润色', '改写', '文章'];
const CALC_KEYWORDS = ['calculate', 'calc', 'math', '计算', '算一下'];

function extractMathExpression(text) {
  const cleaned = String(text || '')
    // Ignore phone numbers, SSNs, and ISO dates before checking math expressions
    .replace(/\b\d{3}-\d{3}-\d{4}\b/g, ' ')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
  const match = cleaned.match(/[(\s]*\d+(?:\.\d+)?(?:\s*[+\-*/]\s*[(\s]*\d+(?:\.\d+)?[\s)]*)+/g);
  if (!match) return null;
  const candidate = match.map((s) => s.trim()).find((s) => /[+*/]/.test(s) || /\s-\s/.test(s));
  return candidate ? candidate.replace(/\s+/g, '') : null;
}

function detectSpecialIntent(messageText, session, requestedAgent) {
  if (requestedAgent === 'polish-agent' || requestedAgent === 'calculator-agent') {
    return requestedAgent;
  }
  const lower = String(messageText || '').toLowerCase();

  if (CALC_KEYWORDS.some((kw) => lower.includes(kw)) || extractMathExpression(messageText)) {
    return 'calculator-agent';
  }
  if (POLISH_KEYWORDS.some((kw) => lower.includes(kw)) || session?.activeAgent === 'polish-agent') {
    return 'polish-agent';
  }
  return null;
}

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
      span.setAttribute('cm.user_prompt', sanitizedUserText);

      // 2. Update shared multi-channel session & check special intents (calculator-mcp / polish-agent)
      const session = getOrCreateSession(sessionId);
      session.channels.add(channel);
      session.history.push({ role: 'user', content: sanitizedUserText, channel });
      session.updatedAt = new Date().toISOString();

      const specialIntent = detectSpecialIntent(sanitizedUserText, session, requestedAgent);

      // 2a. Route to standalone Polish Agent if polish intent detected
      if (specialIntent === 'polish-agent') {
        span.setAttribute('cm.routed_agent', 'polish-agent');
        const polishRes = await fetch(`${POLISH_AGENT_URL}/handle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: session.history.map(({ role, content }) => ({ role, content })),
            model,
            sessionId,
          }),
        });
        const polishData = await polishRes.json();
        if (!polishRes.ok) {
          session.history.pop();
          return res.status(polishRes.status).json({ ...polishData, routedAgent: 'polish-agent', traceId });
        }

        session.activeAgent = polishData.needsStyleSelection ? 'polish-agent' : null;
        session.history.push({ role: 'assistant', content: polishData.reply, agent: 'polish-agent' });
        return res.json({
          sessionId,
          channel,
          channelsUsed: Array.from(session.channels),
          routedAgent: 'polish-agent',
          historyLength: session.history.length,
          model: polishData.model,
          reply: polishData.reply,
          usage: polishData.usage,
          platform_meta: {
            ...polishData.platform_meta,
            traceId: polishData.platform_meta?.traceId || traceId,
            cmTraceId: traceId,
          },
        });
      }

      // 2b. Route to standalone Calculator Agent if calculation intent detected
      if (specialIntent === 'calculator-agent') {
        span.setAttribute('cm.routed_agent', 'calculator-agent');
        const calcRes = await fetch(`${CALCULATOR_AGENT_URL}/handle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: session.history.map(({ role, content }) => ({ role, content })),
            model,
            sessionId,
          }),
        });
        const calcData = await calcRes.json();
        if (!calcRes.ok) {
          session.history.pop();
          return res.status(calcRes.status).json({ ...calcData, routedAgent: 'calculator-agent', traceId });
        }

        session.activeAgent = null;
        session.history.push({ role: 'assistant', content: calcData.reply, agent: 'calculator-agent' });
        return res.json({
          sessionId,
          channel,
          channelsUsed: Array.from(session.channels),
          routedAgent: 'calculator-agent',
          historyLength: session.history.length,
          model: calcData.model,
          reply: calcData.reply,
          usage: calcData.usage,
          platform_meta: {
            ...calcData.platform_meta,
            traceId: calcData.platform_meta?.traceId || traceId,
            cmTraceId: traceId,
            mcpToolResult: calcData.mcpToolResult,
          },
        });
      }

      // 2c. Standard Tenant Agent Runtime routing
      const agentProfile = routeToAgent(sanitizedUserText, requestedAgent);
      span.setAttribute('cm.routed_agent', agentProfile.id);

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
