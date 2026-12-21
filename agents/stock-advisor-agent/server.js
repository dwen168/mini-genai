import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { createGenAIClient } from '@mini-genai/sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_STOCKS = JSON.parse(fs.readFileSync(path.join(__dirname, 'data/mockStocks.json'), 'utf8'));

const PORT = Number(process.env.STOCK_ADVISOR_PORT || 4012);
const GATEWAY_URL = process.env.GENAI_PLATFORM_URL || 'http://localhost:4000';
const REGISTRY_URL = process.env.REGISTRY_URL || 'http://localhost:4006';
const TECH_AGENT_URL = process.env.STOCK_TECH_URL || 'http://localhost:4013';
const FUND_AGENT_URL = process.env.STOCK_FUND_URL || 'http://localhost:4014';
const SCORE_AGENT_URL = process.env.STOCK_SCORE_URL || 'http://localhost:4015';

async function resolveSubAgentTarget(agentId, fallbackEndpoint, fallbackModel) {
  let res;
  try {
    res = await fetch(`${REGISTRY_URL}/v1/registry/agents/${encodeURIComponent(agentId)}`, {
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    // Only fall back to local env URL if Registry service itself is unreachable
    return { url: `${fallbackEndpoint}/handle`, model: fallbackModel };
  }
  if (res.status === 404) {
    throw new Error(`Sub-agent "${agentId}" is not registered in Agent Registry`);
  }
  if (!res.ok) {
    throw new Error(`Agent Registry lookup failed for "${agentId}" (${res.status})`);
  }
  const data = await res.json();
  if (!data.agent?.enabled) {
    throw new Error(`Sub-agent "${agentId}" is disabled in Agent Registry`);
  }
  return {
    url: data.agent.invokeUrl || `${fallbackEndpoint}/handle`,
    model: data.agent.defaultModel || fallbackModel,
  };
}

const genai = createGenAIClient({
  baseUrl: GATEWAY_URL,
  agentId: 'stock-advisor-agent',
  tenant: { businessUnit: 'wealth-advisory', clientId: 'stock-advisor-agent', workspaceId: 'ws-stock-advisory' },
  guardrails: { template: 'default' },
});

function extractTicker(text) {
  const upper = String(text || '').toUpperCase();
  for (const sym of Object.keys(MOCK_STOCKS)) {
    if (new RegExp(`\\b${sym}\\b`).test(upper)) return sym;
  }
  return 'AAPL';
}

async function callSubAgent(url, payload, traceparent) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(traceparent ? { traceparent } : {}),
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data.error?.message || `Sub-agent at ${url} failed (${res.status})`);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'stock-advisor-agent',
    port: PORT,
    subAgents: [TECH_AGENT_URL, FUND_AGENT_URL, SCORE_AGENT_URL],
    tickers: Object.keys(MOCK_STOCKS),
  });
});

/**
 * Primary Agent: orchestrates 3 sub-agents (Technical, Fundamental, Scoring)
 * Each sub-agent & this primary agent call genai-platform via @mini-genai/sdk
 * (Guardrails + Gateway + LLM Proxy + Eval + OTel traceparent).
 */
app.post('/handle', async (req, res) => {
  try {
    const {
      message,
      messages: rawMessages,
      model = 'mock/demo',
      sessionId = `stock-${Date.now()}`,
    } = req.body || {};
    const traceparent = req.header('traceparent');

    const messages = Array.isArray(rawMessages) && rawMessages.length > 0
      ? rawMessages
      : message
        ? [{ role: 'user', content: message }]
        : [];

    if (messages.length === 0) {
      return res.status(400).json({ error: { message: 'Provide "message" or non-empty "messages".' } });
    }

    const lastUserText = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
    const ticker = extractTicker(lastUserText);
    const stock = MOCK_STOCKS[ticker];

    // 1. Discover sub-agents via Agent Registry & fan out in parallel to Technical & Fundamental Sub-Agents
    const [techTarget, fundTarget, scoreTarget] = await Promise.all([
      resolveSubAgentTarget('stock-technical-agent', TECH_AGENT_URL, model),
      resolveSubAgentTarget('stock-fundamental-agent', FUND_AGENT_URL, model),
      resolveSubAgentTarget('stock-scoring-agent', SCORE_AGENT_URL, model),
    ]);

    const [technicalReport, fundamentalReport] = await Promise.all([
      callSubAgent(
        techTarget.url,
        { ticker, technicalData: stock.technical, model: techTarget.model, sessionId },
        traceparent
      ),
      callSubAgent(
        fundTarget.url,
        { ticker, fundamentalData: stock.fundamental, model: fundTarget.model, sessionId },
        traceparent
      ),
    ]);

    // 2. Delegate to Scoring Sub-Agent
    const scoringReport = await callSubAgent(
      scoreTarget.url,
      { ticker, technicalReport, fundamentalReport, model: scoreTarget.model, sessionId },
      traceparent
    );

    // 3. Primary Agent synthesizes final user-facing summary via @mini-genai/sdk
    const synthesisPrompt = `Synthesize a clear 3-month investment brief for ${ticker} (${stock.company}) based on your 3 sub-agents:
- Overall Score: ${scoringReport.score}/100 (${scoringReport.rating})
- 3M Price Trend: $${stock.technical.startPrice} -> $${stock.technical.currentPrice} (${stock.technical.return3mPct}%)
- Technical Sub-Agent: ${technicalReport.analysis}
- Fundamental Sub-Agent: ${fundamentalReport.analysis}
- Scoring Sub-Agent: ${scoringReport.rationale}
- User Question: "${lastUserText}"`;

    const finalResult = await genai.chat.completions({
      model,
      messages: [
        { role: 'system', content: 'You are the Primary Stock Advisor Agent. Combine the 3 sub-agent findings into a structured, concise response.' },
        { role: 'user', content: synthesisPrompt },
      ],
      sessionId,
      traceparent,
    });

    if (!finalResult.ok) {
      return res.status(finalResult.status).json(finalResult.data);
    }

    const llmSummary = finalResult.data.choices?.[0]?.message?.content || '';
    const reply =
      `📊 **${ticker} (${stock.company}) — 3-Month Multi-Agent Analysis**\n` +
      `• **Overall Score**: **${scoringReport.score}/100** (${scoringReport.rating})\n` +
      `• **3M Trend**: $${stock.technical.startPrice} → $${stock.technical.currentPrice} (${stock.technical.return3mPct >= 0 ? '+' : ''}${stock.technical.return3mPct}%)\n` +
      `• **Sub-Agents Invoked**: \`stock-technical-agent\` → \`stock-fundamental-agent\` → \`stock-scoring-agent\`\n\n` +
      `${llmSummary}`;

    return res.json({
      agent: 'stock-advisor-agent',
      ticker,
      score: scoringReport.score,
      rating: scoringReport.rating,
      subAgents: ['stock-technical-agent', 'stock-fundamental-agent', 'stock-scoring-agent'],
      reply,
      model: finalResult.data.model,
      usage: finalResult.data.usage,
      platform_meta: {
        ...finalResult.data.platform_meta,
        subAgents: ['stock-technical-agent', 'stock-fundamental-agent', 'stock-scoring-agent'],
      },
    });
  } catch (err) {
    const status = err.status === 429 || err.status === 403 ? err.status : 502;
    return res.status(status).json(err.payload || { error: { message: err.message } });
  }
});

app.listen(PORT, () => {
  console.log(`📊 stock-advisor-agent (Primary) listening on http://localhost:${PORT}`);
});
