import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');

const LB_PORT = Number(process.env.GATEWAY_PORT || 4000);
const GUARDRAILS_LB_PORT = Number(process.env.GUARDRAILS_PORT || 4001);
const INITIAL_GW_COUNT = Math.max(1, Math.min(3, Number(process.env.GATEWAY_INSTANCES || 2)));
const GUARDRAILS_COUNT = Math.max(1, Math.min(4, Number(process.env.GUARDRAILS_INSTANCES || 2)));

const TARGET_RPS_PER_INST = Number(process.env.AUTOSCALER_TARGET_RPS || 50);
const MIN_GW = 1;
const MAX_GW = 3;
const SCALE_OUT_STABILIZATION_MS = Number(process.env.SCALE_OUT_STABILIZATION_MS || 10_000);
const SCALE_IN_STABILIZATION_MS = Number(process.env.SCALE_IN_STABILIZATION_MS || 60_000);

let shuttingDown = false;
const managedChildren = new Set();
const gatewayPool = new Map(); // id -> { id, port, child, intentionalStop }
const guardrailsPool = new Map();

function spawnManaged(label, cmd, args, { cwd = path.resolve(__dirname, '..'), env = {}, onUnexpectedExit } = {}) {
  const child = spawn(cmd, args, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  managedChildren.add(child);
  child.on('exit', (code) => {
    managedChildren.delete(child);
    if (!shuttingDown && onUnexpectedExit) {
      onUnexpectedExit(code);
    } else if (!shuttingDown && code !== 0 && code !== null) {
      console.error(`[startAll] ${label} exited with code ${code}`);
    }
  });
  return child;
}

async function waitForHttpOk(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// 1. Single-instance platform services
const singletons = [
  { name: 'genai-otel-collector', entry: './src/services/otelCollectorService.js', instrument: false },
  { name: 'genai-llm-proxy', entry: './src/services/llmProxyService.js', instrument: true },
  { name: 'genai-eval', entry: './src/services/evalService.js', instrument: true },
  { name: 'genai-registry', entry: './src/services/registryService.js', instrument: true },
  { name: 'genai-app-registry', entry: './src/services/appRegistryService.js', instrument: true },
  { name: 'genai-cm', entry: './src/services/cmService.js', instrument: true },
];

for (const svc of singletons) {
  const args = svc.instrument ? ['--import', './src/telemetry/instrumentation.js', svc.entry] : [svc.entry];
  spawnManaged(svc.name, process.execPath, args, {
    env: { OTEL_SERVICE_NAME: svc.name },
  });
}

// 2. Fixed Guardrails pool (gr-1 :4200, gr-2 :4201) + genai-lb-guardrails (:4001)
function startGuardrailsInstance(idx) {
  const id = `gr-${idx}`;
  const port = 4200 + (idx - 1);
  const record = { id, port, child: null, intentionalStop: false };
  guardrailsPool.set(id, record);

  const launch = () => {
    if (shuttingDown || record.intentionalStop) return;
    record.child = spawnManaged(
      id,
      process.execPath,
      ['--import', './src/telemetry/instrumentation.js', './src/services/guardrailsService.js'],
      {
        env: {
          OTEL_SERVICE_NAME: 'genai-guardrails',
          GUARDRAILS_INSTANCE_ID: id,
          GUARDRAILS_PORT: String(port),
        },
        onUnexpectedExit: (code) => {
          if (!record.intentionalStop && !shuttingDown) {
            console.error(`[startAll] ${id} crashed (${code}); restarting in 3s...`);
            setTimeout(launch, 3000);
          }
        },
      }
    );
  };
  launch();
}

const grBackends = [];
for (let i = 1; i <= GUARDRAILS_COUNT; i += 1) {
  startGuardrailsInstance(i);
  grBackends.push(`gr-${i}=http://localhost:${4200 + (i - 1)}`);
}

spawnManaged('genai-lb-guardrails', process.execPath, ['./src/services/loadBalancerService.js'], {
  env: {
    LB_NAME: 'genai-lb-guardrails',
    LB_PORT: String(GUARDRAILS_LB_PORT),
    LB_BACKENDS: grBackends.join(','),
  },
});

// 3. Autoscaled Gateway pool (gw-1 :4100, gw-2 :4101, gw-3 :4102) + genai-lb (:4000)
function startGatewayInstance(idx) {
  const id = `gw-${idx}`;
  const port = 4100 + (idx - 1);
  const record = { id, port, child: null, intentionalStop: false };
  gatewayPool.set(id, record);

  const launch = () => {
    if (shuttingDown || record.intentionalStop) return;
    record.child = spawnManaged(
      id,
      process.execPath,
      ['--import', './src/telemetry/instrumentation.js', './src/services/gatewayService.js'],
      {
        env: {
          OTEL_SERVICE_NAME: 'genai-gateway',
          GATEWAY_INSTANCE_ID: id,
          GATEWAY_PORT: String(port),
          GATEWAY_LB_URL: `http://localhost:${LB_PORT}`,
        },
        onUnexpectedExit: (code) => {
          if (!record.intentionalStop && !shuttingDown) {
            console.error(`[startAll] ${id} crashed (${code}); restarting in 3s...`);
            setTimeout(launch, 3000);
          }
        },
      }
    );
  };
  launch();
  return record;
}

const initialGwBackends = [];
for (let i = 1; i <= INITIAL_GW_COUNT; i += 1) {
  startGatewayInstance(i);
  initialGwBackends.push(`gw-${i}=http://localhost:${4100 + (i - 1)}`);
}

spawnManaged('genai-lb', process.execPath, ['./src/services/loadBalancerService.js'], {
  env: {
    LB_NAME: 'genai-lb',
    LB_PORT: String(LB_PORT),
    LB_BACKENDS: initialGwBackends.join(','),
  },
});

// 4. HPA-style Autoscaler (runs every 5s)
let scaleOutSince = null;
let scaleInSince = null;
let lastAction = '—';
let scalingBusy = false;

async function publishAutoscaler(payload) {
  try {
    await fetch(`http://localhost:${LB_PORT}/lb/autoscaler`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1000),
    });
  } catch {}
}

