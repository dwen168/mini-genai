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

const PORT = Number(process.env.STOCK_FUND_PORT || 4014);
const GATEWAY_URL = process.env.GENAI_PLATFORM_URL || 'http://localhost:4000';

const genai = createGenAIClient({
  baseUrl: GATEWAY_URL,
  agentId: 'stock-fundamental-agent',
  tenant: { businessUnit: 'wealth-advisory', clientId: 'stock-fundamental-agent', workspaceId: 'ws-stock-advisory' },
  guardrails: { template: 'default' },
});

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'stock-fundamental-agent', port: PORT });
});

app.post('/handle', async (req, res) => {
  try {
    const {
      ticker: rawTicker,
      fundamentalData: rawFundData,
      messages = [],
      model = 'mock/demo',
      sessionId = 'default-session',
    } = req.body || {};
    const traceparent = req.header('traceparent');
    const ticker = rawTicker || extractTicker(messages);
    const fundamentalData = rawFundData || MOCK_STOCKS[ticker]?.fundamental || MOCK_STOCKS.AAPL.fundamental;

    const prompt = `Analyze fundamentals for ${ticker}:
- Forward P/E: ${fundamentalData.peRatio}x
- Revenue Growth (YoY): ${fundamentalData.revenueGrowthPct}%
- Gross Margin: ${fundamentalData.grossMarginPct}%
- Debt-to-Equity: ${fundamentalData.debtToEquity}
- Recent Earnings: ${fundamentalData.earningsNote}
Provide a concise fundamental health summary.`;

    const result = await genai.chat.completions({
      model,
      messages: [
        { role: 'system', content: 'You are a Fundamental Equity Analyst Sub-Agent. Summarize valuation, growth, profitability, and balance sheet health concisely.' },
        { role: 'user', content: prompt },
      ],
      sessionId,
      traceparent,
    });

    if (!result.ok) return res.status(result.status).json(result.data);

    const analysis = result.data.choices?.[0]?.message?.content || '';
    return res.json({
      agent: 'stock-fundamental-agent',
      ticker,
      metrics: fundamentalData,
      analysis,
      reply: `🏛️ **${ticker} Fundamental Analysis (Direct Sub-Agent)**\n${analysis}`,
      model: result.data.model,
      usage: result.data.usage,
      platform_meta: result.data.platform_meta,
    });
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.listen(PORT, () => {
  console.log(`🏛️  stock-fundamental-agent listening on http://localhost:${PORT}`);
});
