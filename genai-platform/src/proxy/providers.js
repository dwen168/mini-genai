import { config } from '../config.js';

/**
 * Parse a model identifier like "openai/gpt-4o-mini" or "ollama/llama3.2".
 * Defaults to mock/demo if omitted.
 */
export function parseModelId(modelId = 'mock/demo') {
  const slashIdx = modelId.indexOf('/');
  if (slashIdx === -1) {
    return { provider: 'mock', model: modelId };
  }
  return {
    provider: modelId.slice(0, slashIdx).toLowerCase(),
    model: modelId.slice(slashIdx + 1),
  };
}

async function callMock(model, messages) {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const prompt = lastUser?.content || '';
  const reply = `[mock/${model}] Echo from centralised GenAI Platform: "${prompt}"`;
  return {
    content: reply,
    usage: {
      prompt_tokens: Math.ceil(prompt.length / 4),
      completion_tokens: Math.ceil(reply.length / 4),
      total_tokens: Math.ceil((prompt.length + reply.length) / 4),
    },
  };
}

async function callOllama(model, messages, options = {}) {
  const url = `${config.providers.ollama.baseUrl}/api/chat`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      stream: false,
      options: options.temperature != null ? { temperature: options.temperature } : undefined,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Ollama error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return {
    content: data.message?.content || '',
    usage: {
      prompt_tokens: data.prompt_eval_count || 0,
      completion_tokens: data.eval_count || 0,
      total_tokens: (data.prompt_eval_count || 0) + (data.eval_count || 0),
    },
  };
}

async function callOpenAI(model, messages, options = {}) {
  const apiKey = config.providers.openai.apiKey;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not configured on genai-platform');
  }

  const url = `${config.providers.openai.baseUrl}/chat/completions`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: options.temperature ?? 0.7,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`OpenAI error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return {
    content: data.choices?.[0]?.message?.content || '',
    usage: data.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

async function callGoogle(model, messages, options = {}) {
  const apiKey = config.providers.google.apiKey;
  if (!apiKey) {
    throw new Error('GOOGLE_API_KEY is not configured on genai-platform');
  }

  const systemMessages = messages.filter((m) => m.role === 'system');
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

  const body = {
    contents,
    generationConfig: {
      temperature: options.temperature ?? 0.7,
    },
  };
  if (systemMessages.length > 0) {
    body.systemInstruction = {
      parts: [{ text: systemMessages.map((m) => m.content).join('\n') }],
    };
  }

  const url = `${config.providers.google.baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Gemini error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const content = data.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  const meta = data.usageMetadata || {};
  return {
    content,
    usage: {
      prompt_tokens: meta.promptTokenCount || 0,
      completion_tokens: meta.candidatesTokenCount || 0,
      total_tokens: meta.totalTokenCount || 0,
    },
  };
}

export const providers = {
  mock: callMock,
  ollama: callOllama,
  openai: callOpenAI,
  google: callGoogle,
};
