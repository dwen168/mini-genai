import express from 'express';
import cors from 'cors';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config } from '../config.js';
import { createRequestLogger } from './requestLogger.js';

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'genai-agent';
const PORT = config.services.agentPort;
const GATEWAY_URL = `http://localhost:${config.services.gatewayPort}`;
const GUARDRAILS_URL = config.services.guardrailsUrl;
const tracer = trace.getTracer(SERVICE_NAME);

// Lightweight Tenant RAG Knowledge Base
const KNOWLEDGE_BASE = [
  {
    id: 'kb-refund-policy',
    agent: 'support-agent',
    keywords: ['refund', 'return', 'billing', 'order'],
    text: 'Refund Policy: Full refunds are available within 30 days of purchase for eligible orders.',
  },
  {
    id: 'kb-ticket-sla',
    agent: 'support-agent',
    keywords: ['ticket', 'support', 'sla', 'help'],
    text: 'Support SLA: Priority tickets are acknowledged within 2 hours and resolved within 24 hours.',
  },
  {
    id: 'kb-api-guidelines',
    agent: 'coding-agent',
    keywords: ['api', 'javascript', 'node', 'bug', 'code', 'error'],
    text: 'API Guideline: Always validate request payloads, handle HTTP 429 with backoff, and propagate OTel traceparent.',
  },
];

function retrieveTenantRag(agentId, query) {
  const lower = String(query || '').toLowerCase();
  return KNOWLEDGE_BASE.filter(
    (doc) => (doc.agent === agentId || agentId === 'general-agent') && doc.keywords.some((kw) => lower.includes(kw))
  );
}

// Lightweight MCP-style Tool Registry
function runMcpTools(query) {
  const lower = String(query || '').toLowerCase();
  const toolResults = [];

  if (lower.includes('ticket') || lower.includes('[redacted_ticket]')) {
    toolResults.push({
      tool: 'mcp.lookup_ticket',
      result: { status: 'OPEN', priority: 'P2', assignedTeam: 'Tier-2 Support' },
    });
  }
  if (lower.includes('status') || lower.includes('outage')) {
    toolResults.push({
      tool: 'mcp.check_service_status',
      result: { platformStatus: 'OPERATIONAL', uptime: '99.98%' },
    });
  }
  return toolResults;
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
    ragDocs: KNOWLEDGE_BASE.length,
    mcpTools: ['mcp.lookup_ticket', 'mcp.check_service_status'],
  });
});

/**
 * Layer 3: Tenant Agent Runtime (/v1/agents/:agentId/handle)
 * 1. Caller-invoked Input Guardrails (via genai-guardrails)
 * 2. Tenant RAG retrieval + MCP-style tool execution
 * 3. Calls Portkey-style genai-gateway (no content inspection in gateway)
 * 4. Caller-invoked Output Guardrails (via genai-guardrails)
 */
