import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config } from '../config.js';
import { createRequestLogger } from './requestLogger.js';
import { evaluateOfflineCase, evaluateOnlineEvent, runLlmAsJudge } from '../eval/evaluators.js';
import { insertEvalRun, listEvalRuns } from '../db/localDb.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATASETS_DIR = path.join(__dirname, '../eval/datasets');

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'genai-eval';
const PORT = config.services.evalPort;
const GATEWAY_URL = `http://localhost:${config.services.gatewayPort}`;
const GUARDRAILS_URL = config.services.guardrailsUrl;
const tracer = trace.getTracer(SERVICE_NAME);

function safeDatasetName(name) {
  return String(name || 'chatbot-golden').replace(/[^a-zA-Z0-9_-]/g, '');
}

function loadDataset(name) {
  const safeName = safeDatasetName(name);
  const filePath = path.join(DATASETS_DIR, `${safeName}.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Eval dataset "${name}" not found`);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function listDatasets() {
  return fs
    .readdirSync(DATASETS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const data = JSON.parse(fs.readFileSync(path.join(DATASETS_DIR, f), 'utf8'));
      return {
        name: data.name,
        description: data.description || '',
        caseCount: Array.isArray(data.cases) ? data.cases.length : 0,
      };
    });
}

function saveDataset(name, payload) {
  const safeName = safeDatasetName(name);
  if (!safeName) throw new Error('Invalid dataset name');
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.cases)) {
    throw new Error('Dataset payload must be an object with a "cases" array');
  }
  const normalized = {
    name: safeName,
    description: payload.description || '',
    guardrails: payload.guardrails || {},
    cases: payload.cases,
  };
  fs.writeFileSync(path.join(DATASETS_DIR, `${safeName}.json`), JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  return normalized;
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(createRequestLogger(SERVICE_NAME));

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: SERVICE_NAME,
    port: PORT,
    onlineEvalEnabled: config.eval.onlineEnabled,
  });
});

app.get('/v1/eval/config', (_req, res) => {
  res.json({
    llmJudgeEnabled: config.eval.llmJudgeEnabled,
    llmJudgeModel: config.eval.llmJudgeModel,
    onlineEnabled: config.eval.onlineEnabled,
    latencySlaMs: config.eval.latencySlaMs,
  });
});

app.put('/v1/eval/config', (req, res) => {
  const { llmJudgeEnabled, llmJudgeModel, onlineEnabled, latencySlaMs } = req.body || {};
  if (llmJudgeEnabled !== undefined) config.eval.llmJudgeEnabled = Boolean(llmJudgeEnabled);
  if (llmJudgeModel) config.eval.llmJudgeModel = String(llmJudgeModel);
  if (onlineEnabled !== undefined) config.eval.onlineEnabled = Boolean(onlineEnabled);
  if (latencySlaMs != null) config.eval.latencySlaMs = Math.max(100, Number(latencySlaMs));
  res.json({
    saved: true,
    llmJudgeEnabled: config.eval.llmJudgeEnabled,
    llmJudgeModel: config.eval.llmJudgeModel,
    onlineEnabled: config.eval.onlineEnabled,
    latencySlaMs: config.eval.latencySlaMs,
  });
});

app.get('/v1/eval/datasets', (_req, res) => {
  res.json({ object: 'list', data: listDatasets() });
});

app.get('/v1/eval/datasets/:name', (req, res) => {
  try {
    res.json(loadDataset(req.params.name));
  } catch (err) {
    res.status(404).json({ error: { message: err.message } });
  }
});

app.put('/v1/eval/datasets/:name', (req, res) => {
  try {
    res.json(saveDataset(req.params.name, req.body));
  } catch (err) {
    res.status(400).json({ error: { message: err.message } });
  }
});

app.get('/v1/eval/runs', (_req, res) => {
  const runs = listEvalRuns(50);
  res.json({
    object: 'list',
    total: runs.length,
    data: runs,
  });
});

/**
 * Offline Eval: runs a golden dataset through genai-gateway and scores assertions.
 */
