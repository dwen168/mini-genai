import '@mini-genai/sdk/otel';
import express from 'express';
import cors from 'cors';
import { createGenAIClient } from '@mini-genai/sdk';

const PORT = Number(process.env.STOCK_SCORE_PORT || 4015);
const GATEWAY_URL = process.env.GENAI_PLATFORM_URL || 'http://localhost:4000';

const genai = createGenAIClient({
  baseUrl: GATEWAY_URL,
  agentId: 'stock-scoring-agent',
  tenant: { businessUnit: 'wealth-advisory', clientId: 'stock-scoring-agent', workspaceId: 'ws-stock-advisory' },
  guardrails: { template: 'default' },
});

function computeDeterministicScore(tech, fund) {
  let score = 50;
  if (tech.return3mPct > 10) score += 15;
  else if (tech.return3mPct > 0) score += 8;
  else score -= 8;

  if (tech.currentPrice > tech.ma50) score += 10;
  if (tech.rsi14 >= 45 && tech.rsi14 <= 70) score += 8;
  else if (tech.rsi14 > 75) score -= 5;

  if (fund.revenueGrowthPct >= 15) score += 12;
  else if (fund.revenueGrowthPct >= 5) score += 6;

  if (fund.grossMarginPct >= 45) score += 7;
  if (fund.debtToEquity > 1.5) score -= 6;

  score = Math.max(10, Math.min(98, Math.round(score)));
  const rating = score >= 80 ? 'Strong Buy' : score >= 65 ? 'Outperform / Buy' : score >= 45 ? 'Hold / Neutral' : 'Underperform';
  return { score, rating };
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'stock-scoring-agent', port: PORT });
});

app.post('/handle', async (req, res) => {
  try {
    const {
      ticker,
      technicalReport,
      fundamentalReport,
      model = 'mock/demo',
      sessionId = 'default-session',
    } = req.body || {};
    const traceparent = req.header('traceparent');

    const { score, rating } = computeDeterministicScore(
      technicalReport?.metrics || {},
      fundamentalReport?.metrics || {}
    );

    const prompt = `Score ${ticker} based on sub-agent reports:
- Computed Score: ${score}/100 (${rating})
- Technical Summary: ${technicalReport?.analysis || ''}
- Fundamental Summary: ${fundamentalReport?.analysis || ''}
Give a 2-sentence scoring rationale.`;

    const result = await genai.chat.completions({
      model,
      messages: [
        { role: 'system', content: 'You are an Investment Scoring Sub-Agent. Explain the quantitative score concisely.' },
        { role: 'user', content: prompt },
      ],
      sessionId,
      traceparent,
    });

    if (!result.ok) return res.status(result.status).json(result.data);

    return res.json({
      agent: 'stock-scoring-agent',
      ticker,
      score,
      rating,
      rationale: result.data.choices?.[0]?.message?.content || '',
      platform_meta: result.data.platform_meta,
    });
  } catch (err) {
    return res.status(502).json({ error: { message: err.message } });
  }
});

app.listen(PORT, () => {
  console.log(`🎯 stock-scoring-agent listening on http://localhost:${PORT}`);
});
