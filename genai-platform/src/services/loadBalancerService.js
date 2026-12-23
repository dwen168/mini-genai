import http from 'node:http';
import { URL } from 'node:url';

const LB_NAME = process.env.LB_NAME || 'genai-lb';
const LB_PORT = Number(process.env.LB_PORT || 4000);
const LB_HEALTH_PATH = process.env.LB_HEALTH_PATH || '/health';
const LB_HEALTH_INTERVAL_MS = Number(process.env.LB_HEALTH_INTERVAL_MS || 2000);
let strategy = process.env.LB_STRATEGY === 'least-connections' ? 'least-connections' : 'round-robin';

const startedAt = Date.now();
let rrIndex = 0;
let totalRequests = 0;
let retries = 0;
let noUpstream = 0;
let autoscalerState = null;

const globalReqTimestamps = [];
const events = [];
const backends = new Map();

function pushEvent(backendId, from, to, reason) {
  if (from === to) return;
  events.unshift({
    time: new Date().toISOString(),
    backendId,
    from,
    to,
    reason,
  });
  if (events.length > 40) events.length = 40;
}

function pruneWindow(arr, now, windowMs = 5000) {
  const cutoff = now - windowMs;
  while (arr.length > 0 && arr[0] < cutoff) {
    arr.shift();
  }
}

function addOrUpdateBackend(id, urlStr) {
  const cleanUrl = String(urlStr).replace(/\/+$/, '');
  const parsed = new URL(cleanUrl);
  const existing = backends.get(id);
  if (existing) {
    existing.url = cleanUrl;
    existing.hostname = parsed.hostname;
    existing.port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    return existing;
  }
  const entry = {
    id,
    url: cleanUrl,
    hostname: parsed.hostname,
    port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
    state: 'UNKNOWN', // UNKNOWN | UP | DOWN | DRAINING
    consecutiveFails: 0,
    consecutivePasses: 0,
    requests: 0,
    errors: 0,
    inFlight: 0,
    latencyEwmaMs: 0,
    reqTimestamps: [],
    pid: null,
    rssMb: null,
    uptimeSec: null,
  };
  backends.set(id, entry);
  return entry;
}

// Parse initial LB_BACKENDS="gw-1=http://localhost:4100,gw-2=http://localhost:4101"
if (process.env.LB_BACKENDS) {
  for (const part of process.env.LB_BACKENDS.split(',').map((s) => s.trim()).filter(Boolean)) {
    const eqIdx = part.indexOf('=');
    if (eqIdx > 0) {
      addOrUpdateBackend(part.slice(0, eqIdx).trim(), part.slice(eqIdx + 1).trim());
    }
  }
}

