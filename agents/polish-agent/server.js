import express from 'express';
import cors from 'cors';
import { createGenAIClient } from '@mini-genai/sdk';

const PORT = Number(process.env.POLISH_AGENT_PORT || 4010);
const GATEWAY_URL = process.env.GENAI_PLATFORM_URL || 'http://localhost:4000';

const genai = createGenAIClient({
  baseUrl: GATEWAY_URL,
  agentId: 'polish-agent',
  tenant: {
    businessUnit: 'content-studio',
    clientId: 'polish-agent',
    workspaceId: 'ws-polish-agent',
  },
  guardrails: {
    template: 'default',
  },
});

const STYLES = {
  business: ['business', 'professional', '商业', '商务', '职场'],
  humorous: ['humorous', 'funny', 'witty', '幽默', '搞笑', '风趣'],
  formal: ['formal', 'academic', 'official', '正式', '官方', '书面'],
  concise: ['concise', 'short', 'brief', '简洁', '精简'],
};

function detectStyle(messages) {
  const combined = messages.map((m) => m.content || '').join(' ').toLowerCase();
  for (const [style, keywords] of Object.entries(STYLES)) {
    if (keywords.some((kw) => combined.includes(kw))) {
      return style;
    }
  }
  return null;
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'polish-agent',
    port: PORT,
    styles: Object.keys(STYLES),
    gateway: GATEWAY_URL,
  });
});

/**
 * Can be called directly (bypassing CM) OR invoked by CM after intent detection.
 * Body: { message?: string, messages?: array, style?: string, model?: string, sessionId?: string }
 */
app.post('/handle', async (req, res) => {
  try {
    const {
      message,
      messages: rawMessages,
      style: explicitStyle,
      model = 'mock/demo',
      sessionId = `polish-${Date.now()}`,
    } = req.body || {};

    const messages = Array.isArray(rawMessages) && rawMessages.length > 0
      ? rawMessages
      : message
        ? [{ role: 'user', content: message }]
        : [];

    if (messages.length === 0) {
      return res.status(400).json({ error: { message: 'Provide "message" or non-empty "messages".' } });
    }

    const chosenStyle = explicitStyle || detectStyle(messages);

    if (!chosenStyle) {
      return res.json({
        agent: 'polish-agent',
        needsStyleSelection: true,
        availableStyles: Object.keys(STYLES),
        reply:
          'Sure! I can polish your article. Which style do you prefer?\n' +
          '• **business** (商业/专业)\n' +
          '• **humorous** (幽默/风趣)\n' +
          '• **formal** (正式/书面)\n' +
          '• **concise** (简洁/精简)\n' +
          'Please reply with your preferred style and your text!',
        model: 'polish-agent/prompt',
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        platform_meta: { traceId: null, agent: 'polish-agent' },
      });
    }

    // Direct call to genai-gateway via @mini-genai/sdk (bypassing CM, caller-invoked guardrails)
    const llmMessages = [
      {
        role: 'system',
        content: `You are an expert Article Polish Agent. Rewrite and polish the user's text in a ${chosenStyle} style while preserving the original meaning.`,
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

    const reply = result.data.choices?.[0]?.message?.content || '';
    return res.json({
      agent: 'polish-agent',
      style: chosenStyle,
      needsStyleSelection: false,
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
  console.log(`✍️  polish-agent listening on http://localhost:${PORT} (Direct SDK -> Gateway, no CM)`);
});