app.post('/v1/agents/:agentId/handle', async (req, res) => {
  return tracer.startActiveSpan(`agent.handle.${req.params.agentId}`, async (span) => {
    const traceId = span.spanContext().traceId;
    try {
      const agentId = req.params.agentId;
      const {
        messages = [],
        model = 'mock/demo',
        fallbackModel,
        sessionId = 'default-session',
        guardrails = {},
        tenant = {},
      } = req.body || {};

      if (!Array.isArray(messages) || messages.length === 0) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'Missing messages array' });
        return res.status(400).json({ error: { message: 'Missing messages array' }, traceId });
      }

      span.setAttribute('agent.id', agentId);
      span.setAttribute('session.id', sessionId);

      // 1. Caller-invoked Input Guardrails
      const inputGrRes = await fetch(`${GUARDRAILS_URL}/v1/guardrails/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages,
          direction: 'input',
          guardrails,
          agent_id: agentId,
          session_id: sessionId,
        }),
      });
      const inputCheck = await inputGrRes.json();
      if (!inputGrRes.ok || !inputCheck.allowed) {
        span.setAttribute('guardrail.blocked', true);
        return res.status(inputGrRes.ok ? 403 : inputGrRes.status).json({
          error: {
            type: 'guardrail_violation',
            message: `Request blocked by guardrails: ${(inputCheck.reasons || []).join('; ') || inputCheck.error?.message}`,
          },
          guardrails: {
            template: inputCheck.policyMeta?.template,
            input: {
              action: inputCheck.action,
              reasons: inputCheck.reasons,
              findings: inputCheck.findings,
            },
          },
          traceId,
        });
      }

      const sanitizedMessages = inputCheck.sanitizedMessages;
      const lastUserText = [...sanitizedMessages].reverse().find((m) => m.role === 'user')?.content || '';

      // 2. Tenant RAG + MCP Tools
      const ragHits = retrieveTenantRag(agentId, lastUserText);
      const toolCalls = runMcpTools(lastUserText);
      span.setAttribute('agent.rag_hits', ragHits.length);
      span.setAttribute('agent.tool_calls', toolCalls.length);

      const enrichedMessages = [...sanitizedMessages];
      if (ragHits.length > 0 || toolCalls.length > 0) {
        const contextParts = [];
        if (ragHits.length > 0) {
          contextParts.push(`RAG Context:\n${ragHits.map((d) => `- ${d.text}`).join('\n')}`);
        }
        if (toolCalls.length > 0) {
          contextParts.push(`MCP Tool Results:\n${toolCalls.map((t) => `- ${t.tool}: ${JSON.stringify(t.result)}`).join('\n')}`);
        }
        enrichedMessages.unshift({ role: 'system', content: contextParts.join('\n\n') });
      }

      // 3. Call Portkey-style Gateway (no content inspection)
      const gwRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-unit': tenant.businessUnit || req.header('x-business-unit') || 'retail-banking',
          'x-client-id': tenant.clientId || req.header('x-client-id') || agentId,
          'x-workspace-id': tenant.workspaceId || req.header('x-workspace-id') || `ws-${agentId}`,
        },
        body: JSON.stringify({
          model,
          fallbackModel,
          messages: enrichedMessages,
          agent_id: agentId,
          session_id: sessionId,
        }),
      });
      const gwData = await gwRes.json();
      if (!gwRes.ok) {
        return res.status(gwRes.status).json({ ...gwData, traceId });
      }

      const rawReply = gwData.choices?.[0]?.message?.content || '';

      // 4. Caller-invoked Output Guardrails
      const outputGrRes = await fetch(`${GUARDRAILS_URL}/v1/guardrails/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: rawReply,
          direction: 'output',
          guardrails,
          agent_id: agentId,
          session_id: sessionId,
        }),
      });
      const outputCheck = await outputGrRes.json();
      if (!outputGrRes.ok || !outputCheck.allowed) {
        return res.status(403).json({
          error: {
            type: 'guardrail_violation',
            message: `Response blocked by output guardrails: ${(outputCheck.reasons || []).join('; ')}`,
          },
          traceId,
        });
      }

      return res.json({
        ...gwData,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: outputCheck.text },
            finish_reason: 'stop',
          },
        ],
        platform_meta: {
          ...gwData.platform_meta,
          agentRuntime: {
            agentId,
            ragHits: ragHits.map((r) => r.id),
            toolCalls: toolCalls.map((t) => t.tool),
          },
          guardrails: {
            template: inputCheck.policyMeta?.template,
            appRulesCount: inputCheck.policyMeta?.appRulesCount,
            input: { action: inputCheck.action, findings: inputCheck.findings },
            output: { action: outputCheck.action, findings: outputCheck.findings },
          },
        },
      });
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      return res.status(502).json({
        error: { type: 'agent_runtime_error', message: err.message },
        traceId,
      });
    } finally {
      span.end();
    }
  });
});

app.listen(PORT, () => {
  console.log(`🤖 ${SERVICE_NAME} listening on http://localhost:${PORT}`);
  console.log(`   -> Guardrails: ${GUARDRAILS_URL} | Gateway: ${GATEWAY_URL}`);
});
