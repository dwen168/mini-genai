import '@mini-genai/sdk/otel';
import express from 'express';
import cors from 'cors';
import { createGenAIClient } from '@mini-genai/sdk';

const PORT = Number(process.env.AGENT_PORT || 4005);
const GATEWAY_URL = process.env.GENAI_PLATFORM_URL || 'http://localhost:4000';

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

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'genai-agent',
    port: PORT,
    ragDocs: KNOWLEDGE_BASE.length,
    mcpTools: ['mcp.lookup_ticket', 'mcp.check_service_status'],
    gateway: GATEWAY_URL,
  });
});

/**
 * Layer 3: Tenant Agent Runtime (/v1/agents/:agentId/handle)
 * Uses @mini-genai/sdk for caller-invoked guardrails + Portkey-style gateway inference.
 */
app.post('/v1/agents/:agentId/handle', async (req, res) => {
  try {
    const agentId = req.params.agentId;
    const traceparent = req.header('traceparent');
    const {
      messages = [],
      model = 'mock/demo',
      fallbackModel,
      sessionId = 'default-session',
      guardrails = {},
      tenant = {},
    } = req.body || {};

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: { message: 'Missing messages array' } });
    }

    const genai = createGenAIClient({
      baseUrl: GATEWAY_URL,
      agentId,
      tenant: {
        businessUnit: tenant.businessUnit || req.header('x-business-unit') || 'retail-banking',
        clientId: tenant.clientId || req.header('x-client-id') || agentId,
        workspaceId: tenant.workspaceId || req.header('x-workspace-id') || `ws-${agentId}`,
      },
      guardrails,
    });

    const lastUserText = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
    const ragHits = retrieveTenantRag(agentId, lastUserText);
    const toolCalls = runMcpTools(lastUserText);

    const enrichedMessages = [...messages];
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

    const result = await genai.chat.completions({
      model,
      fallbackModel,
      messages: enrichedMessages,
      sessionId,
      traceparent,
    });

    if (!result.ok) {
      return res.status(result.status).json(result.data);
    }

    return res.json({
      ...result.data,
      platform_meta: {
        ...result.data.platform_meta,
        agentRuntime: {
          agentId,
          ragHits: ragHits.map((r) => r.id),
          toolCalls: toolCalls.map((t) => t.tool),
        },
      },
    });
  } catch (err) {
    return res.status(502).json({
      error: { type: 'agent_runtime_error', message: err.message },
    });
  }
});

app.listen(PORT, () => {
  console.log(`🤖 tenant-agent (genai-agent) listening on http://localhost:${PORT} (SDK -> Gateway: ${GATEWAY_URL})`);
});