async function checkBackendHealth(b) {
  if (b.state === 'DRAINING') return;
  try {
    const res = await fetch(`${b.url}${LB_HEALTH_PATH}`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json().catch(() => ({}));
    if (data.pid) b.pid = data.pid;
    if (data.rssMb !== undefined) b.rssMb = data.rssMb;
    if (data.uptimeSec !== undefined) b.uptimeSec = data.uptimeSec;

    b.consecutiveFails = 0;
    b.consecutivePasses += 1;
    if (b.state !== 'UP' && (b.state === 'UNKNOWN' || b.consecutivePasses >= 2)) {
      const prev = b.state;
      b.state = 'UP';
      pushEvent(b.id, prev, 'UP', 'health check passed');
    }
  } catch (err) {
    b.consecutivePasses = 0;
    b.consecutiveFails += 1;
    if (b.state !== 'DOWN' && b.consecutiveFails >= 2) {
      const prev = b.state;
      b.state = 'DOWN';
      pushEvent(b.id, prev, 'DOWN', err.message || 'health check failed');
    }
  }
}

async function runHealthChecks() {
  await Promise.all(Array.from(backends.values()).map((b) => checkBackendHealth(b)));
}

const healthTimer = setInterval(runHealthChecks, LB_HEALTH_INTERVAL_MS);
healthTimer.unref();
runHealthChecks();

function pickBackend(excludeIds = new Set()) {
  const upList = Array.from(backends.values()).filter((b) => b.state === 'UP' && !excludeIds.has(b.id));
  if (upList.length === 0) return null;
  if (strategy === 'least-connections') {
    return upList.reduce((best, cur) => (cur.inFlight < best.inFlight ? cur : best), upList[0]);
  }
  const chosen = upList[rrIndex % upList.length];
  rrIndex = (rrIndex + 1) % 1000000;
  return chosen;
}

function getStatusPayload() {
  const now = Date.now();
  pruneWindow(globalReqTimestamps, now);
  const list = Array.from(backends.values());
  const sumReq = list.reduce((acc, b) => acc + b.requests, 0);
  const backendViews = list.map((b) => {
    pruneWindow(b.reqTimestamps, now);
    return {
      id: b.id,
      url: b.url,
      port: b.port,
      state: b.state,
      requests: b.requests,
      sharePct: sumReq > 0 ? Number(((b.requests / sumReq) * 100).toFixed(1)) : 0,
      errors: b.errors,
      rps5s: Number((b.reqTimestamps.length / 5).toFixed(1)),
      inFlight: b.inFlight,
      latencyEwmaMs: Number(b.latencyEwmaMs.toFixed(1)),
      pid: b.pid,
      rssMb: b.rssMb,
      uptimeSec: b.uptimeSec,
    };
  });
  return {
    name: LB_NAME,
    port: LB_PORT,
    pid: process.pid,
    strategy,
    uptimeSec: Math.round((now - startedAt) / 1000),
    totalRequests,
    totalRps5s: Number((globalReqTimestamps.length / 5).toFixed(1)),
    retries,
    noUpstream,
    upBackends: backendViews.filter((b) => b.state === 'UP').length,
    totalBackends: backendViews.length,
    backends: backendViews,
    events: events.slice(0, 20),
    autoscaler: autoscalerState,
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function forwardToBackend(req, res, bodyBuf, attemptExclude = new Set()) {
  const backend = pickBackend(attemptExclude);
  if (!backend) {
    noUpstream += 1;
    return sendJson(res, 503, {
      error: {
        type: 'no_upstream_available',
        message: `${LB_NAME}: no healthy upstream backend available`,
      },
    });
  }

  const startMs = performance.now();
  const now = Date.now();
  backend.inFlight += 1;
  backend.requests += 1;
  backend.reqTimestamps.push(now);

  const headers = { ...req.headers, host: `${backend.hostname}:${backend.port}` };
  delete headers['content-length'];
  if (bodyBuf.length > 0) headers['content-length'] = String(bodyBuf.length);

  const proxyReq = http.request(
    {
      hostname: backend.hostname,
      port: backend.port,
      path: req.url,
      method: req.method,
      headers,
    },
    (proxyRes) => {
      const elapsed = performance.now() - startMs;
      backend.latencyEwmaMs = backend.latencyEwmaMs === 0 ? elapsed : backend.latencyEwmaMs * 0.7 + elapsed * 0.3;
      backend.inFlight = Math.max(0, backend.inFlight - 1);
      if (proxyRes.statusCode >= 500) backend.errors += 1;

      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('error', (err) => {
    backend.inFlight = Math.max(0, backend.inFlight - 1);
    backend.errors += 1;
    if (backend.state === 'UP') {
      const prev = backend.state;
      backend.state = 'DOWN';
      pushEvent(backend.id, prev, 'DOWN', err.code || err.message);
    }
    attemptExclude.add(backend.id);
    if (attemptExclude.size < backends.size) {
      retries += 1;
      return forwardToBackend(req, res, bodyBuf, attemptExclude);
    }
    noUpstream += 1;
    if (!res.headersSent) {
      sendJson(res, 502, {
        error: {
          type: 'upstream_connection_error',
          message: err.message,
        },
      });
    }
  });

  if (bodyBuf.length > 0) proxyReq.write(bodyBuf);
  proxyReq.end();
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  // Control plane endpoints
  if (req.method === 'GET' && urlPath === '/lb/health') {
    const status = getStatusPayload();
    return sendJson(res, 200, {
      status: 'ok',
      service: LB_NAME,
      port: LB_PORT,
      upBackends: status.upBackends,
      totalBackends: status.totalBackends,
    });
  }

  if (req.method === 'GET' && urlPath === '/lb/status') {
    return sendJson(res, 200, getStatusPayload());
  }

  if (req.method === 'POST' && urlPath === '/lb/backends') {
    try {
      const body = await readJsonBody(req);
      if (!body.id || !body.url) return sendJson(res, 400, { error: 'id and url are required' });
      const b = addOrUpdateBackend(String(body.id), String(body.url));
      await checkBackendHealth(b);
      return sendJson(res, 200, { registered: true, backend: b.id, state: b.state });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === 'DELETE' && urlPath.startsWith('/lb/backends/')) {
    const id = decodeURIComponent(urlPath.slice('/lb/backends/'.length));
    const existed = backends.delete(id);
    if (existed) pushEvent(id, 'UP', 'REMOVED', 'deregistered by autoscaler');
    return sendJson(res, existed ? 200 : 404, { deleted: existed, id });
  }

  if (req.method === 'POST' && urlPath.startsWith('/lb/backends/') && urlPath.endsWith('/drain')) {
    const id = decodeURIComponent(urlPath.slice('/lb/backends/'.length, -'/drain'.length));
    const b = backends.get(id);
    if (!b) return sendJson(res, 404, { error: 'backend not found' });
    const prev = b.state;
    b.state = 'DRAINING';
    pushEvent(b.id, prev, 'DRAINING', 'drained via control plane');
    return sendJson(res, 200, { id: b.id, state: b.state });
  }

  if (req.method === 'POST' && urlPath.startsWith('/lb/backends/') && urlPath.endsWith('/undrain')) {
    const id = decodeURIComponent(urlPath.slice('/lb/backends/'.length, -'/undrain'.length));
    const b = backends.get(id);
    if (!b) return sendJson(res, 404, { error: 'backend not found' });
    b.state = 'UNKNOWN';
    b.consecutiveFails = 0;
    await checkBackendHealth(b);
    return sendJson(res, 200, { id: b.id, state: b.state });
  }

  if (req.method === 'PUT' && urlPath === '/lb/autoscaler') {
    try {
      autoscalerState = await readJsonBody(req);
      return sendJson(res, 200, { updated: true });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === 'PUT' && urlPath === '/lb/strategy') {
    try {
      const body = await readJsonBody(req);
      if (body.strategy !== 'round-robin' && body.strategy !== 'least-connections') {
        return sendJson(res, 400, { error: 'strategy must be round-robin or least-connections' });
      }
      strategy = body.strategy;
      return sendJson(res, 200, { strategy });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  // Data plane proxy
  totalRequests += 1;
  globalReqTimestamps.push(Date.now());
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    forwardToBackend(req, res, Buffer.concat(chunks));
  });
});

server.listen(LB_PORT, () => {
  console.log(`⚖️  ${LB_NAME} listening on http://localhost:${LB_PORT} (${strategy}, ${backends.size} backends)`);
});
