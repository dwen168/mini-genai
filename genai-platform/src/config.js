import 'dotenv/config';

export const config = {
  port: Number(process.env.GATEWAY_PORT || process.env.PORT || 4000),
  services: {
    gatewayPort: Number(process.env.GATEWAY_PORT || process.env.PORT || 4000),
    guardrailsPort: Number(process.env.GUARDRAILS_PORT || 4001),
    llmProxyPort: Number(process.env.LLM_PROXY_PORT || 4002),
    evalPort: Number(process.env.EVAL_PORT || 4003),
    cmPort: Number(process.env.CM_PORT || 4004),
    agentPort: Number(process.env.AGENT_PORT || 4005),
    registryPort: Number(process.env.REGISTRY_PORT || 4006),
    appRegistryPort: Number(process.env.APP_REGISTRY_PORT || 4007),
    otelCollectorPort: Number(process.env.OTEL_COLLECTOR_PORT || 4318),
    guardrailsUrl: process.env.GUARDRAILS_URL || 'http://localhost:4001',
    llmProxyUrl: process.env.LLM_PROXY_URL || 'http://localhost:4002',
    evalUrl: process.env.EVAL_URL || 'http://localhost:4003',
    cmUrl: process.env.CM_URL || 'http://localhost:4004',
    agentUrl: process.env.AGENT_URL || 'http://localhost:4005',
    registryUrl: process.env.REGISTRY_URL || 'http://localhost:4006',
    appRegistryUrl: process.env.APP_REGISTRY_URL || 'http://localhost:4007',
    otelCollectorUrl: process.env.OTEL_COLLECTOR_URL || 'http://localhost:4318',
    polishAgentUrl: process.env.POLISH_AGENT_URL || 'http://localhost:4010',
    calculatorAgentUrl: process.env.CALCULATOR_AGENT_URL || 'http://localhost:4011',
    stockAdvisorUrl: process.env.STOCK_ADVISOR_URL || 'http://localhost:4012',
    stockTechUrl: process.env.STOCK_TECH_URL || 'http://localhost:4013',
    stockFundUrl: process.env.STOCK_FUND_URL || 'http://localhost:4014',
    calculatorMcpUrl: process.env.CALCULATOR_MCP_URL || 'http://localhost:4020',
  },
  gateway: {
    rateLimitRpm: Number(process.env.GATEWAY_RATE_LIMIT_RPM || 60),
    defaultFallbackModel: process.env.GATEWAY_FALLBACK_MODEL || 'mock/demo',
  },
  eval: {
    onlineEnabled: process.env.ONLINE_EVAL_ENABLED !== 'false',
    latencySlaMs: Number(process.env.EVAL_LATENCY_SLA_MS || 3000),
    llmJudgeEnabled: process.env.EVAL_LLM_JUDGE_ENABLED === 'true',
    llmJudgeModel: process.env.EVAL_LLM_JUDGE_MODEL || 'ollama/gemma3:4b',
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
    llmJudgeModel: process.env.GUARDRAILS_LLM_MODEL || 'ollama/gemma3:4b',
  },
  security: {
    internalToken: process.env.PLATFORM_INTERNAL_SECRET || 'mini-genai-internal-secret',
    guardrailTokenTtlMs: Number(process.env.GUARDRAIL_TOKEN_TTL_MS || 60000),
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
