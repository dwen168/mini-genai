import crypto from 'node:crypto';
import { config } from '../config.js';

function hashMessages(messages) {
  const normalized = (Array.isArray(messages) ? messages : []).map((m) => ({
    role: m?.role || '',
    content: String(m?.content || ''),
  }));
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * Signs a short-lived HMAC attestation token proving input messages passed genai-guardrails.
 */
export function signGuardrailToken(sanitizedMessages) {
  const ts = Date.now();
  const msgHash = hashMessages(sanitizedMessages);
  const sig = crypto
    .createHmac('sha256', config.security.internalToken)
    .update(`${ts}.${msgHash}`)
    .digest('hex');
  return `${ts}.${sig}`;
}

/**
 * Verifies a guardrail attestation token against the incoming messages and TTL.
 */
export function verifyGuardrailToken(token, messages) {
  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'missing_token' };
  }
  const [tsStr, sig] = token.split('.');
  const ts = Number(tsStr);
  if (!ts || !sig) {
    return { valid: false, reason: 'malformed_token' };
  }
  if (Date.now() - ts > config.security.guardrailTokenTtlMs) {
    return { valid: false, reason: 'expired_token' };
  }
  const expectedSig = crypto
    .createHmac('sha256', config.security.internalToken)
    .update(`${ts}.${hashMessages(messages)}`)
    .digest('hex');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return { valid: false, reason: 'invalid_signature' };
  }
  return { valid: true };
}
