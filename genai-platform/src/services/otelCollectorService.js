import zlib from 'node:zlib';
import express from 'express';
import cors from 'cors';
import { config } from '../config.js';
import { insertSpans } from '../db/localDb.js';

const SERVICE_NAME = 'genai-otel-collector';
const PORT = config.services.otelCollectorPort;

let ingestedSpans = 0;
let batchesReceived = 0;

function decodeOtlpValue(val) {
  if (!val || typeof val !== 'object') return val;
  if ('stringValue' in val) return val.stringValue;
  if ('boolValue' in val) return Boolean(val.boolValue);
  if ('intValue' in val) return Number(val.intValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if (val.arrayValue?.values) return val.arrayValue.values.map(decodeOtlpValue);
  if (val.kvlistValue?.values) {
    const obj = {};
    for (const kv of val.kvlistValue.values) obj[kv.key] = decodeOtlpValue(kv.value);
    return obj;
  }
  return val;
}

function decodeAttributes(attrList) {
  const out = {};
  if (!Array.isArray(attrList)) return out;
  for (const item of attrList) {
    if (item?.key) out[item.key] = decodeOtlpValue(item.value);
  }
  return out;
}

function nanoToMs(nanoVal) {
  if (!nanoVal) return 0;
  // Use BigInt when string/integer nanoseconds exceed safe JS float precision
  try {
    const ns = BigInt(String(nanoVal));
    return Number(ns / 1000000n);
  } catch {
    return Number(nanoVal) / 1e6;
  }
}

function nanoDiffMs(startNano, endNano) {
  try {
    const diffNs = BigInt(String(endNano || startNano)) - BigInt(String(startNano || 0));
    return Number(diffNs) / 1e6;
  } catch {
    return 0;
  }
}

function parseOtlpTracePayload(payload) {
  const rows = [];
  for (const rs of payload?.resourceSpans || []) {
    const resAttrs = decodeAttributes(rs.resource?.attributes);
    const serviceName = resAttrs['service.name'] || 'unknown-service';
    for (const ss of rs.scopeSpans || []) {
      for (const s of ss.spans || []) {
        const attrs = decodeAttributes(s.attributes);
        const startMs = nanoToMs(s.startTimeUnixNano);
        const durationMs = Math.max(0, nanoDiffMs(s.startTimeUnixNano, s.endTimeUnixNano));
        rows.push({
          traceId: s.traceId,
          spanId: s.spanId,
          parentSpanId: s.parentSpanId || null,
          serviceName,
          spanName: s.name,
          sessionId: attrs['session.id'] || attrs['cm.session_id'] || null,
          statusCode: s.status?.code ?? 0,
          durationMs: Number(durationMs.toFixed(2)),
          startTimeMs: Math.round(startMs) || Date.now(),
          attributes: attrs,
          createdAt: new Date(startMs || Date.now()).toISOString(),
        });
      }
    }
  }
  return rows;
}

const app = express();
app.use(cors());

// Support gzip-compressed or plain JSON OTLP/HTTP payloads
app.post('/v1/traces', express.raw({ type: '*/*', limit: '5mb' }), async (req, res) => {
  try {
    let rawBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    if (req.header('content-encoding') === 'gzip') {
      rawBuf = zlib.gunzipSync(rawBuf);
    }
    const payload = JSON.parse(rawBuf.toString('utf8') || '{}');
    const rows = parseOtlpTracePayload(payload);
    batchesReceived += 1;
    if (rows.length > 0) {
      insertSpans(rows);
      ingestedSpans += rows.length;
    }

    // Optional upstream HoneyHive forwarder (mirrors OTel Collector pipeline)
    if (config.telemetry.honeyhiveApiKey) {
      fetch('https://api.honeyhive.ai/opentelemetry/v1/traces', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.telemetry.honeyhiveApiKey}`,
          'hh-project': config.telemetry.honeyhiveProject,
          'hh-source': config.telemetry.honeyhiveSource,
        },
        body: JSON.stringify(payload),
      }).catch(() => {});
    }

    return res.status(200).json({ partialSuccess: {} });
  } catch (err) {
    return res.status(400).json({ error: { message: err.message } });
  }
});

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: SERVICE_NAME,
    port: PORT,
    ingestedSpans,
    batchesReceived,
  });
});

app.listen(PORT, () => {
  console.log(`📡 ${SERVICE_NAME} listening on http://localhost:${PORT} (OTLP/HTTP -> SQLite)`);
});