async function runAutoscalerTick() {
  if (shuttingDown || scalingBusy) return;
  let lbStatus;
  try {
    const r = await fetch(`http://localhost:${LB_PORT}/lb/status`, { signal: AbortSignal.timeout(1200) });
    if (!r.ok) return;
    lbStatus = await r.json();
  } catch {
    return;
  }

  const totalRps = Number(lbStatus.totalRps5s || 0);
  const current = gatewayPool.size;
  const desired = Math.max(MIN_GW, Math.min(MAX_GW, totalRps > 0 ? Math.ceil(totalRps / TARGET_RPS_PER_INST) : MIN_GW));
  const now = Date.now();
  let decision = 'Steady';

  if (desired > current) {
    scaleInSince = null;
    if (!scaleOutSince) scaleOutSince = now;
    const elapsed = now - scaleOutSince;
    const remainingSec = Math.max(0, Math.ceil((SCALE_OUT_STABILIZATION_MS - elapsed) / 1000));
    decision = remainingSec > 0 ? `Scale out -> ${desired} (in ${remainingSec}s)` : `Scaling out -> ${desired}`;

    if (elapsed >= SCALE_OUT_STABILIZATION_MS) {
      scalingBusy = true;
      scaleOutSince = null;
      try {
        for (let idx = 1; idx <= MAX_GW; idx += 1) {
          const id = `gw-${idx}`;
          if (!gatewayPool.has(id)) {
            const rec = startGatewayInstance(idx);
            const ok = await waitForHttpOk(`http://localhost:${rec.port}/health`, 12_000);
            if (ok) {
              await fetch(`http://localhost:${LB_PORT}/lb/backends`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: rec.id, url: `http://localhost:${rec.port}` }),
              });
              lastAction = `Scaled out +${rec.id} (:${rec.port}) @ ${totalRps} rps`;
              console.log(`[autoscaler] ${lastAction}`);
            }
            break;
          }
        }
      } finally {
        scalingBusy = false;
      }
    }
  } else if (desired < current) {
    scaleOutSince = null;
    if (!scaleInSince) scaleInSince = now;
    const elapsed = now - scaleInSince;
    const remainingSec = Math.max(0, Math.ceil((SCALE_IN_STABILIZATION_MS - elapsed) / 1000));
    decision = remainingSec > 0 ? `Scale in -> ${desired} (in ${remainingSec}s)` : `Scaling in -> ${desired}`;

    if (elapsed >= SCALE_IN_STABILIZATION_MS) {
      scalingBusy = true;
      scaleInSince = null;
      try {
        const sortedIds = Array.from(gatewayPool.keys()).sort().reverse();
        const targetId = sortedIds[0];
        const rec = gatewayPool.get(targetId);
        if (rec && gatewayPool.size > MIN_GW) {
          await fetch(`http://localhost:${LB_PORT}/lb/backends/${encodeURIComponent(targetId)}/drain`, {
            method: 'POST',
          }).catch(() => {});
          // Wait briefly for in-flight requests to drain
          const drainDeadline = Date.now() + 3000;
          while (Date.now() < drainDeadline) {
            const st = await fetch(`http://localhost:${LB_PORT}/lb/status`).then((r) => r.json()).catch(() => null);
            const b = st?.backends?.find((x) => x.id === targetId);
            if (!b || b.inFlight === 0) break;
            await new Promise((r) => setTimeout(r, 250));
          }
          await fetch(`http://localhost:${LB_PORT}/lb/backends/${encodeURIComponent(targetId)}`, {
            method: 'DELETE',
          }).catch(() => {});
          rec.intentionalStop = true;
          if (rec.child && !rec.child.killed) rec.child.kill('SIGTERM');
          gatewayPool.delete(targetId);
          lastAction = `Scaled in -${targetId} (:${rec.port}) @ ${totalRps} rps`;
          console.log(`[autoscaler] ${lastAction}`);
        }
      } finally {
        scalingBusy = false;
      }
    }
  } else {
    scaleOutSince = null;
    scaleInSince = null;
  }

  await publishAutoscaler({
    policy: `${TARGET_RPS_PER_INST} rps / inst`,
    min: MIN_GW,
    max: MAX_GW,
    intervalSec: 5,
    totalRps,
    capacityRps: gatewayPool.size * TARGET_RPS_PER_INST,
    current: gatewayPool.size,
    desired,
    decision,
    lastAction,
  });
}

