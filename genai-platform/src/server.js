import express from 'express';
import cors from 'cors';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config, MODEL_CATALOG } from './config.js';
import { runInputGuardrails, runOutputGuardrails } from './guardrails/engine.js';
import { listTemplates } from './guardrails/policyLoader.js';
import { invokeLLM } from './proxy/llmProxy.js';

const app = express();
const tracer = trace.getTracer('genai-platform.server');

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Simple structured request logger with traceId correlation
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const activeSpan = trace.getActiveSpan();
    const traceId = activeSpan?.spanContext()?.traceId || 'none';
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'info',
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Date.now() - start,
        traceId,
      })
    );
  });
  next();
});

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: config.telemetry.serviceName,
    guardrailsEnabled: config.guardrails.enabled,
  });
});

app.get('/v1/models', (_req, res) => {
  res.json({
    object: 'list',
    data: MODEL_CATALOG,
  });
});

app.get('/v1/guardrails/templates', (_req, res) => {
  res.json({
    object: 'list',
    data: listTemplates(),
  });
});

app.post('/v1/guardrails/evaluate', async (req, res) => {
  return tracer.startActiveSpan('genai.guardrails_evaluate', async (span) => {
    const traceId = span.spanContext().traceId;
    try {
      const {
        messages,
        text,
        direction = 'input',
        guardrails: guardrailConfig = {},
        agent_id: agentId = 'default-agent',
        session_id: sessionId = 'default-session',
      } = req.body || {};

      span.setAttribute('agent.id', agentId);
      span.setAttribute('session.id', sessionId);

      if (direction === 'output') {
        const result = await runOutputGuardrails(text || '', guardrailConfig);
        return res.json({ direction: 'output', ...result, traceId });
      }

      const inputMessages = Array.isArray(messages)
        ? messages
        : [{ role: 'user', content: String(text || '') }];
      const result = await runInputGuardrails(inputMessages, guardrailConfig);
      return res.json({ direction: 'input', ...result, traceId });
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      return res.status(400).json({ error: { message: err.message }, traceId });
    } finally {
      span.end();
    }
  });
});

app.post('/v1/chat/completions', async (req, res) => {
  return tracer.startActiveSpan('genai.chat_completion', async (span) => {
    const traceId = span.spanContext().traceId;
    try {
      const {
        model = 'mock/demo',
        messages,
        temperature,
        agent_id: agentId = 'default-agent',
        session_id: sessionId = 'default-session',
        guardrails: guardrailConfig = {},
      } = req.body || {};

      if (!Array.isArray(messages) || messages.length === 0) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'Missing messages array' });
        return res.status(400).json({
          error: { message: 'Request body must include a non-empty "messages" array.' },
          traceId,
        });
      }

      span.setAttribute('agent.id', agentId);
      span.setAttribute('session.id', sessionId);
      span.setAttribute('llm.requested_model', model);

      // 1. Input Guardrails (baseline + template + app customRules)
      const inputCheck = await runInputGuardrails(messages, guardrailConfig);
      if (!inputCheck.allowed) {
        span.setAttribute('guardrail.blocked', true);
        return res.status(403).json({
          error: {
            type: 'guardrail_violation',
            message: `Request blocked by guardrails: ${inputCheck.reasons.join('; ')}`,
          },
          guardrails: {
            input: {
              action: inputCheck.action,
              reasons: inputCheck.reasons,
              findings: inputCheck.findings,
            },
          },
          traceId,
        });
      }

      // 2. LLM Proxy
      const llmResult = await invokeLLM({
        modelId: model,
        messages: inputCheck.sanitizedMessages,
        temperature,
        metadata: { agentId, sessionId },
      });

      // 3. Output Guardrails
      const outputCheck = await runOutputGuardrails(llmResult.content, guardrailConfig);
      if (!outputCheck.allowed) {
        span.setAttribute('guardrail.output_blocked', true);
        return res.status(403).json({
          error: {
            type: 'guardrail_violation',
            message: `Response blocked by output guardrails: ${outputCheck.reasons.join('; ')}`,
          },
          guardrails: {
            template: inputCheck.policyMeta?.template,
            output: {
              action: outputCheck.action,
              reasons: outputCheck.reasons,
              findings: outputCheck.findings,
            },
          },
          traceId,
        });
      }

      return res.json({
        id: `chatcmpl-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: llmResult.modelId,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: outputCheck.text,
            },
            finish_reason: 'stop',
          },
        ],
        usage: llmResult.usage,
        platform_meta: {
          traceId,
          provider: llmResult.provider,
          latencyMs: llmResult.latencyMs,
          guardrails: {
            template: inputCheck.policyMeta?.template,
            appRulesCount: inputCheck.policyMeta?.appRulesCount,
            input: {
              action: inputCheck.action,
              findings: inputCheck.findings,
            },
            output: {
              action: outputCheck.action,
              findings: outputCheck.findings,
            },
          },
        },
      });
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      return res.status(502).json({
        error: {
          type: 'proxy_error',
          message: err.message || 'Upstream LLM provider error',
        },
        traceId,
      });
    } finally {
      span.end();
    }
  });
});

app.listen(config.port, () => {
  console.log(`🚀 genai-platform listening on http://localhost:${config.port}`);
  console.log(`   Guardrails: ${config.guardrails.enabled ? 'ENABLED' : 'DISABLED'}`);
  console.log(`   OTel OTLP Endpoint: ${config.telemetry.otlpEndpoint}`);
});
