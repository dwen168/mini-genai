import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config } from '../config.js';
import { resolvePolicy } from './policyLoader.js';

const tracer = trace.getTracer('genai-platform.guardrails');

function evaluateTextWithRules(text, rules, direction) {
  let sanitized = text;
  let blocked = false;
  const reasons = [];
  const findings = [];

  for (const rule of rules) {
    const ruleDir = rule.direction || 'input';
    if (ruleDir !== 'both' && ruleDir !== direction) continue;

    if (rule.type === 'regex' && Array.isArray(rule.patterns)) {
      const flags = rule.flags || (rule.action === 'redact' ? 'gi' : 'i');
      for (const rawPattern of rule.patterns) {
        const regex = new RegExp(rawPattern, flags);
        if (regex.test(sanitized)) {
          if (rule.action === 'redact') {
            regex.lastIndex = 0;
            sanitized = sanitized.replace(regex, rule.replacement || '[REDACTED]');
            findings.push({ rule: rule.id, source: rule.source, severity: 'redact' });
          } else {
            blocked = true;
            const reason = rule.reason || `Blocked by rule "${rule.id}"`;
            reasons.push(reason);
            findings.push({ rule: rule.id, source: rule.source, severity: 'block', detail: reason });
            break;
          }
        }
      }
    } else if (rule.type === 'keywords' && Array.isArray(rule.keywords)) {
      const lower = sanitized.toLowerCase();
      for (const kw of rule.keywords) {
        if (lower.includes(String(kw).toLowerCase())) {
          blocked = true;
          const reason = rule.reason || `Disallowed keyword detected ("${kw}")`;
          reasons.push(reason);
          findings.push({ rule: rule.id, source: rule.source, severity: 'block', keyword: kw });
          break;
        }
      }
    }
  }

  return { text: sanitized, blocked, reasons, findings };
}

/**
 * Evaluates input messages against the resolved policy (baseline + template + appRules).
 * Returns { allowed, action, reasons, findings, sanitizedMessages, policyMeta }
 */
export async function runInputGuardrails(messages, guardrailConfig = {}) {
  return tracer.startActiveSpan('guardrails.input', async (span) => {
    try {
      const policy = resolvePolicy(guardrailConfig);
      span.setAttribute('guardrail.template', policy.template);
      span.setAttribute('guardrail.app_rules_count', policy.appRulesCount);

      if (!config.guardrails.enabled) {
        span.setAttribute('guardrail.enabled', false);
        span.setAttribute('guardrail.decision', 'bypassed');
        return {
          allowed: true,
          action: 'bypassed',
          reasons: [],
          findings: [],
          sanitizedMessages: messages,
          policyMeta: { template: policy.template, appRulesCount: policy.appRulesCount },
        };
      }

      const findings = [];
      const reasons = [];
      let blocked = false;

      const sanitizedMessages = messages.map((msg) => {
        if (typeof msg.content !== 'string') return msg;
        let text = msg.content;

        if (text.length > policy.maxPromptChars) {
          blocked = true;
          const reason = `Prompt exceeds max length of ${policy.maxPromptChars} characters`;
          reasons.push(reason);
          findings.push({ rule: 'max_length', source: 'baseline', severity: 'block', detail: reason });
        }

        const evalResult = evaluateTextWithRules(text, policy.rules, 'input');
        text = evalResult.text;
        if (evalResult.blocked) blocked = true;
        reasons.push(...evalResult.reasons);
        findings.push(...evalResult.findings);

        return { ...msg, content: text };
      });

      const decision = blocked ? 'block' : findings.length > 0 ? 'redact' : 'allow';
      span.setAttribute('guardrail.enabled', true);
      span.setAttribute('guardrail.decision', decision);
      span.setAttribute('guardrail.findings_count', findings.length);
      if (reasons.length > 0) {
        span.setAttribute('guardrail.reasons', reasons.join('; '));
      }

      return {
        allowed: !blocked,
        action: decision,
        reasons,
        findings,
        sanitizedMessages,
        policyMeta: { template: policy.template, appRulesCount: policy.appRulesCount },
      };
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Evaluates model output text against the resolved policy.
 */
export async function runOutputGuardrails(text, guardrailConfig = {}) {
  return tracer.startActiveSpan('guardrails.output', async (span) => {
    try {
      const policy = resolvePolicy(guardrailConfig);
      span.setAttribute('guardrail.template', policy.template);

      if (!config.guardrails.enabled || typeof text !== 'string') {
        span.setAttribute('guardrail.decision', 'bypassed');
        return { text, findings: [], action: 'bypassed', allowed: true, reasons: [] };
      }

      const evalResult = evaluateTextWithRules(text, policy.rules, 'output');
      const action = evalResult.blocked ? 'block' : evalResult.findings.length > 0 ? 'redact' : 'allow';

      span.setAttribute('guardrail.decision', action);
      span.setAttribute('guardrail.findings_count', evalResult.findings.length);

      return {
        text: evalResult.text,
        findings: evalResult.findings,
        reasons: evalResult.reasons,
        allowed: !evalResult.blocked,
        action,
      };
    } finally {
      span.end();
    }
  });
}
