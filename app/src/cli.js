import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { createGenAIClient, loadGuardrailRulesFile } from '@mini-genai/sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLATFORM_URL = process.env.GENAI_PLATFORM_URL || 'http://localhost:4000';
const CM_URL = process.env.GENAI_CM_URL || 'http://localhost:4004';
const MODEL = process.env.CHAT_MODEL || 'mock/demo';
const SESSION_ID = process.env.SESSION_ID || `cli-${Date.now()}`;

const appGuardrails = loadGuardrailRulesFile(path.join(__dirname, '../guardrails.rules.json'));
const genai = createGenAIClient({
  baseUrl: PLATFORM_URL,
  cmBaseUrl: CM_URL,
  agentId: 'cli-chatbot',
  guardrails: appGuardrails,
});

const rl = readline.createInterface({ input, output });

console.log(`Mini GenAI CLI Chatbot (model: ${MODEL}, session: ${SESSION_ID}, CM: ${CM_URL})`);
console.log('Type your message and press Enter. Type "exit" to quit.\n');

while (true) {
  const userText = (await rl.question('You > ')).trim();
  if (!userText) continue;
  if (userText.toLowerCase() === 'exit') break;

  try {
    const { ok, status, data } = await genai.conversations.send({
      sessionId: SESSION_ID,
      channel: 'cli',
      message: userText,
      model: MODEL,
    });

    if (!ok) {
      console.log(`CM/Platform [${status}] > ${data.error?.message || 'Error'} (traceId: ${data.traceId || 'n/a'})\n`);
      continue;
    }

    const meta = data.platform_meta || {};
    console.log(`Bot (${data.routedAgent}) > ${data.reply}`);
    console.log(
      `      [model=${data.model} | turns=${data.historyLength} | channels=${(data.channelsUsed || []).join(',')} | guardrail=${meta.guardrails?.input?.action} | latency=${meta.latencyMs}ms | traceId=${meta.traceId}]\n`
    );
  } catch (err) {
    console.error(`Error reaching genai-cm: ${err.message}\n`);
  }
}

rl.close();
