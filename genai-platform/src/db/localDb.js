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
  const agentCols = db.prepare(`PRAGMA table_info(agent_registry)`).all();
  if (!agentCols.some((c) => c.name === 'eval_dataset')) {
    db.exec(`ALTER TABLE agent_registry ADD COLUMN eval_dataset TEXT DEFAULT '';`);
  }
  const appCols = db.prepare(`PRAGMA table_info(app_registry)`).all();
  if (!appCols.some((c) => c.name === 'eval_dataset')) {
    db.exec(`ALTER TABLE app_registry ADD COLUMN eval_dataset TEXT DEFAULT '';`);
  }
  db.exec(`
    UPDATE agent_registry SET cm_routable = 0 WHERE agent_type = 'a2a_subagent';
    UPDATE app_registry SET eval_dataset = 'app-e2e-golden' WHERE app_id = 'demo-chatbot' AND (eval_dataset IS NULL OR eval_dataset = '');
    UPDATE agent_registry SET eval_dataset = 'agent-calculator-golden' WHERE agent_id = 'calculator-agent' AND (eval_dataset IS NULL OR eval_dataset = '');
    UPDATE agent_registry SET eval_dataset = 'agent-stock-advisor-golden' WHERE agent_id = 'stock-advisor-agent' AND (eval_dataset IS NULL OR eval_dataset = '');
    UPDATE agent_registry SET eval_dataset = 'agent-support-golden' WHERE agent_id = 'support-agent' AND (eval_dataset IS NULL OR eval_dataset = '');
    UPDATE agent_registry SET eval_dataset = 'agent-polish-golden' WHERE agent_id = 'polish-agent' AND (eval_dataset IS NULL OR eval_dataset = '');
  `);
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

    CREATE TABLE IF NOT EXISTS agent_registry (
      agent_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      endpoint_url TEXT NOT NULL,
      handle_path TEXT DEFAULT '/handle',
      health_url TEXT DEFAULT '',
      agent_type TEXT DEFAULT 'conversational',
      default_model TEXT DEFAULT '',
      fallback_model TEXT DEFAULT 'mock/demo',
      guardrail_template TEXT DEFAULT 'default',
      intent_keywords_json TEXT DEFAULT '[]',
      capabilities_json TEXT DEFAULT '[]',
      cm_routable INTEGER DEFAULT 1,
      enabled INTEGER DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tenant_quotas (
      workspace_id TEXT PRIMARY KEY,
      daily_request_limit INTEGER NOT NULL DEFAULT 10,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tenant_usage_daily (
      workspace_id TEXT NOT NULL,
      usage_date TEXT NOT NULL,
      request_count INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (workspace_id, usage_date)
    );

    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trace_id TEXT,
      session_id TEXT,
      workspace_id TEXT NOT NULL,
      business_unit TEXT DEFAULT 'default-bu',
      agent_id TEXT NOT NULL,
      model TEXT DEFAULT '',
      provider TEXT DEFAULT '',
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      total_tokens INTEGER DEFAULT 0,
      estimated_cost_usd REAL DEFAULT 0,
      latency_ms REAL DEFAULT 0,
      status_code INTEGER NOT NULL,
      guardrail_mode TEXT DEFAULT '',
      blocked_reason TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_usage_events_created_at ON usage_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_events_agent_id ON usage_events(agent_id);
    CREATE INDEX IF NOT EXISTS idx_usage_events_workspace_id ON usage_events(workspace_id);

    CREATE TABLE IF NOT EXISTS app_registry (
      app_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      entry_type TEXT DEFAULT 'cm',
      endpoint_url TEXT NOT NULL,
      invoke_path TEXT DEFAULT '/v1/conversations/turns',
      health_url TEXT DEFAULT '',
      channel TEXT DEFAULT 'web',
      default_model TEXT DEFAULT 'mock/demo',
      guardrail_template TEXT DEFAULT 'customer-support',
      custom_rules_json TEXT DEFAULT '[]',
      workspace_id TEXT DEFAULT 'ws-default',
      enabled INTEGER DEFAULT 1,
      updated_at TEXT NOT NULL
    );
  `);
  seedDefaultAgents(db);
  seedDefaultApps(db);
  db.prepare(`
    INSERT OR IGNORE INTO tenant_quotas (workspace_id, daily_request_limit, enabled, updated_at)
    VALUES ('__default__', 10, 1, ?)
  `).run(new Date().toISOString());
  db.prepare(`
    INSERT OR IGNORE INTO tenant_quotas (workspace_id, daily_request_limit, enabled, updated_at)
    VALUES ('ws-infra-demo', 100000, 0, ?)
  `).run(new Date().toISOString());
  dbInstance = db;
  return dbInstance;
}

const DEFAULT_REGISTERED_AGENTS = [
  {
    agentId: 'support-agent',
    name: 'Support Agent',
    description: 'Handles customer support, tickets, orders, refunds, and account issues',
    endpointUrl: 'http://localhost:4005',
    handlePath: '/v1/agents/support-agent/handle',
    healthUrl: 'http://localhost:4005/health',
    agentType: 'conversational',
    defaultModel: '',
    fallbackModel: 'mock/demo',
    guardrailTemplate: 'customer-support',
    intentKeywords: ['ticket', 'order', 'refund', 'support', 'account', 'password', 'billing', 'help'],
    capabilities: ['rag', 'mcp'],
    cmRoutable: true,
    enabled: true,
  },
  {
    agentId: 'coding-agent',
    name: 'Coding Agent',
    description: 'Handles programming, debugging, APIs, and technical questions',
    endpointUrl: 'http://localhost:4005',
    handlePath: '/v1/agents/coding-agent/handle',
    healthUrl: 'http://localhost:4005/health',
    agentType: 'conversational',
    defaultModel: '',
    fallbackModel: 'mock/demo',
    guardrailTemplate: 'default',
    intentKeywords: ['code', 'bug', 'api', 'javascript', 'node', 'python', 'sql', 'error', 'debug'],
    capabilities: ['rag'],
    cmRoutable: true,
    enabled: true,
  },
  {
    agentId: 'general-agent',
    name: 'General Agent',
    description: 'General-purpose conversational assistant (default fallback)',
    endpointUrl: 'http://localhost:4005',
    handlePath: '/v1/agents/general-agent/handle',
    healthUrl: 'http://localhost:4005/health',
    agentType: 'conversational',
    defaultModel: '',
    fallbackModel: 'mock/demo',
    guardrailTemplate: 'default',
    intentKeywords: [],
    capabilities: ['general'],
    cmRoutable: true,
    enabled: true,
  },
  {
    agentId: 'polish-agent',
    name: 'Polish Agent',
    description: 'Multi-turn article polishing & rewriting agent with style selection',
    endpointUrl: 'http://localhost:4010',
    handlePath: '/handle',
    healthUrl: 'http://localhost:4010/health',
    agentType: 'conversational',
    defaultModel: '',
    fallbackModel: 'mock/demo',
    guardrailTemplate: 'default',
    intentKeywords: ['polish', 'rewrite', 'article'],
    capabilities: ['multi-turn', 'writing'],
    cmRoutable: true,
    enabled: true,
  },
  {
    agentId: 'calculator-agent',
    name: 'Calculator Agent',
    description: 'Math & expression evaluation agent backed by calculator-mcp',
    endpointUrl: 'http://localhost:4011',
    handlePath: '/handle',
    healthUrl: 'http://localhost:4011/health',
    agentType: 'conversational',
    defaultModel: '',
    fallbackModel: 'mock/demo',
    guardrailTemplate: 'default',
    intentKeywords: ['calculate', 'calc', 'math'],
    capabilities: ['mcp:calculator-mcp'],
    cmRoutable: true,
    enabled: true,
  },
  {
    agentId: 'stock-advisor-agent',
    name: 'Stock Advisor Agent (A2A)',
    description: 'Primary stock analysis orchestrator delegating to technical, fundamental & scoring sub-agents',
    endpointUrl: 'http://localhost:4012',
    handlePath: '/handle',
    healthUrl: 'http://localhost:4012/health',
    agentType: 'a2a_orchestrator',
    defaultModel: '',
    fallbackModel: 'mock/demo',
    guardrailTemplate: 'default',
    intentKeywords: ['stock', 'ticker', 'aapl', 'nvda', 'cba', 'tsla', 'technical', 'fundamental', 'valuation'],
    capabilities: ['a2a', 'stock-analysis'],
    cmRoutable: true,
    enabled: true,
  },
  {
    agentId: 'stock-technical-agent',
    name: 'Stock Technical Sub-Agent',
    description: 'Analyzes 3-month price momentum, MAs, RSI, support/resistance',
    endpointUrl: 'http://localhost:4013',
    handlePath: '/handle',
    healthUrl: 'http://localhost:4013/health',
    agentType: 'a2a_subagent',
    defaultModel: '',
    fallbackModel: 'mock/demo',
    guardrailTemplate: 'default',
    intentKeywords: ['technical'],
    capabilities: ['a2a:technical-analysis'],
    cmRoutable: false,
    enabled: true,
  },
  {
    agentId: 'stock-fundamental-agent',
    name: 'Stock Fundamental Sub-Agent',
    description: 'Analyzes P/E, revenue growth, margins, ROE, and debt ratios',
    endpointUrl: 'http://localhost:4014',
    handlePath: '/handle',
    healthUrl: 'http://localhost:4014/health',
    agentType: 'a2a_subagent',
    defaultModel: '',
    fallbackModel: 'mock/demo',
    guardrailTemplate: 'default',
    intentKeywords: ['fundamental'],
    capabilities: ['a2a:fundamental-analysis'],
    cmRoutable: false,
    enabled: true,
  },
  {
    agentId: 'stock-scoring-agent',
    name: 'Stock Scoring Sub-Agent',
    description: 'Computes composite 0-100 rating from technical + fundamental reports',
    endpointUrl: 'http://localhost:4015',
    handlePath: '/handle',
    healthUrl: 'http://localhost:4015/health',
    agentType: 'a2a_subagent',
    defaultModel: '',
    fallbackModel: 'mock/demo',
    guardrailTemplate: 'default',
    intentKeywords: [],
    capabilities: ['a2a:scoring'],
    cmRoutable: false,
    enabled: true,
  },
  {
    agentId: 'calculator-mcp',
    name: 'Calculator MCP Server',
    description: 'External MCP tool server exposing arithmetic calculate tool',
    endpointUrl: 'http://localhost:4020',
    handlePath: '/mcp/tools/call',
    healthUrl: 'http://localhost:4020/health',
    agentType: 'mcp_server',
    defaultModel: '',
    fallbackModel: '',
    guardrailTemplate: 'default',
    intentKeywords: [],
    capabilities: ['mcp', 'tool:calculate'],
    cmRoutable: false,
    enabled: true,
  },
];

function seedDefaultAgents(db) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO agent_registry (
      agent_id, name, description, endpoint_url, handle_path, health_url,
      agent_type, default_model, fallback_model, guardrail_template,
      intent_keywords_json, capabilities_json, cm_routable, enabled, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const a of DEFAULT_REGISTERED_AGENTS) {
    stmt.run(
      a.agentId,
      a.name,
      a.description,
      a.endpointUrl,
      a.handlePath,
      a.healthUrl,
      a.agentType,
      a.defaultModel,
      a.fallbackModel,
      a.guardrailTemplate,
      JSON.stringify(a.intentKeywords),
      JSON.stringify(a.capabilities),
      a.cmRoutable ? 1 : 0,
      a.enabled ? 1 : 0,
      now
    );
  }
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
      inProgress: services.includes('genai-cm') && !cmSpan,
      channel: cmSpan?.attributes?.['cm.channel'] || null,
      routedAgent: cmSpan?.attributes?.['cm.routed_agent'] || agentSpan?.attributes?.['agent.id'] || null,
      guardrailDecisions: grInputSpans.map((g) => g.attributes?.['guardrail.decision']).filter(Boolean),
      guardrailReasons: grInputSpans.map((g) => g.attributes?.['guardrail.reasons']).filter(Boolean),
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

function mapAgentRow(row) {
  if (!row) return null;
  let intentKeywords = [];
  let capabilities = [];
  try { intentKeywords = JSON.parse(row.intent_keywords_json || '[]'); } catch {}
  try { capabilities = JSON.parse(row.capabilities_json || '[]'); } catch {}
  const endpointUrl = String(row.endpoint_url || '').replace(/\/+$/, '');
  const handlePath = row.handle_path || '/handle';
  return {
    agentId: row.agent_id,
    name: row.name,
    description: row.description || '',
    endpointUrl,
    handlePath,
    invokeUrl: `${endpointUrl}${handlePath.startsWith('/') ? handlePath : `/${handlePath}`}`,
    healthUrl: row.health_url || `${endpointUrl}/health`,
    agentType: row.agent_type || 'conversational',
    defaultModel: row.default_model || '',
    fallbackModel: row.fallback_model || 'mock/demo',
    guardrailTemplate: row.guardrail_template || 'default',
    evalDataset: row.eval_dataset || '',
    intentKeywords,
    capabilities,
    cmRoutable: Boolean(row.cm_routable),
    enabled: Boolean(row.enabled),
    updatedAt: row.updated_at,
  };
}

export function listRegisteredAgents({ enabledOnly = false, cmRoutableOnly = false } = {}) {
  const db = getDb();
  const where = [];
  if (enabledOnly) where.push('enabled = 1');
  if (cmRoutableOnly) where.push('cm_routable = 1');
  const sql = `
    SELECT * FROM agent_registry
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY agent_type ASC, agent_id ASC
  `;
  return db.prepare(sql).all().map(mapAgentRow);
}

export function getRegisteredAgent(agentId) {
  const db = getDb();
  const row = db.prepare(`SELECT * FROM agent_registry WHERE agent_id = ?`).get(agentId);
  return mapAgentRow(row);
}

export function upsertRegisteredAgent(agent) {
  const db = getDb();
  const now = new Date().toISOString();
  const existing = getRegisteredAgent(agent.agentId);
  const endpointUrl = String(agent.endpointUrl || existing?.endpointUrl || '').replace(/\/+$/, '');
  const handlePath = agent.handlePath !== undefined ? String(agent.handlePath) : (existing?.handlePath || '/handle');
  const healthUrl = agent.healthUrl !== undefined ? String(agent.healthUrl) : (existing?.healthUrl || `${endpointUrl}/health`);
  const intentKeywords = Array.isArray(agent.intentKeywords)
    ? agent.intentKeywords.map((k) => String(k).trim()).filter(Boolean)
    : (existing?.intentKeywords || []);
  const capabilities = Array.isArray(agent.capabilities)
    ? agent.capabilities.map((c) => String(c).trim()).filter(Boolean)
    : (existing?.capabilities || []);

  db.prepare(`
    INSERT INTO agent_registry (
      agent_id, name, description, endpoint_url, handle_path, health_url,
      agent_type, default_model, fallback_model, guardrail_template,
      eval_dataset, intent_keywords_json, capabilities_json, cm_routable, enabled, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      endpoint_url = excluded.endpoint_url,
      handle_path = excluded.handle_path,
      health_url = excluded.health_url,
      agent_type = excluded.agent_type,
      default_model = excluded.default_model,
      fallback_model = excluded.fallback_model,
      guardrail_template = excluded.guardrail_template,
      eval_dataset = excluded.eval_dataset,
      intent_keywords_json = excluded.intent_keywords_json,
      capabilities_json = excluded.capabilities_json,
      cm_routable = excluded.cm_routable,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(
    agent.agentId,
    agent.name || existing?.name || agent.agentId,
    agent.description !== undefined ? String(agent.description) : (existing?.description || ''),
    endpointUrl,
    handlePath,
    healthUrl,
    agent.agentType || existing?.agentType || 'conversational',
    agent.defaultModel !== undefined ? String(agent.defaultModel) : (existing?.defaultModel || ''),
    agent.fallbackModel !== undefined ? String(agent.fallbackModel) : (existing?.fallbackModel || 'mock/demo'),
    agent.guardrailTemplate || existing?.guardrailTemplate || 'default',
    agent.evalDataset !== undefined ? String(agent.evalDataset) : (existing?.evalDataset || ''),
    JSON.stringify(intentKeywords),
    JSON.stringify(capabilities),
    agent.cmRoutable !== undefined ? (agent.cmRoutable ? 1 : 0) : (existing?.cmRoutable ?? true ? 1 : 0),
    agent.enabled !== undefined ? (agent.enabled ? 1 : 0) : (existing?.enabled ?? true ? 1 : 0),
    now
  );
  return getRegisteredAgent(agent.agentId);
}

export function deleteRegisteredAgent(agentId) {
  const db = getDb();
  const res = db.prepare(`DELETE FROM agent_registry WHERE agent_id = ?`).run(agentId);
  return res.changes > 0;
}

const DEFAULT_REGISTERED_APPS = [
  {
    appId: 'demo-chatbot',
    name: 'Demo Chatbot Web App',
    description: 'Customer-facing Web & CLI chatbot routed through Conversation Manager (:4004)',
    entryType: 'cm',
    endpointUrl: 'http://localhost:4004',
    invokePath: '/v1/conversations/turns',
    healthUrl: 'http://localhost:3000/health',
    channel: 'web',
    defaultModel: 'mock/demo',
    guardrailTemplate: 'customer-support',
    customRules: [
      {
        id: 'chatbot_block_competitors',
        type: 'keywords',
        direction: 'input',
        action: 'block',
        reason: 'Chatbot policy: competitor comparisons are not allowed',
        keywords: ['acme corp', 'competitor-x'],
      },
      {
        id: 'chatbot_redact_internal_ticket',
        type: 'regex',
        direction: 'both',
        action: 'redact',
        replacement: '[REDACTED_TICKET]',
        patterns: ['\\bTICKET-\\d{4,8}\\b'],
        flags: 'gi',
      },
    ],
    workspaceId: 'ws-default',
    enabled: true,
  },
];

function seedDefaultApps(db) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO app_registry (
      app_id, name, description, entry_type, endpoint_url, invoke_path,
      health_url, channel, default_model, guardrail_template,
      custom_rules_json, workspace_id, enabled, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const now = new Date().toISOString();
  for (const a of DEFAULT_REGISTERED_APPS) {
    stmt.run(
      a.appId,
      a.name,
      a.description,
      a.entryType,
      a.endpointUrl,
      a.invokePath,
      a.healthUrl,
      a.channel,
      a.defaultModel,
      a.guardrailTemplate,
      JSON.stringify(a.customRules || []),
      a.workspaceId,
      a.enabled ? 1 : 0,
      now
    );
  }
}

function mapAppRow(row) {
  if (!row) return null;
  let customRules = [];
  try { customRules = JSON.parse(row.custom_rules_json || '[]'); } catch {}
  return {
    appId: row.app_id,
    name: row.name,
    description: row.description,
    entryType: row.entry_type,
    endpointUrl: row.endpoint_url,
    invokePath: row.invoke_path,
    healthUrl: row.health_url,
    channel: row.channel,
    defaultModel: row.default_model,
    guardrailTemplate: row.guardrail_template,
    evalDataset: row.eval_dataset || '',
    customRules,
    workspaceId: row.workspace_id,
    enabled: Boolean(row.enabled),
    updatedAt: row.updated_at,
  };
}

export function listRegisteredApps({ enabledOnly = false } = {}) {
  const db = getDb();
  const sql = enabledOnly
    ? `SELECT * FROM app_registry WHERE enabled = 1 ORDER BY app_id ASC`
    : `SELECT * FROM app_registry ORDER BY app_id ASC`;
  return db.prepare(sql).all().map(mapAppRow);
}

export function getRegisteredApp(appId) {
  const db = getDb();
  return mapAppRow(db.prepare(`SELECT * FROM app_registry WHERE app_id = ?`).get(appId));
}

export function upsertRegisteredApp(app) {
  const db = getDb();
  const existing = getRegisteredApp(app.appId);
  const now = new Date().toISOString();
  const endpointUrl = String(app.endpointUrl || existing?.endpointUrl || '').replace(/\/+$/, '');
  const invokePathRaw = app.invokePath !== undefined ? String(app.invokePath) : (existing?.invokePath || '/v1/conversations/turns');
  const invokePath = invokePathRaw.startsWith('/') ? invokePathRaw : `/${invokePathRaw}`;
  const customRules = Array.isArray(app.customRules) ? app.customRules : (existing?.customRules || []);

  db.prepare(`
    INSERT INTO app_registry (
      app_id, name, description, entry_type, endpoint_url, invoke_path,
      health_url, channel, default_model, guardrail_template,
      custom_rules_json, workspace_id, enabled, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(app_id) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      entry_type = excluded.entry_type,
      endpoint_url = excluded.endpoint_url,
      invoke_path = excluded.invoke_path,
      health_url = excluded.health_url,
      channel = excluded.channel,
      default_model = excluded.default_model,
      guardrail_template = excluded.guardrail_template,
      custom_rules_json = excluded.custom_rules_json,
      workspace_id = excluded.workspace_id,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(
    app.appId,
    app.name || existing?.name || app.appId,
    app.description !== undefined ? String(app.description) : (existing?.description || ''),
    app.entryType || existing?.entryType || 'cm',
    endpointUrl,
    invokePath,
    app.healthUrl !== undefined ? String(app.healthUrl) : (existing?.healthUrl || ''),
    app.channel || existing?.channel || 'web',
    app.defaultModel !== undefined ? String(app.defaultModel) : (existing?.defaultModel || 'mock/demo'),
    app.guardrailTemplate || existing?.guardrailTemplate || 'customer-support',
    JSON.stringify(customRules),
    app.workspaceId || existing?.workspaceId || 'ws-default',
    app.enabled !== undefined ? (app.enabled ? 1 : 0) : (existing?.enabled ?? true ? 1 : 0),
    now
  );
  return getRegisteredApp(app.appId);
}

export function deleteRegisteredApp(appId) {
  const db = getDb();
  const res = db.prepare(`DELETE FROM app_registry WHERE app_id = ?`).run(appId);
  return res.changes > 0;
}

function getTodayDateStr() {
  return new Date().toISOString().slice(0, 10);
}

export function getEffectiveTenantQuota(workspaceId) {
  const db = getDb();
  const specific = db.prepare(`SELECT * FROM tenant_quotas WHERE workspace_id = ?`).get(workspaceId);
  if (specific) {
    return {
      workspaceId: specific.workspace_id,
      dailyRequestLimit: Number(specific.daily_request_limit),
      enabled: Boolean(specific.enabled),
      inheritedDefault: false,
    };
  }
  const def = db.prepare(`SELECT * FROM tenant_quotas WHERE workspace_id = '__default__'`).get();
  return {
    workspaceId,
    dailyRequestLimit: def ? Number(def.daily_request_limit) : 10,
    enabled: def ? Boolean(def.enabled) : true,
    inheritedDefault: true,
  };
}

export function checkAndConsumeDailyQuota(workspaceId) {
  const db = getDb();
  const date = getTodayDateStr();
  const quota = getEffectiveTenantQuota(workspaceId);

  if (!quota.enabled) {
    const row = db
      .prepare(`SELECT request_count FROM tenant_usage_daily WHERE workspace_id = ? AND usage_date = ?`)
      .get(workspaceId, date);
    const used = row ? Number(row.request_count) : 0;
    return { allowed: true, limit: quota.dailyRequestLimit, used, remaining: Math.max(0, quota.dailyRequestLimit - used), date, enforced: false };
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .prepare(`SELECT request_count FROM tenant_usage_daily WHERE workspace_id = ? AND usage_date = ?`)
      .get(workspaceId, date);
    const currentUsed = row ? Number(row.request_count) : 0;
    if (currentUsed >= quota.dailyRequestLimit) {
      db.exec('COMMIT');
      return {
        allowed: false,
        limit: quota.dailyRequestLimit,
        used: currentUsed,
        remaining: 0,
        date,
        enforced: true,
      };
    }

    db.prepare(`
      INSERT INTO tenant_usage_daily (workspace_id, usage_date, request_count, total_tokens, estimated_cost_usd)
      VALUES (?, ?, 1, 0, 0)
      ON CONFLICT(workspace_id, usage_date) DO UPDATE SET request_count = request_count + 1
    `).run(workspaceId, date);
    db.exec('COMMIT');
    const newUsed = currentUsed + 1;
    return {
      allowed: true,
      limit: quota.dailyRequestLimit,
      used: newUsed,
      remaining: Math.max(0, quota.dailyRequestLimit - newUsed),
      date,
      enforced: true,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function recordTenantTokenUsage(workspaceId, { totalTokens = 0, estimatedCostUsd = 0 } = {}) {
  const db = getDb();
  const date = getTodayDateStr();
  db.prepare(`
    INSERT INTO tenant_usage_daily (workspace_id, usage_date, request_count, total_tokens, estimated_cost_usd)
    VALUES (?, ?, 0, ?, ?)
    ON CONFLICT(workspace_id, usage_date) DO UPDATE SET
      total_tokens = total_tokens + excluded.total_tokens,
      estimated_cost_usd = ROUND(estimated_cost_usd + excluded.estimated_cost_usd, 6)
  `).run(workspaceId, date, Number(totalTokens || 0), Number(estimatedCostUsd || 0));
}

export function listTenantFinOpsSummary() {
  const db = getDb();
  const date = getTodayDateStr();
  const quotas = db.prepare(`SELECT * FROM tenant_quotas ORDER BY workspace_id = '__default__' DESC, workspace_id ASC`).all();
  const usageRows = db.prepare(`SELECT * FROM tenant_usage_daily WHERE usage_date = ?`).all(date);
  const usageMap = new Map(usageRows.map((u) => [u.workspace_id, u]));
  const defQuota = quotas.find((q) => q.workspace_id === '__default__');
  const defaultLimit = defQuota ? Number(defQuota.daily_request_limit) : 10;

  const allWorkspaceIds = new Set([
    ...quotas.map((q) => q.workspace_id),
    ...usageRows.map((u) => u.workspace_id),
  ]);

  const items = [];
  for (const wsId of allWorkspaceIds) {
    const q = quotas.find((x) => x.workspace_id === wsId);
    const u = usageMap.get(wsId);
    const limit = q ? Number(q.daily_request_limit) : defaultLimit;
    const used = u ? Number(u.request_count) : 0;
    items.push({
      workspaceId: wsId,
      isDefault: wsId === '__default__',
      dailyRequestLimit: limit,
      enabled: q ? Boolean(q.enabled) : true,
      inheritedDefault: !q,
      usedToday: used,
      remainingToday: wsId === '__default__' ? null : Math.max(0, limit - used),
      totalTokensToday: u ? Number(u.total_tokens) : 0,
      estimatedCostUsdToday: u ? Number(u.estimated_cost_usd) : 0,
      date,
    });
  }
  return { date, defaultDailyLimit: defaultLimit, workspaces: items };
}

export function upsertTenantQuota({ workspaceId, dailyRequestLimit, enabled = true }) {
  const db = getDb();
  const now = new Date().toISOString();
  const limit = Math.max(0, Math.floor(Number(dailyRequestLimit)));
  db.prepare(`
    INSERT INTO tenant_quotas (workspace_id, daily_request_limit, enabled, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(workspace_id) DO UPDATE SET
      daily_request_limit = excluded.daily_request_limit,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(workspaceId, limit, enabled ? 1 : 0, now);
  return getEffectiveTenantQuota(workspaceId);
}

export function resetTenantDailyUsage(workspaceId) {
  const db = getDb();
  const date = getTodayDateStr();
  db.prepare(`
    INSERT INTO tenant_usage_daily (workspace_id, usage_date, request_count, total_tokens, estimated_cost_usd)
    VALUES (?, ?, 0, 0, 0)
    ON CONFLICT(workspace_id, usage_date) DO UPDATE SET
      request_count = 0,
      total_tokens = 0,
      estimated_cost_usd = 0
  `).run(workspaceId, date);
  return { workspaceId, date, reset: true };
}

export function recordUsageEvent(ev) {
  const db = getDb();
  db.prepare(`
    INSERT INTO usage_events (
      trace_id, session_id, workspace_id, business_unit, agent_id, model, provider,
      prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd,
      latency_ms, status_code, guardrail_mode, blocked_reason, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    ev.traceId || null,
    ev.sessionId || null,
    ev.workspaceId || 'ws-default',
    ev.businessUnit || 'default-bu',
    ev.agentId || 'default-agent',
    ev.model || '',
    ev.provider || '',
    Number(ev.promptTokens || 0),
    Number(ev.completionTokens || 0),
    Number(ev.totalTokens || 0),
    Number(ev.estimatedCostUsd || 0),
    Number(ev.latencyMs || 0),
    Number(ev.statusCode || 200),
    ev.guardrailMode || '',
    ev.blockedReason || '',
    ev.createdAt || new Date().toISOString()
  );
}

export function getFinOpsAnalytics() {
  const db = getDb();
  const totals = db.prepare(`
    SELECT
      COUNT(*) AS totalCalls,
      SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS blockedOrErrorCalls,
      COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COALESCE(ROUND(SUM(estimated_cost_usd), 6), 0) AS totalCostUsd,
      COALESCE(ROUND(AVG(CASE WHEN status_code < 400 THEN latency_ms END), 1), 0) AS avgLatencyMs
    FROM usage_events
  `).get();

  const byAgent = db.prepare(`
    SELECT
      agent_id AS agentId,
      COUNT(*) AS calls,
      SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS blockedCalls,
      COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COALESCE(ROUND(SUM(estimated_cost_usd), 6), 0) AS costUsd,
      COALESCE(ROUND(AVG(CASE WHEN status_code < 400 THEN latency_ms END), 1), 0) AS avgLatencyMs,
      MAX(created_at) AS lastCalledAt
    FROM usage_events
    GROUP BY agent_id
    ORDER BY calls DESC, lastCalledAt DESC
  `).all();

  const byModel = db.prepare(`
    SELECT
      CASE WHEN model = '' THEN '(blocked before model)' ELSE model END AS model,
      COUNT(*) AS calls,
      COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COALESCE(ROUND(SUM(estimated_cost_usd), 6), 0) AS costUsd
    FROM usage_events
    GROUP BY model
    ORDER BY calls DESC
  `).all();

  const hourlyTrend = db.prepare(`
    SELECT
      substr(created_at, 1, 13) || ':00' AS bucket,
      COUNT(*) AS calls,
      SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS blockedCalls,
      COALESCE(SUM(total_tokens), 0) AS totalTokens
    FROM usage_events
    GROUP BY bucket
    ORDER BY bucket DESC
    LIMIT 16
  `).all().reverse();

  return {
    totals,
    byAgent,
    byModel,
    hourlyTrend,
  };
}

export function getEvalAnalytics() {
  const db = getDb();
  const rows = db.prepare(`
    SELECT run_id, mode, dataset, model, target_trace_id, passed, score, summary_json, created_at
    FROM eval_runs
    ORDER BY created_at DESC
    LIMIT 500
  `).all();

  let onlineCount = 0;
  let offlineCount = 0;
  let passedCount = 0;
  let scoreSum = 0;
  let latencySum = 0;
  let latencyCount = 0;

  const metricStats = {
    non_empty: { pass: 0, total: 0 },
    no_pii_leakage: { pass: 0, total: 0 },
    latency_within_sla: { pass: 0, total: 0 },
  };
  const dimStats = {
    routing: { pass: 0, total: 0 },
    trajectory: { pass: 0, total: 0 },
    safety: { pass: 0, total: 0 },
    quality: { pass: 0, total: 0 },
    reliability: { pass: 0, total: 0 },
  };
  const byModelMap = new Map();
  const byAgentMap = new Map();

  for (const r of rows) {
    let summary = {};
    try { summary = JSON.parse(r.summary_json || '{}'); } catch {}
    if (r.mode === 'online') onlineCount += 1;
    else offlineCount += 1;
    if (r.passed) passedCount += 1;
    scoreSum += Number(r.score || 0);

    if (typeof summary.latencyMs === 'number') {
      latencySum += summary.latencyMs;
      latencyCount += 1;
    }

    if (summary.metrics && typeof summary.metrics === 'object') {
      for (const key of Object.keys(metricStats)) {
        if (summary.metrics[key] !== undefined) {
          metricStats[key].total += 1;
          if (summary.metrics[key]) metricStats[key].pass += 1;
        }
      }
    }

    if (summary.dimensions && typeof summary.dimensions === 'object') {
      for (const [dim, dVal] of Object.entries(summary.dimensions)) {
        if (dimStats[dim] && dVal && dVal.total > 0) {
          dimStats[dim].pass += Number(dVal.passed || 0);
          dimStats[dim].total += Number(dVal.total || 0);
        }
      }
    }

    const modelKey = r.model || 'unknown';
    const mEntry = byModelMap.get(modelKey) || { model: modelKey, runs: 0, passed: 0, scoreSum: 0 };
    mEntry.runs += 1;
    if (r.passed) mEntry.passed += 1;
    mEntry.scoreSum += Number(r.score || 0);
    byModelMap.set(modelKey, mEntry);

    const agentKey = summary.targetId
      ? `${summary.targetType || 'target'}:${summary.targetId}`
      : (summary.agentId || (r.mode === 'offline' ? `dataset:${r.dataset || 'default'}` : 'unknown'));
    const aEntry = byAgentMap.get(agentKey) || { agentId: agentKey, runs: 0, passed: 0, scoreSum: 0 };
    aEntry.runs += 1;
    if (r.passed) aEntry.passed += 1;
    aEntry.scoreSum += Number(r.score || 0);
    byAgentMap.set(agentKey, aEntry);
  }

  const totalRuns = rows.length;
  return {
    totals: {
      totalRuns,
      passedCount,
      failedCount: totalRuns - passedCount,
      passRatePct: totalRuns ? Number(((passedCount / totalRuns) * 100).toFixed(1)) : 0,
      avgScore: totalRuns ? Number((scoreSum / totalRuns).toFixed(2)) : 0,
      onlineCount,
      offlineCount,
      avgOnlineLatencyMs: latencyCount ? Math.round(latencySum / latencyCount) : 0,
    },
    onlineMetrics: Object.entries(metricStats).map(([metric, s]) => ({
      metric,
      passed: s.pass,
      total: s.total,
      passRatePct: s.total ? Number(((s.pass / s.total) * 100).toFixed(1)) : 0,
    })),
    offlineDimensions: Object.entries(dimStats)
      .filter(([, s]) => s.total > 0)
      .map(([dimension, s]) => ({
        dimension,
        passed: s.pass,
        total: s.total,
        passRatePct: Number(((s.pass / s.total) * 100).toFixed(1)),
      })),
    byModel: Array.from(byModelMap.values())
      .map((m) => ({
        model: m.model,
        runs: m.runs,
        passed: m.passed,
        passRatePct: Number(((m.passed / m.runs) * 100).toFixed(1)),
        avgScore: Number((m.scoreSum / m.runs).toFixed(2)),
      }))
      .sort((a, b) => b.runs - a.runs),
    byAgent: Array.from(byAgentMap.values())
      .map((a) => ({
        agentId: a.agentId,
        runs: a.runs,
        passed: a.passed,
        passRatePct: Number(((a.passed / a.runs) * 100).toFixed(1)),
        avgScore: Number((a.scoreSum / a.runs).toFixed(2)),
      }))
      .sort((a, b) => b.runs - a.runs),
  };
}

export function getGuardrailsAnalytics() {
  const db = getDb();
  const grSpans = db.prepare(`
    SELECT trace_id, span_name, session_id, duration_ms, attributes_json, created_at
    FROM spans
    WHERE span_name IN ('guardrails.input', 'guardrails.output', 'guardrails.llm_judge')
    ORDER BY start_time_ms DESC
    LIMIT 500
  `).all();

  let totalChecks = 0;
  let allowCount = 0;
  let redactCount = 0;
  let blockCount = 0;
  let l2JudgeCalls = 0;
  let l2Violations = 0;

  const byTemplateMap = new Map();
  const reasonMap = new Map();
  const recentEvents = [];

  for (const s of grSpans) {
    let attrs = {};
    try { attrs = JSON.parse(s.attributes_json || '{}'); } catch {}

    if (s.span_name === 'guardrails.llm_judge') {
      l2JudgeCalls += 1;
      if (attrs['guardrail.judge_violation']) l2Violations += 1;
      continue;
    }

    totalChecks += 1;
    const decision = attrs['guardrail.decision'] || 'allow';
    if (decision === 'block') blockCount += 1;
    else if (decision === 'redact') redactCount += 1;
    else allowCount += 1;

    const template = attrs['guardrail.template'] || 'default';
    const tEntry = byTemplateMap.get(template) || { template, total: 0, allow: 0, redact: 0, block: 0 };
    tEntry.total += 1;
    if (decision === 'block') tEntry.block += 1;
    else if (decision === 'redact') tEntry.redact += 1;
    else tEntry.allow += 1;
    byTemplateMap.set(template, tEntry);

    const reasonsStr = attrs['guardrail.reasons'] || '';
    if (reasonsStr) {
      for (const part of String(reasonsStr).split(';').map((x) => x.trim()).filter(Boolean)) {
        reasonMap.set(part, (reasonMap.get(part) || 0) + 1);
      }
    }

    if (recentEvents.length < 25) {
      recentEvents.push({
        traceId: s.trace_id,
        sessionId: s.session_id,
        direction: s.span_name === 'guardrails.output' ? 'output' : 'input',
        template,
        decision,
        findingsCount: Number(attrs['guardrail.findings_count'] || 0),
        reasons: reasonsStr,
        durationMs: s.duration_ms,
        createdAt: s.created_at,
      });
    }
  }

  const modeRows = db.prepare(`
    SELECT
      CASE WHEN guardrail_mode = '' THEN 'unknown' ELSE guardrail_mode END AS mode,
      COUNT(*) AS count
    FROM usage_events
    GROUP BY mode
    ORDER BY count DESC
  `).all();

  return {
    totals: {
      totalChecks,
      allowCount,
      redactCount,
      blockCount,
      blockRatePct: totalChecks ? Number(((blockCount / totalChecks) * 100).toFixed(1)) : 0,
      redactRatePct: totalChecks ? Number(((redactCount / totalChecks) * 100).toFixed(1)) : 0,
      l2JudgeCalls,
      l2Violations,
    },
    byTemplate: Array.from(byTemplateMap.values()).sort((a, b) => b.total - a.total),
    byMode: modeRows,
    topReasons: Array.from(reasonMap.entries())
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
    recentEvents,
  };
}

export function deleteInfraDemoData() {
  const db = getDb();
  const traceRows = db.prepare(`
    SELECT DISTINCT trace_id FROM usage_events WHERE workspace_id = 'ws-infra-demo' AND trace_id IS NOT NULL
  `).all();
  const traceIds = traceRows.map((r) => r.trace_id).filter(Boolean);

  let deletedSpans = 0;
  let deletedEvalRuns = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    const spanRes1 = db.prepare(`DELETE FROM spans WHERE session_id LIKE 'infra-demo%'`).run();
    deletedSpans += spanRes1.changes || 0;

    if (traceIds.length > 0) {
      const placeholders = traceIds.map(() => '?').join(',');
      const spanRes2 = db.prepare(`DELETE FROM spans WHERE trace_id IN (${placeholders})`).run(...traceIds);
      deletedSpans += spanRes2.changes || 0;
      const evalRes1 = db.prepare(`DELETE FROM eval_runs WHERE target_trace_id IN (${placeholders})`).run(...traceIds);
      deletedEvalRuns += evalRes1.changes || 0;
    }

    const evalRes2 = db.prepare(`DELETE FROM eval_runs WHERE summary_json LIKE '%ws-infra-demo%' OR summary_json LIKE '%infra-demo%'`).run();
    deletedEvalRuns += evalRes2.changes || 0;

    const usageRes = db.prepare(`DELETE FROM usage_events WHERE workspace_id = 'ws-infra-demo'`).run();
    const dailyRes = db.prepare(`DELETE FROM tenant_usage_daily WHERE workspace_id = 'ws-infra-demo'`).run();
    db.exec('COMMIT');

    return {
      deletedSpans,
      deletedEvalRuns,
      deletedUsageEvents: usageRes.changes || 0,
      deletedDailyUsage: dailyRes.changes || 0,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