const autoscalerTimer = setInterval(runAutoscalerTick, 5000);
autoscalerTimer.unref();

// 5. Optional Component Launcher (agents, MCP, chatbot app)
async function launchEcosystemComponents() {
  if (process.env.START_COMPONENTS === 'platform') return;
  const ready = await waitForHttpOk(`http://localhost:${LB_PORT}/lb/health`, 20_000);
  if (!ready || shuttingDown) return;

  const wave1 = [
    { name: 'calculator-mcp', dir: 'mcps/calculator-mcp' },
    { name: 'tenant-agent', dir: 'agents/tenant-agent' },
    { name: 'polish-agent', dir: 'agents/polish-agent' },
    { name: 'calculator-agent', dir: 'agents/calculator-agent' },
    { name: 'stock-technical-agent', dir: 'agents/stock-technical-agent' },
    { name: 'stock-fundamental-agent', dir: 'agents/stock-fundamental-agent' },
    { name: 'stock-scoring-agent', dir: 'agents/stock-scoring-agent' },
  ];
  for (const c of wave1) {
    spawnManaged(c.name, 'npm', ['start'], {
      cwd: path.join(ROOT_DIR, c.dir),
      env: { OTEL_SERVICE_NAME: c.name },
    });
  }

  await new Promise((r) => setTimeout(r, 1200));
  if (shuttingDown) return;

  const wave2 = [
    { name: 'stock-advisor-agent', dir: 'agents/stock-advisor-agent' },
    { name: 'chatbot-app', dir: 'app' },
  ];
  for (const c of wave2) {
    spawnManaged(c.name, 'npm', ['start'], {
      cwd: path.join(ROOT_DIR, c.dir),
      env: { OTEL_SERVICE_NAME: c.name },
    });
  }
}

launchEcosystemComponents();

const shutdown = (signal) => {
  shuttingDown = true;
  clearInterval(autoscalerTimer);
  for (const child of managedChildren) {
    if (!child.killed) {
      child.kill(signal);
    }
  }
  process.exit(0);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