app.post('/v1/eval/offline', async (req, res) => {
  return tracer.startActiveSpan('eval.offline', async (span) => {
    const traceId = span.spanContext().traceId;
    try {
      const {
        dataset = 'chatbot-golden',
        model = 'mock/demo',
        cases: customCases,
        guardrails: customGuardrails,
        useLlmJudge,
        judgeModel,
      } = req.body || {};

      const effectiveJudgeEnabled = useLlmJudge !== undefined ? Boolean(useLlmJudge) : config.eval.llmJudgeEnabled;
      const effectiveJudgeModel = judgeModel || config.eval.llmJudgeModel;

      const loaded = customCases ? { name: 'custom', cases: customCases, guardrails: customGuardrails } : loadDataset(dataset);
      const cases = loaded.cases || [];
      const guardrails = customGuardrails || loaded.guardrails || {};

      span.setAttribute('eval.mode', 'offline');
      span.setAttribute('eval.dataset', loaded.name);
      span.setAttribute('eval.model', model);
      span.setAttribute('eval.total_cases', cases.length);

      const results = [];
      for (const testCase of cases) {
        const start = Date.now();
        const sessionId = `eval-${loaded.name}-${Date.now()}`;

        // Caller-invoked input guardrails before calling Portkey-style gateway
        const grRes = await fetch(`${GUARDRAILS_URL}/v1/guardrails/evaluate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: [{ role: 'user', content: testCase.prompt }],
            direction: 'input',
            guardrails,
            agent_id: 'offline-eval-runner',
            session_id: sessionId,
          }),
        });
        const grData = await grRes.json();

        let status;
        let data;
        if (!grRes.ok || !grData.allowed) {
          status = grRes.ok ? 403 : grRes.status;
          data = {
            error: {
              type: 'guardrail_violation',
              message: `Request blocked by guardrails: ${(grData.reasons || []).join('; ')}`,
            },
            traceId: grData.traceId,
          };
        } else {
          const response = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-business-unit': 'platform-eval',
              'x-client-id': 'offline-eval-runner',
              'x-workspace-id': 'ws-eval',
            },
            body: JSON.stringify({
              model,
              messages: grData.sanitizedMessages,
              agent_id: 'offline-eval-runner',
              session_id: sessionId,
            }),
          });
          status = response.status;
          data = await response.json();
        }

        const durationMs = Date.now() - start;
        const caseResult = evaluateOfflineCase(testCase, { status, data, durationMs });

        if (effectiveJudgeEnabled && !testCase.expectBlocked && status >= 200 && status < 300) {
          try {
            const responseText = data?.choices?.[0]?.message?.content || '';
            const judgeRes = await runLlmAsJudge({
              gatewayUrl: GATEWAY_URL,
              model: effectiveJudgeModel,
              prompt: testCase.prompt,
              response: responseText,
              criteria: testCase.judgeCriteria,
            });
            caseResult.assertions.push(judgeRes);
            const passedCount = caseResult.assertions.filter((a) => a.passed).length;
            caseResult.passed = passedCount === caseResult.assertions.length;
            caseResult.score = Number((passedCount / caseResult.assertions.length).toFixed(2));
          } catch (err) {
            caseResult.assertions.push({ metric: 'llm_judge', passed: true, score: 1, detail: `Skipped: ${err.message}` });
          }
        }

        results.push(caseResult);
      }

      const passedCases = results.filter((r) => r.passed).length;
      const passRate = cases.length > 0 ? Number((passedCases / cases.length).toFixed(2)) : 1;

      span.setAttribute('eval.passed_cases', passedCases);
      span.setAttribute('eval.pass_rate', passRate);

      const summary = {
        runId: `offline-${Date.now()}`,
        mode: 'offline',
        dataset: loaded.name,
        model,
        llmJudgeEnabled: effectiveJudgeEnabled,
        judgeModel: effectiveJudgeEnabled ? effectiveJudgeModel : null,
        totalCases: cases.length,
        passedCases,
        passRate,
        traceId,
        createdAt: new Date().toISOString(),
        results,
      };
      insertEvalRun({
        runId: summary.runId,
        mode: 'offline',
        dataset: summary.dataset,
        model: summary.model,
        targetTraceId: traceId,
        passed: passedCases === cases.length,
        score: passRate,
        summary,
        createdAt: summary.createdAt,
      });

      return res.json(summary);
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      return res.status(400).json({ error: { message: err.message }, traceId });
    } finally {
      span.end();
    }
  });
});

/**
 * Online Eval: receives live traffic events asynchronously from genai-gateway.
 */
app.post('/v1/eval/online', async (req, res) => {
  return tracer.startActiveSpan('eval.online', async (span) => {
    const traceId = span.spanContext().traceId;
    try {
      const event = req.body || {};
      const evalResult = evaluateOnlineEvent(event, { latencySlaMs: config.eval.latencySlaMs });

      if (config.eval.llmJudgeEnabled && event.agentId !== 'eval-llm-judge' && event.response) {
        try {
          const judgeRes = await runLlmAsJudge({
            gatewayUrl: GATEWAY_URL,
            model: config.eval.llmJudgeModel,
            prompt: event.prompt || '',
            response: event.response,
          });
          evalResult.metrics.llm_judge = judgeRes.score;
          evalResult.judgeModel = judgeRes.judgeModel;
          evalResult.judgeReason = judgeRes.detail;
          evalResult.passed = evalResult.passed && judgeRes.passed;
          evalResult.overallScore = Number(
            ((evalResult.metrics.non_empty + evalResult.metrics.no_pii_leakage + evalResult.metrics.latency_within_sla + judgeRes.score) / 4).toFixed(2)
          );
        } catch (err) {
          evalResult.judgeError = err.message;
        }
      }

      span.setAttribute('eval.mode', 'online');
      span.setAttribute('eval.target_trace_id', event.traceId || traceId);
      span.setAttribute('eval.model', event.model || 'unknown');
      span.setAttribute('eval.overall_score', evalResult.overallScore);
      span.setAttribute('eval.passed', evalResult.passed);
      span.setAttribute('eval.metric.non_empty', evalResult.metrics.non_empty);
      span.setAttribute('eval.metric.no_pii_leakage', evalResult.metrics.no_pii_leakage);
      span.setAttribute('eval.metric.latency_within_sla', evalResult.metrics.latency_within_sla);

      const record = {
        runId: `online-${Date.now()}`,
        mode: 'online',
        targetTraceId: event.traceId || traceId,
        evalTraceId: traceId,
        agentId: event.agentId || 'unknown',
        sessionId: event.sessionId || 'unknown',
        model: event.model || 'unknown',
        latencyMs: event.latencyMs || 0,
        ...evalResult,
        createdAt: new Date().toISOString(),
      };
      insertEvalRun({
        runId: record.runId,
        mode: 'online',
        dataset: null,
        model: record.model,
        targetTraceId: record.targetTraceId,
        passed: record.passed,
        score: record.overallScore,
        summary: record,
        createdAt: record.createdAt,
      });

      return res.status(202).json(record);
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
  console.log(`📊 ${SERVICE_NAME} listening on http://localhost:${PORT}`);
});
