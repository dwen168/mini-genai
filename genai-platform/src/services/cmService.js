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
const STOCK_ADVISOR_URL = config.services.stockAdvisorUrl;
const STOCK_TECH_URL = config.services.stockTechUrl;
const STOCK_FUND_URL = config.services.stockFundUrl;
const GUARDRAILS_URL = config.services.guardrailsUrl;
const REGISTRY_URL = config.services.registryUrl;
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

const POLISH_KEYWORDS = ['polish', 'rewrite', 'article'];
const CALC_KEYWORDS = ['calculate', 'calc', 'math'];
const STOCK_KEYWORDS = ['stock', 'ticker', 'aapl', 'nvda', 'cba', 'tsla'];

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
  if (
    requestedAgent === 'polish-agent' ||
    requestedAgent === 'calculator-agent' ||
    requestedAgent === 'stock-advisor-agent' ||
    requestedAgent === 'stock-technical-agent' ||
    requestedAgent === 'stock-fundamental-agent'
  ) {
    return requestedAgent;
  }
  const lower = String(messageText || '').toLowerCase();

  const wantsTech = lower.includes('technical');
  const wantsFund = lower.includes('fundamental');
  if (wantsTech && !wantsFund) return 'stock-technical-agent';
  if (wantsFund && !wantsTech) return 'stock-fundamental-agent';

  if (STOCK_KEYWORDS.some((kw) => lower.includes(kw))) {
    return 'stock-advisor-agent';
  }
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
      status: 'open',
      updatedAt: new Date().toISOString(),
    });
  }
  return sessions.get(sessionId);
}

