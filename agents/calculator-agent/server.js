import '@mini-genai/sdk/otel';
import express from 'express';
import cors from 'cors';
import { createGenAIClient } from '@mini-genai/sdk';

const PORT = Number(process.env.CALC_AGENT_PORT || 4011);
const GATEWAY_URL = process.env.GENAI_PLATFORM_URL || 'http://localhost:4000';
const REGISTRY_URL = process.env.REGISTRY_URL || 'http://localhost:4006';
const CALCULATOR_MCP_URL = process.env.CALCULATOR_MCP_URL || 'http://localhost:4020';

async function resolveMcpToolUrl(mcpId, fallbackEndpoint) {
  let res;
  try {
    res = await fetch(`${REGISTRY_URL}/v1/registry/agents/${encodeURIComponent(mcpId)}`, {
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    return `${fallbackEndpoint}/mcp/tools/call`;
  }
  if (res.status === 404) {
    throw new Error(`MCP server "${mcpId}" is not registered in Agent Registry`);
  }
  if (!res.ok) {
    throw new Error(`Registry lookup failed for MCP "${mcpId}" (${res.status})`);
  }
  const data = await res.json();
  if (!data.agent?.enabled) {
    throw new Error(`MCP server "${mcpId}" is disabled in Agent Registry`);
  }
  return data.agent.invokeUrl || `${fallbackEndpoint}/mcp/tools/call`;
}

const genai = createGenAIClient({
  baseUrl: GATEWAY_URL,
  agentId: 'calculator-agent',
  tenant: {
    businessUnit: 'shared-tools',
    clientId: 'calculator-agent',
    workspaceId: 'ws-calculator-agent',
  },
  guardrails: {
    template: 'default',
  },
});

function extractMathExpression(text) {
  const cleaned = String(text || '')
    .replace(/\b\d{3}-\d{3}-\d{4}\b/g, ' ')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
  const match = cleaned.match(/[(\s]*\d+(?:\.\d+)?(?:\s*[+\-*/]\s*[(\s]*\d+(?:\.\d+)?[\s)]*)+/g);
  if (!match) return null;
  const candidate = match.map((s) => s.trim()).find((s) => /[+*/]/.test(s) || /\s-\s/.test(s));
  return candidate ? candidate.replace(/\s+/g, '') : null;
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'calculator-agent',
    port: PORT,
    mcp: CALCULATOR_MCP_URL,
    gateway: GATEWAY_URL,
  });
});

/**
 * Can be called directly (bypassing CM) OR routed to by CM.
 * 1. Extracts expression & calls mcps/calculator-mcp (:4020)
 * 2. Sends result through @mini-genai/sdk -> Guardrails (:4001) + Gateway (:4000) -> LLM Proxy (:4002) -> Eval (:4003)
 */
app.post('/handle', async (req, res) => {
  try {
    const {
      message,
      messages: rawMessages,
      model = 'mock/demo',
      sessionId = `calc-${Date.now()}`,
    } = req.body || {};

    const messages = Array.isArray(rawMessages) && rawMessages.length > 0
      ? rawMessages
      : message
        ? [{ role: 'user', content: message }]
        : [];

    if (messages.length === 0) {
      return res.status(400).json({ error: { message: 'Provide "message" or non-empty "messages".' } });
    }

    const lastUserText = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
    const expr = extractMathExpression(lastUserText);

    let mcpContext = 'No arithmetic expression detected.';
    let mcpToolResult = null;

    if (expr) {
      const mcpInvokeUrl = await resolveMcpToolUrl('calculator-mcp', CALCULATOR_MCP_URL);
      const mcpRes = await fetch(mcpInvokeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'calculate', arguments: { expression: expr } }),
      });
      const mcpData = await mcpRes.json();
      if (!mcpRes.ok) {
        return res.status(mcpRes.status).json({ error: mcpData.error });
      }
      mcpToolResult = { expression: expr, result: mcpData.result };
      mcpContext = `MCP Tool (calculator-mcp) Result: ${expr} = ${mcpData.result}`;
    }

    const llmMessages = [
      {
        role: 'system',
        content: `You are a Calculator Agent. Always state the exact MCP calculation result clearly.\n${mcpContext}`,
      },
      ...messages.filter((m) => m.role !== 'system'),
    ];

    const result = await genai.chat.completions({
      model,
      messages: llmMessages,
      sessionId,
      traceparent: req.header('traceparent'),
    });

    if (!result.ok) {
      return res.status(result.status).json(result.data);
    }

    const llmReply = result.data.choices?.[0]?.message?.content || '';
    const reply = mcpToolResult
      ? `🧮 ${mcpToolResult.expression} = ${mcpToolResult.result}\n(${llmReply})`
      : llmReply;

    return res.json({
      agent: 'calculator-agent',
      mcpToolResult,
      reply,
      model: result.data.model,
      usage: result.data.usage,
      platform_meta: result.data.platform_meta,
    });
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.listen(PORT, () => {
  console.log(`🧮 calculator-agent listening on http://localhost:${PORT} (MCP: ${CALCULATOR_MCP_URL} -> SDK Gateway: ${GATEWAY_URL})`);
});
