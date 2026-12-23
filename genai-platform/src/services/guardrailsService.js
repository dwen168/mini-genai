import express from 'express';
import cors from 'cors';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config } from '../config.js';
import { runInputGuardrails, runOutputGuardrails } from '../guardrails/engine.js';
import { listTemplates, getTemplate, saveTemplate } from '../guardrails/policyLoader.js';
import { createRequestLogger } from './requestLogger.js';
import { signGuardrailToken } from '../security/attestation.js';

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'genai-guardrails';
const INSTANCE_ID = process.env.GUARDRAILS_INSTANCE_ID || 'gr-1';
const PORT = config.services.guardrailsPort;
const tracer = trace.getTracer(SERVICE_NAME);

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(createRequestLogger(SERVICE_NAME));

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: SERVICE_NAME,
    instanceId: INSTANCE_ID,
    port: PORT,
    pid: process.pid,
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
    uptimeSec: Math.round(process.uptime()),
    guardrailsEnabled: config.guardrails.enabled,
  });
});

app.get('/v1/guardrails/config', (_req, res) => {
  res.json({
    enabled: config.guardrails.enabled,
    llmJudgeModel: config.guardrails.llmJudgeModel,
    maxPromptChars: config.guardrails.maxPromptChars,
  });
});

app.put('/v1/guardrails/config', (req, res) => {
  const { enabled, llmJudgeModel, maxPromptChars } = req.body || {};
  if (typeof enabled === 'boolean') config.guardrails.enabled = enabled;
  if (llmJudgeModel) config.guardrails.llmJudgeModel = String(llmJudgeModel);
  if (maxPromptChars !== undefined && Number(maxPromptChars) > 0) {
    config.guardrails.maxPromptChars = Number(maxPromptChars);
  }
  res.json({
    saved: true,
    enabled: config.guardrails.enabled,
    llmJudgeModel: config.guardrails.llmJudgeModel,
    maxPromptChars: config.guardrails.maxPromptChars,
  });
});

app.get('/v1/guardrails/templates', (req, res) => {
  const includeBaseline = req.query.includeBaseline === 'true';
  res.json({
    object: 'list',
    data: listTemplates({ includeBaseline }),
  });
});

app.get('/v1/guardrails/templates/:name', (req, res) => {
  try {
    res.json(getTemplate(req.params.name));
  } catch (err) {
    res.status(404).json({ error: { message: err.message } });
  }
});

app.put('/v1/guardrails/templates/:name', (req, res) => {
  try {
    const saved = saveTemplate(req.params.name, req.body);
    res.json(saved);
  } catch (err) {
    res.status(400).json({ error: { message: err.message } });
  }
});

app.post('/v1/guardrails/evaluate', async (req, res) => {
  return tracer.startActiveSpan('guardrails.service.evaluate', async (span) => {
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
      span.setAttribute('guardrail.direction', direction);

      if (direction === 'output') {
        const result = await runOutputGuardrails(text || '', guardrailConfig);
        return res.json({ direction: 'output', ...result, traceId });
      }

      const inputMessages = Array.isArray(messages)
        ? messages
        : [{ role: 'user', content: String(text || '') }];
      const result = await runInputGuardrails(inputMessages, guardrailConfig);
      const guardrailToken = result.allowed ? signGuardrailToken(result.sanitizedMessages) : null;
      return res.json({ direction: 'input', ...result, ...(guardrailToken ? { guardrailToken } : {}), traceId });
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      return res.status(400).json({ error: { message: err.message }, traceId });
    } finally {
      span.end();
    }
  });
});

app.listen(PORT, () => {
  console.log(`🛡️  ${SERVICE_NAME} listening on http://localhost:${PORT}`);
});
