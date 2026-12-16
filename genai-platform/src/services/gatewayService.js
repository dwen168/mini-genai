import express from 'express';
import cors from 'cors';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config } from '../config.js';
import { createRequestLogger } from './requestLogger.js';

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'genai-gateway';
const PORT = config.services.gatewayPort;
const GUARDRAILS_URL = config.services.guardrailsUrl;
const LLM_PROXY_URL = config.services.llmProxyUrl;
const EVAL_URL = config.services.evalUrl;
const tracer = trace.getTracer(SERVICE_NAME);

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(createRequestLogger(SERVICE_NAME));

async function forwardJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  return { status: res.status, ok: res.ok, data };
}

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: SERVICE_NAME,
    port: PORT,
    downstream: {
      guardrails: GUARDRAILS_URL,
      llmProxy: LLM_PROXY_URL,
      eval: EVAL_URL,
    },
  });
});

app.get('/v1/models', async (_req, res) => {
  try {
    const result = await forwardJson(`${LLM_PROXY_URL}/v1/models`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `LLM Proxy unreachable: ${err.message}` } });
  }
});

app.get('/v1/guardrails/templates', async (_req, res) => {
  try {
    const result = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/templates`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Guardrails service unreachable: ${err.message}` } });
  }
});

app.post('/v1/guardrails/evaluate', async (req, res) => {
  try {
    const result = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/evaluate`, {
      method: 'POST',
      body: JSON.stringify(req.body || {}),
    });
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Guardrails service unreachable: ${err.message}` } });
  }
});

app.post('/v1/eval/offline', async (req, res) => {
  try {
    const result = await forwardJson(`${EVAL_URL}/v1/eval/offline`, {
      method: 'POST',
      body: JSON.stringify(req.body || {}),
    });
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Eval service unreachable: ${err.message}` } });
  }
});

app.get('/v1/eval/runs', async (_req, res) => {
  try {
    const result = await forwardJson(`${EVAL_URL}/v1/eval/runs`);
    res.status(result.status).json(result.data);
  } catch (err) {
    res.status(502).json({ error: { message: `Eval service unreachable: ${err.message}` } });
  }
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

      // 1. Call Guardrails Service (input) — OTel automatically injects traceparent header
      const inputRes = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/evaluate`, {
        method: 'POST',
        body: JSON.stringify({
          messages,
          direction: 'input',
          guardrails: guardrailConfig,
          agent_id: agentId,
          session_id: sessionId,
        }),
      });
      if (!inputRes.ok) {
        return res.status(inputRes.status).json({ ...inputRes.data, traceId });
      }
      const inputCheck = inputRes.data;

      if (!inputCheck.allowed) {
        span.setAttribute('guardrail.blocked', true);
        return res.status(403).json({
          error: {
            type: 'guardrail_violation',
            message: `Request blocked by guardrails: ${inputCheck.reasons.join('; ')}`,
          },
          guardrails: {
            template: inputCheck.policyMeta?.template,
            input: {
              action: inputCheck.action,
              reasons: inputCheck.reasons,
              findings: inputCheck.findings,
            },
          },
          traceId,
        });
      }

      // 2. Call LLM Proxy Service — OTel automatically injects traceparent header
      const proxyRes = await forwardJson(`${LLM_PROXY_URL}/v1/proxy/completions`, {
        method: 'POST',
        body: JSON.stringify({
          model,
          messages: inputCheck.sanitizedMessages,
          temperature,
          agent_id: agentId,
          session_id: sessionId,
        }),
      });
      if (!proxyRes.ok) {
        return res.status(proxyRes.status).json({ ...proxyRes.data, traceId });
      }
      const llmResult = proxyRes.data;

      // 3. Call Guardrails Service (output) — OTel automatically injects traceparent header
      const outputRes = await forwardJson(`${GUARDRAILS_URL}/v1/guardrails/evaluate`, {
        method: 'POST',
        body: JSON.stringify({
          text: llmResult.content,
          direction: 'output',
          guardrails: guardrailConfig,
          agent_id: agentId,
          session_id: sessionId,
        }),
      });
      if (!outputRes.ok) {
        return res.status(outputRes.status).json({ ...outputRes.data, traceId });
      }
      const outputCheck = outputRes.data;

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

      // 4. Async Online Eval (fire-and-forget, adds 0ms latency to user response)
      if (config.eval.onlineEnabled && agentId !== 'offline-eval-runner') {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user');
        fetch(`${EVAL_URL}/v1/eval/online`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            traceId,
            agentId,
            sessionId,
            model: llmResult.modelId,
            prompt: lastUser?.content || '',
            response: outputCheck.text,
            latencyMs: llmResult.latencyMs,
          }),
        }).catch(() => {});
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
          downstreamTraceIds: {
            guardrailsInput: inputCheck.traceId,
            llmProxy: llmResult.traceId,
            guardrailsOutput: outputCheck.traceId,
          },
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
          type: 'gateway_error',
          message: err.message || 'Gateway orchestration error',
        },
        traceId,
      });
    } finally {
      span.end();
    }
  });
});

app.listen(PORT, () => {
  console.log(`🚀 ${SERVICE_NAME} listening on http://localhost:${PORT}`);
  console.log(`   -> Guardrails Service: ${GUARDRAILS_URL}`);
  console.log(`   -> LLM Proxy Service:  ${LLM_PROXY_URL}`);
});
