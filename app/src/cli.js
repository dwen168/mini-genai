import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { createGenAIClient, loadGuardrailRulesFile } from '@mini-genai/sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLATFORM_URL = process.env.GENAI_PLATFORM_URL || 'http://localhost:4000';
const MODEL = process.env.CHAT_MODEL || 'mock/demo';
const SESSION_ID = `cli-${Date.now()}`;

const appGuardrails = loadGuardrailRulesFile(path.join(__dirname, '../guardrails.rules.json'));
const genai = createGenAIClient({
  baseUrl: PLATFORM_URL,
  agentId: 'cli-chatbot',
  guardrails: appGuardrails,
});

const rl = readline.createInterface({ input, output });
const messages = [];

console.log(`Mini GenAI CLI Chatbot (model: ${MODEL}, template: ${appGuardrails.template}, platform: ${PLATFORM_URL})`);
console.log('Type your message and press Enter. Type "exit" to quit.\n');

while (true) {
  const userText = (await rl.question('You > ')).trim();
  if (!userText) continue;
  if (userText.toLowerCase() === 'exit') break;

  messages.push({ role: 'user', content: userText });

  try {
    const { ok, status, data } = await genai.chat.completions({
      model: MODEL,
      messages,
      sessionId: SESSION_ID,
    });

    if (!ok) {
      console.log(`Platform [${status}] > ${data.error?.message || 'Error'} (traceId: ${data.traceId || 'n/a'})\n`);
      messages.pop();
      continue;
    }

    const reply = data.choices?.[0]?.message?.content || '';
    messages.push({ role: 'assistant', content: reply });
    const meta = data.platform_meta || {};
    console.log(`Bot > ${reply}`);
    console.log(
      `      [model=${data.model} | template=${meta.guardrails?.template} | guardrail=${meta.guardrails?.input?.action} | latency=${meta.latencyMs}ms | traceId=${meta.traceId}]\n`
    );
  } catch (err) {
    console.error(`Error reaching genai-platform: ${err.message}\n`);
    messages.pop();
  }
}

rl.close();