const UNABLE_TO_ANSWER_PATTERNS = [
  /i (?:cannot|can't|am unable to) answer/i,
  /don't have enough information/i,
];

function buildHandoffResponse({ session, sessionId, channel, reason, detail, attemptedAgent, traceId, span }) {
  span.setAttribute('cm.handoff', true);
  span.setAttribute('cm.handoff_reason', reason);
  if (attemptedAgent) span.setAttribute('cm.attempted_agent', attemptedAgent);

  const reasonTextMap = {
    user_requested_handoff: 'You requested to speak with a human agent',
    no_agent_found: 'No suitable AI agent was found for this request',
    requested_agent_unavailable: `Requested agent (${attemptedAgent || 'unknown'}) is not registered or is disabled`,
    agent_unavailable: `Downstream agent (${attemptedAgent || 'unknown'}) is currently unavailable`,
    agent_unable_to_answer: `Agent (${attemptedAgent || 'unknown'}) is unable to answer this question`,
  };
  const humanMsg = `🎧 [Human Handoff] ${reasonTextMap[reason] || reason}${detail ? ` (${detail})` : ''}. Your conversation context has been preserved and you are being transferred to the live agent queue (live-agent-queue)...`;

  session.activeAgent = null;
  session.status = 'handed_off';
  session.history.push({ role: 'assistant', content: humanMsg, agent: 'human-handoff' });
  session.updatedAt = new Date().toISOString();

  return {
    sessionId,
    channel,
    channelsUsed: Array.from(session.channels),
    routedAgent: 'human-handoff',
    attemptedAgent: attemptedAgent || null,
    handoff: true,
    handoffReason: reason,
    queue: 'live-agent-queue',
    historyLength: session.history.length,
    model: 'human-handoff',
    reply: humanMsg,
    platform_meta: {
      traceId,
      cmTraceId: traceId,
      handoff: true,
      handoffReason: reason,
      queue: 'live-agent-queue',
    },
  };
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

app.get('/v1/conversations/agents', async (_req, res) => {
  try {
    const regRes = await fetch(`${REGISTRY_URL}/v1/registry/agents?enabledOnly=true&cmRoutableOnly=true`, {
      signal: AbortSignal.timeout(1500),
    });
    if (regRes.ok) {
      const regData = await regRes.json();
      return res.json({
        object: 'list',
        source: 'genai-registry',
        data: (regData.agents || []).map((a) => ({
          id: a.agentId,
          name: a.name,
          description: a.description,
          template: a.guardrailTemplate,
          defaultModel: a.defaultModel,
          agentType: a.agentType,
        })),
      });
    }
  } catch {}
  return res.json({
    object: 'list',
    source: 'fallback',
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
      span.setAttribute('cm.user_prompt', message);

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

      // 2. Resolve target agent via Agent Registry (falls back to local heuristics if Registry is unavailable)
      const session = getOrCreateSession(sessionId);
      session.channels.add(channel);
      session.history.push({ role: 'user', content: sanitizedUserText, channel });
      session.updatedAt = new Date().toISOString();

      let resolvedAgent = null;
      let registryMatchType = null;
      let registryHandoffReason = null;
      const effectiveRequested = requestedAgent || session.activeAgent || (extractMathExpression(sanitizedUserText) ? 'calculator-agent' : undefined);
      try {
        const regRes = await fetch(`${REGISTRY_URL}/v1/registry/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: sanitizedUserText,
            requestedAgent: effectiveRequested,
          }),
          signal: AbortSignal.timeout(1500),
        });
        if (regRes.ok) {
          const regData = await regRes.json();
          resolvedAgent = regData.agent || null;
          registryMatchType = regData.matchType || null;
          registryHandoffReason = regData.handoffReason || null;
        }
      } catch {}

      if (registryMatchType === 'handoff') {
        return res.json(
          buildHandoffResponse({
            session,
            sessionId,
            channel,
            reason: registryHandoffReason || 'no_agent_found',
            attemptedAgent: effectiveRequested,
            traceId,
            span,
          })
        );
      }

      if (resolvedAgent) {
        const routedId = resolvedAgent.agentId;
        const effectiveModel = resolvedAgent.defaultModel || model;
        span.setAttribute('cm.routed_agent', routedId);
        span.setAttribute('cm.registry_resolved', true);

        const isTenantHosted = String(resolvedAgent.handlePath || '').startsWith('/v1/agents/');
        if (!isTenantHosted) {
          let agentRes;
          let agentData;
          try {
            agentRes = await fetch(resolvedAgent.invokeUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                messages: session.history.map(({ role, content }) => ({ role, content })),
                model: effectiveModel,
                fallbackModel: resolvedAgent.fallbackModel || undefined,
                sessionId,
              }),
            });
            agentData = await agentRes.json();
          } catch (err) {
            return res.json(
              buildHandoffResponse({
                session,
                sessionId,
                channel,
                reason: 'agent_unavailable',
                detail: err.message,
                attemptedAgent: routedId,
                traceId,
                span,
              })
            );
          }
          if (!agentRes.ok) {
            if (agentRes.status === 403 || agentRes.status === 429 || agentData?.error?.type === 'guardrail_violation') {
              session.history.pop();
              return res.status(agentRes.status).json({ ...agentData, routedAgent: routedId, traceId });
            }
            return res.json(
              buildHandoffResponse({
                session,
                sessionId,
                channel,
                reason: 'agent_unavailable',
                detail: agentData?.error?.message || `HTTP ${agentRes.status}`,
                attemptedAgent: routedId,
                traceId,
                span,
              })
            );
          }
          if (agentData.handoff || UNABLE_TO_ANSWER_PATTERNS.some((re) => re.test(String(agentData.reply || '')))) {
            return res.json(
              buildHandoffResponse({
                session,
                sessionId,
                channel,
                reason: 'agent_unable_to_answer',
                attemptedAgent: routedId,
                traceId,
                span,
              })
            );
          }

          session.activeAgent = agentData.needsStyleSelection ? routedId : null;
          session.history.push({ role: 'assistant', content: agentData.reply, agent: routedId });
          return res.json({
            sessionId,
            channel,
            channelsUsed: Array.from(session.channels),
            routedAgent: routedId,
            historyLength: session.history.length,
            model: agentData.model || effectiveModel,
            reply: agentData.reply,
            usage: agentData.usage,
            platform_meta: {
              ...agentData.platform_meta,
              traceId: agentData.platform_meta?.traceId || traceId,
              cmTraceId: traceId,
              ...(agentData.mcpToolResult !== undefined ? { mcpToolResult: agentData.mcpToolResult } : {}),
            },
          });
        }

        // Tenant-hosted agent (:4005)
        const profile = AGENT_PROFILES[routedId] || {
          id: routedId,
          systemPrompt: `You are ${resolvedAgent.name || routedId}. ${resolvedAgent.description || ''}`,
          template: resolvedAgent.guardrailTemplate || 'default',
        };
        const messagesForGateway = [
          { role: 'system', content: profile.systemPrompt },
          ...session.history.map(({ role, content }) => ({ role, content })),
        ];
        const effectiveGuardrails = {
          template: appGuardrails.template || resolvedAgent.guardrailTemplate || profile.template,
          customRules: Array.isArray(appGuardrails.customRules) ? appGuardrails.customRules : [],
        };
        let agentRes;
        let gwData;
        try {
          agentRes = await fetch(resolvedAgent.invokeUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-business-unit': req.header('x-business-unit') || 'retail-banking',
              'x-client-id': req.header('x-client-id') || `cm-${channel}`,
              'x-workspace-id': req.header('x-workspace-id') || `ws-${routedId}`,
            },
            body: JSON.stringify({
              model: effectiveModel,
              fallbackModel: resolvedAgent.fallbackModel || undefined,
              messages: messagesForGateway,
              sessionId,
              guardrails: effectiveGuardrails,
            }),
          });
          gwData = await agentRes.json();
        } catch (err) {
          return res.json(
            buildHandoffResponse({
              session,
              sessionId,
              channel,
              reason: 'agent_unavailable',
              detail: err.message,
              attemptedAgent: routedId,
              traceId,
              span,
            })
          );
        }
        if (!agentRes.ok) {
          if (agentRes.status === 403 || agentRes.status === 429 || gwData?.error?.type === 'guardrail_violation') {
            session.history.pop();
            return res.status(agentRes.status).json({ ...gwData, routedAgent: routedId, traceId });
          }
          return res.json(
            buildHandoffResponse({
              session,
              sessionId,
              channel,
              reason: 'agent_unavailable',
              detail: gwData?.error?.message || `HTTP ${agentRes.status}`,
              attemptedAgent: routedId,
              traceId,
              span,
            })
          );
        }
        const reply = gwData.choices?.[0]?.message?.content || '';
        if (UNABLE_TO_ANSWER_PATTERNS.some((re) => re.test(reply))) {
          return res.json(
            buildHandoffResponse({
              session,
              sessionId,
              channel,
              reason: 'agent_unable_to_answer',
              attemptedAgent: routedId,
              traceId,
              span,
            })
          );
        }
        session.history.push({ role: 'assistant', content: reply, agent: routedId });
        session.updatedAt = new Date().toISOString();
        return res.json({
          sessionId,
          channel,
          channelsUsed: Array.from(session.channels),
          routedAgent: routedId,
          historyLength: session.history.length,
          model: gwData.model || effectiveModel,
          reply,
          usage: gwData.usage,
          platform_meta: {
            ...gwData.platform_meta,
            cmTraceId: traceId,
          },
        });
      }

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

      // 2c. Route to Stock Agents (Primary or Direct Sub-Agent)
      if (
        specialIntent === 'stock-advisor-agent' ||
        specialIntent === 'stock-technical-agent' ||
        specialIntent === 'stock-fundamental-agent'
      ) {
        const targetUrl =
          specialIntent === 'stock-technical-agent'
            ? STOCK_TECH_URL
            : specialIntent === 'stock-fundamental-agent'
              ? STOCK_FUND_URL
              : STOCK_ADVISOR_URL;

        span.setAttribute('cm.routed_agent', specialIntent);
        const stockRes = await fetch(`${targetUrl}/handle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: session.history.map(({ role, content }) => ({ role, content })),
            model,
            sessionId,
          }),
        });
        const stockData = await stockRes.json();
        if (!stockRes.ok) {
          session.history.pop();
          return res.status(stockRes.status).json({ ...stockData, routedAgent: specialIntent, traceId });
        }

        session.activeAgent = null;
        session.history.push({ role: 'assistant', content: stockData.reply, agent: specialIntent });
        return res.json({
          sessionId,
          channel,
          channelsUsed: Array.from(session.channels),
          routedAgent: specialIntent,
          historyLength: session.history.length,
          model: stockData.model,
          reply: stockData.reply,
          usage: stockData.usage,
          platform_meta: {
            ...stockData.platform_meta,
            traceId: stockData.platform_meta?.traceId || traceId,
            cmTraceId: traceId,
          },
        });
      }

      // 2d. Standard Tenant Agent Runtime routing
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
