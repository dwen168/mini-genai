import express from 'express';
import cors from 'cors';
import { config } from '../config.js';
import { createRequestLogger } from './requestLogger.js';
import {
  listRegisteredApps,
  getRegisteredApp,
  upsertRegisteredApp,
  deleteRegisteredApp,
} from '../db/localDb.js';

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'genai-app-registry';
const PORT = config.services.appRegistryPort;

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(createRequestLogger(SERVICE_NAME));

async function probeHealth(url) {
  if (!url) return 'unknown';
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1200) });
    return res.ok ? 'up' : 'down';
  } catch {
    return 'down';
  }
}

app.get('/health', (_req, res) => {
  const apps = listRegisteredApps();
  res.json({
    status: 'ok',
    service: SERVICE_NAME,
    port: PORT,
    pid: process.pid,
    registeredApps: apps.length,
  });
});

app.get('/v1/registry/apps', async (req, res) => {
  const enabledOnly = req.query.enabledOnly === 'true';
  const checkHealth = req.query.checkHealth === 'true';
  const apps = listRegisteredApps({ enabledOnly });
  if (!checkHealth) return res.json({ apps });

  const uniqueUrls = [...new Set(apps.map((a) => a.healthUrl).filter(Boolean))];
  const statusMap = new Map();
  await Promise.all(
    uniqueUrls.map(async (u) => {
      statusMap.set(u, await probeHealth(u));
    })
  );
  return res.json({
    apps: apps.map((a) => ({
      ...a,
      healthStatus: statusMap.get(a.healthUrl) || 'unknown',
    })),
  });
});

app.get('/v1/registry/apps/:appId', (req, res) => {
  const registeredApp = getRegisteredApp(req.params.appId);
  if (!registeredApp) {
    return res.status(404).json({ error: { message: `App "${req.params.appId}" not found in app registry.` } });
  }
  return res.json({ app: registeredApp });
});

app.post('/v1/registry/apps', (req, res) => {
  const body = req.body || {};
  const appId = String(body.appId || '').trim();
  if (!appId || !body.endpointUrl) {
    return res.status(400).json({ error: { message: 'appId and endpointUrl are required.' } });
  }
  const saved = upsertRegisteredApp({ ...body, appId });
  return res.status(201).json({ saved: true, app: saved });
});

app.put('/v1/registry/apps/:appId', (req, res) => {
  const appId = String(req.params.appId || '').trim();
  const body = req.body || {};
  if (!appId) return res.status(400).json({ error: { message: 'appId is required.' } });
  const existing = getRegisteredApp(appId);
  if (!existing && !body.endpointUrl) {
    return res.status(400).json({ error: { message: 'endpointUrl is required when creating a new app.' } });
  }
  const saved = upsertRegisteredApp({ ...body, appId });
  return res.json({ saved: true, app: saved });
});

app.delete('/v1/registry/apps/:appId', (req, res) => {
  const deleted = deleteRegisteredApp(req.params.appId);
  if (!deleted) {
    return res.status(404).json({ error: { message: `App "${req.params.appId}" not found.` } });
  }
  return res.json({ deleted: true, appId: req.params.appId });
});

app.listen(PORT, () => {
  console.log(`📱 ${SERVICE_NAME} listening on http://localhost:${PORT}`);
});
