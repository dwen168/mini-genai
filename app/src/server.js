import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGenAIClient, loadGuardrailRulesFile } from '@mini-genai/sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

const PORT = Number(process.env.PORT || 3000);
const PLATFORM_URL = process.env.GENAI_PLATFORM_URL || 'http://localhost:4000';
const AGENT_ID = process.env.AGENT_ID || 'demo-chatbot';

const appGuardrails = loadGuardrailRulesFile(path.join(__dirname, '../guardrails.rules.json'));
const genai = createGenAIClient({
  baseUrl: PLATFORM_URL,
  agentId: AGENT_ID,
  guardrails: appGuardrails,
});

app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

app.get('/api/models', async (_req, res) => {
  try {
    const result = await genai.models.list();
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({
      error: { message: `Cannot reach genai-platform at ${PLATFORM_URL}: ${err.message}` },
    });
  }
});

app.post('/api/chat', async (req, res) => {
  try {
    const { model, messages, sessionId } = req.body || {};
    const result = await genai.chat.completions({
      model,
      messages,
      sessionId: sessionId || 'web-session',
    });
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({
      error: { message: `Cannot reach genai-platform at ${PLATFORM_URL}: ${err.message}` },
    });
  }
});

app.listen(PORT, () => {
  console.log(`💬 Chatbot UI listening on http://localhost:${PORT}`);
  console.log(`   Connected to genai-platform at ${PLATFORM_URL} via @mini-genai/sdk`);
  console.log(`   Guardrail template: ${appGuardrails.template} (+${appGuardrails.customRules.length} app rules)`);
});
