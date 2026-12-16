import 'dotenv/config';

export const config = {
  port: Number(process.env.GATEWAY_PORT || process.env.PORT || 4000),
  services: {
    gatewayPort: Number(process.env.GATEWAY_PORT || process.env.PORT || 4000),
    guardrailsPort: Number(process.env.GUARDRAILS_PORT || 4001),
    llmProxyPort: Number(process.env.LLM_PROXY_PORT || 4002),
    evalPort: Number(process.env.EVAL_PORT || 4003),
    guardrailsUrl: process.env.GUARDRAILS_URL || 'http://localhost:4001',
    llmProxyUrl: process.env.LLM_PROXY_URL || 'http://localhost:4002',
    evalUrl: process.env.EVAL_URL || 'http://localhost:4003',
  },
  eval: {
    onlineEnabled: process.env.ONLINE_EVAL_ENABLED !== 'false',
    latencySlaMs: Number(process.env.EVAL_LATENCY_SLA_MS || 3000),
  },
  providers: {
    openai: {
      apiKey: process.env.OPENAI_API_KEY || '',
      baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    },
    google: {
      apiKey: process.env.GOOGLE_API_KEY || '',
      baseUrl: process.env.GOOGLE_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta',
    },
    ollama: {
      baseUrl: process.env.OLLAMA_BASE_URL || 'http://localhost:11434',
    },
  },
  guardrails: {
    enabled: process.env.GUARDRAILS_ENABLED !== 'false',
    maxPromptChars: Number(process.env.GUARDRAILS_MAX_PROMPT_CHARS || 4000),
  },
  telemetry: {
    serviceName: process.env.OTEL_SERVICE_NAME || 'genai-platform',
    otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318/v1/traces',
    consoleExporter: process.env.OTEL_CONSOLE_EXPORTER === 'true',
    honeyhiveApiKey: process.env.HONEYHIVE_API_KEY || '',
    honeyhiveProject: process.env.HONEYHIVE_PROJECT || 'mini-genai-demo',
    honeyhiveSource: process.env.HONEYHIVE_SOURCE || 'dev',
  },
};

export const MODEL_CATALOG = [
  {
    id: 'mock/demo',
    provider: 'mock',
    model: 'demo',
    description: 'Built-in mock model for local demos without API keys',
    configured: true,
  },
  {
    id: 'ollama/llama3.2',
    provider: 'ollama',
    model: 'llama3.2',
    description: 'Local Ollama Llama 3.2',
    configured: true,
  },
  {
    id: 'ollama/mistral',
    provider: 'ollama',
    model: 'mistral',
    description: 'Local Ollama Mistral',
    configured: true,
  },
  {
    id: 'openai/gpt-4o-mini',
    provider: 'openai',
    model: 'gpt-4o-mini',
    description: 'OpenAI GPT-4o Mini',
    configured: Boolean(config.providers.openai.apiKey),
  },
  {
    id: 'openai/gpt-4o',
    provider: 'openai',
    model: 'gpt-4o',
    description: 'OpenAI GPT-4o',
    configured: Boolean(config.providers.openai.apiKey),
  },
  {
    id: 'google/gemini-2.5-flash',
    provider: 'google',
    model: 'gemini-2.5-flash',
    description: 'Google Gemini 2.5 Flash',
    configured: Boolean(config.providers.google.apiKey),
  },
];
