import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../../data');
const DB_PATH = process.env.LOCAL_DB_PATH || path.join(DATA_DIR, 'platform.db');

let dbInstance = null;

export function getDb() {
  if (dbInstance) return dbInstance;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH, { timeout: 5000 });
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS spans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trace_id TEXT NOT NULL,
      span_id TEXT NOT NULL,
      parent_span_id TEXT,
      service_name TEXT NOT NULL,
      span_name TEXT NOT NULL,
      session_id TEXT,
      status_code INTEGER DEFAULT 0,
      duration_ms REAL DEFAULT 0,
      start_time_ms INTEGER NOT NULL,
      attributes_json TEXT DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_spans_trace_id ON spans(trace_id);
    CREATE INDEX IF NOT EXISTS idx_spans_created_at ON spans(created_at DESC);
  `);
  // Safe migration for existing platform.db
  const cols = db.prepare(`PRAGMA table_info(spans)`).all();
  if (!cols.some((c) => c.name === 'session_id')) {
    db.exec(`ALTER TABLE spans ADD COLUMN session_id TEXT;`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_spans_session_id ON spans(session_id);`);
  db.exec(`

    CREATE TABLE IF NOT EXISTS eval_runs (
      run_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL,
      dataset TEXT,
      model TEXT,
      target_trace_id TEXT,
      passed INTEGER NOT NULL,
      score REAL NOT NULL,
      summary_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_eval_runs_created_at ON eval_runs(created_at DESC);
  `);
  dbInstance = db;
  return dbInstance;
}

export function insertSpans(spanRows) {
  if (!Array.isArray(spanRows) || spanRows.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO spans (
      trace_id, span_id, parent_span_id, service_name, span_name, session_id,
      status_code, duration_ms, start_time_ms, attributes_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const s of spanRows) {
      stmt.run(
        s.traceId,
        s.spanId,
        s.parentSpanId || null,
        s.serviceName,
        s.spanName,
        s.sessionId || s.attributes?.['session.id'] || s.attributes?.['cm.session_id'] || null,
        s.statusCode ?? 0,
        s.durationMs ?? 0,
        s.startTimeMs ?? Date.now(),
        JSON.stringify(s.attributes || {}),
        s.createdAt || new Date().toISOString()
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function listRecentTraces(limit = 30) {
  const db = getDb();
  return db
    .prepare(`
      SELECT
        trace_id AS traceId,
        MIN(start_time_ms) AS startTimeMs,
        MAX(created_at) AS createdAt,
        COUNT(*) AS spanCount,
        ROUND(MAX(duration_ms), 2) AS maxDurationMs,
        GROUP_CONCAT(DISTINCT service_name) AS services,
        MAX(CASE WHEN status_code = 2 THEN 1 ELSE 0 END) AS hasError
      FROM spans
      GROUP BY trace_id
      ORDER BY startTimeMs DESC
      LIMIT ?
    `)
    .all(limit);
}

export function getTraceSpans(traceId) {
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT
        trace_id AS traceId,
        span_id AS spanId,
        parent_span_id AS parentSpanId,
        service_name AS serviceName,
        span_name AS spanName,
        status_code AS statusCode,
        duration_ms AS durationMs,
        start_time_ms AS startTimeMs,
        attributes_json AS attributesJson,
        created_at AS createdAt
      FROM spans
      WHERE trace_id = ?
      ORDER BY start_time_ms ASC, id ASC
    `)
    .all(traceId);

  return rows.map((r) => ({
    ...r,
    attributes: JSON.parse(r.attributesJson || '{}'),
  }));
}

export function listSessions(limit = 30) {
  const db = getDb();
  return db
    .prepare(`
      SELECT
        session_id AS sessionId,
        COUNT(DISTINCT trace_id) AS turnCount,
        COUNT(*) AS spanCount,
        GROUP_CONCAT(DISTINCT service_name) AS services,
        MIN(created_at) AS firstSeen,
        MAX(created_at) AS lastSeen,
        MAX(start_time_ms) AS lastStartMs,
        MAX(CASE WHEN status_code = 2 THEN 1 ELSE 0 END) AS hasError
      FROM spans
      WHERE session_id IS NOT NULL AND session_id != ''
      GROUP BY session_id
      ORDER BY lastStartMs DESC
      LIMIT ?
    `)
    .all(limit);
}

export function getSessionTimeline(sessionId) {
  const db = getDb();
  const traceIds = db
    .prepare(`
      SELECT trace_id AS traceId, MIN(start_time_ms) AS startMs
      FROM spans
      WHERE session_id = ?
      GROUP BY trace_id
      ORDER BY startMs ASC
    `)
    .all(sessionId);

  return traceIds.map((t, idx) => {
    const spans = getTraceSpans(t.traceId);
    const services = [...new Set(spans.map((s) => s.serviceName))];
    const cmSpan = spans.find((s) => s.spanName === 'cm.conversation_turn');
    const llmSpan = spans.find(
      (s) => s.spanName.startsWith('llm.proxy.') && s.attributes?.['agent.id'] !== 'guardrails-llm-judge'
    );
    const grInputSpans = spans.filter((s) => s.spanName === 'guardrails.input');
    const agentSpan = spans.find((s) => s.spanName.startsWith('agent.handle.'));

    return {
      turnNumber: idx + 1,
      traceId: t.traceId,
      createdAt: spans[0]?.createdAt,
      durationMs: Math.max(...spans.map((s) => s.durationMs || 0), 0),
      services,
      channel: cmSpan?.attributes?.['cm.channel'] || null,
      routedAgent: cmSpan?.attributes?.['cm.routed_agent'] || agentSpan?.attributes?.['agent.id'] || null,
      guardrailDecisions: grInputSpans.map((g) => g.attributes?.['guardrail.decision']).filter(Boolean),
      ragHits: agentSpan?.attributes?.['agent.rag_hits'] ?? 0,
      toolCalls: agentSpan?.attributes?.['agent.tool_calls'] ?? 0,
      model: llmSpan?.attributes?.['llm.model_id'] || null,
      prompt: cmSpan?.attributes?.['cm.user_prompt'] || llmSpan?.attributes?.['gen_ai.prompt'] || null,
      completion: llmSpan?.attributes?.['gen_ai.completion'] || null,
      spans,
    };
  });
}

export function insertEvalRun(run) {
  const db = getDb();
  db.prepare(`
    INSERT OR REPLACE INTO eval_runs (
      run_id, mode, dataset, model, target_trace_id, passed, score, summary_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    run.runId,
    run.mode,
    run.dataset || null,
    run.model || null,
    run.targetTraceId || run.traceId || null,
    run.passed ? 1 : 0,
    Number(run.score ?? 0),
    JSON.stringify(run.summary),
    run.createdAt || new Date().toISOString()
  );
}

export function listEvalRuns(limit = 50) {
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT summary_json AS summaryJson
      FROM eval_runs
      ORDER BY created_at DESC
      LIMIT ?
    `)
    .all(limit);
  return rows.map((r) => JSON.parse(r.summaryJson));
}
