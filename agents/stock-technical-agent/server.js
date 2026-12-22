import '@mini-genai/sdk/otel';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { createGenAIClient } from '@mini-genai/sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_STOCKS = JSON.parse(fs.readFileSync(path.join(__dirname, '../stock-advisor-agent/data/mockStocks.json'), 'utf8'));

function extractTicker(messages = []) {
  const upper = messages.map((m) => m.content || '').join(' ').toUpperCase();
  for (const sym of Object.keys(MOCK_STOCKS)) {
    if (new RegExp(`\\b${sym}\\b`).test(upper)) return sym;
  }
  return 'AAPL';
}

const PORT = Number(process.env.STOCK_TECH_PORT || 4013);
const GATEWAY_URL = process.env.GENAI_PLATFORM_URL || 'http://localhost:4000';

const genai = createGenAIClient({
  baseUrl: GATEWAY_URL,
  agentId: 'stock-technical-agent',
  tenant: { businessUnit: 'wealth-advisory', clientId: 'stock-technical-agent', workspaceId: 'ws-stock-advisory' },
  guardrails: { template: 'default' },
});

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'stock-technical-agent', port: PORT });
});

app.post('/handle', async (req, res) => {
  try {
    const {
      ticker: rawTicker,
      technicalData: rawTechData,
      messages = [],
      model = 'mock/demo',
      sessionId = 'default-session',
    } = req.body || {};
    const traceparent = req.header('traceparent');
    const ticker = rawTicker || extractTicker(messages);
    const technicalData = rawTechData || MOCK_STOCKS[ticker]?.technical || MOCK_STOCKS.AAPL.technical;

    const prompt = `Analyze 3-month technical indicators for ${ticker}:
- Start Price (3M ago): $${technicalData.startPrice} -> Current Price: $${technicalData.currentPrice} (${technicalData.return3mPct}%)
- 20-Day MA: $${technicalData.ma20}, 50-Day MA: $${technicalData.ma50}
- RSI (14): ${technicalData.rsi14}
- Support: $${technicalData.support}, Resistance: $${technicalData.resistance}
- Avg Volume: ${technicalData.avgVolume}
Provide a concise technical trend summary.`;

    const result = await genai.chat.completions({
      model,
      messages: [
        { role: 'system', content: 'You are a Quantitative Technical Analyst Sub-Agent. Summarize price momentum, moving averages, and RSI concisely.' },
        { role: 'user', content: prompt },
      ],
      sessionId,
      traceparent,
    });

    if (!result.ok) return res.status(result.status).json(result.data);

    const analysis = result.data.choices?.[0]?.message?.content || '';
    return res.json({
      agent: 'stock-technical-agent',
      ticker,
      metrics: technicalData,
      analysis,
      reply: `📈 **${ticker} Technical Analysis (Direct Sub-Agent)**\n${analysis}`,
      model: result.data.model,
      usage: result.data.usage,
      platform_meta: result.data.platform_meta,
    });
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.listen(PORT, () => {
  console.log(`📈 stock-technical-agent listening on http://localhost:${PORT}`);
});
