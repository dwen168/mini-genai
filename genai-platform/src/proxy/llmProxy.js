import { trace, SpanStatusCode } from '@opentelemetry/api';
import { parseModelId, providers } from './providers.js';

const tracer = trace.getTracer('genai-platform.llm-proxy');

/**
 * Routes a chat completion request to the chosen provider with OTel GenAI tracing.
 */
export async function invokeLLM({ modelId, messages, temperature, metadata = {} }) {
  const { provider, model } = parseModelId(modelId);
  const adapter = providers[provider];

  if (!adapter) {
    throw new Error(`Unsupported provider "${provider}". Supported: ${Object.keys(providers).join(', ')}`);
  }

  return tracer.startActiveSpan(`llm.proxy.${provider}`, async (span) => {
    const startMs = Date.now();
    try {
      // OpenTelemetry GenAI semantic conventions (compatible with HoneyHive)
      span.setAttribute('gen_ai.system', provider);
      span.setAttribute('gen_ai.request.model', model);
      span.setAttribute('llm.model_id', `${provider}/${model}`);
      if (temperature != null) {
        span.setAttribute('gen_ai.request.temperature', temperature);
      }
      if (metadata.agentId) {
        span.setAttribute('agent.id', metadata.agentId);
      }
      if (metadata.sessionId) {
        span.setAttribute('session.id', metadata.sessionId);
      }

      const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
      if (lastUserMsg) {
        span.setAttribute('gen_ai.prompt', lastUserMsg.content);
      }

      const result = await adapter(model, messages, { temperature });
      const latencyMs = Date.now() - startMs;

      span.setAttribute('gen_ai.completion', result.content);
      span.setAttribute('gen_ai.usage.input_tokens', result.usage.prompt_tokens || 0);
      span.setAttribute('gen_ai.usage.output_tokens', result.usage.completion_tokens || 0);
      span.setAttribute('gen_ai.usage.total_tokens', result.usage.total_tokens || 0);
      span.setAttribute('llm.latency_ms', latencyMs);

      return {
        provider,
        model,
        modelId: `${provider}/${model}`,
        content: result.content,
        usage: result.usage,
        latencyMs,
      };
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      throw err;
    } finally {
      span.end();
    }
  });
}
