import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.join(__dirname, 'templates');

function safeTemplateName(name) {
  return String(name || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
}

function loadTemplateFile(name) {
  const safeName = safeTemplateName(name);
  const filePath = path.join(TEMPLATES_DIR, `${safeName}.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Guardrail template "${name}" not found`);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function getTemplate(name) {
  return loadTemplateFile(name);
}

export function saveTemplate(name, payload) {
  const safeName = safeTemplateName(name);
  if (!safeName) throw new Error('Invalid template name');
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.rules)) {
    throw new Error('Template payload must be an object with a "rules" array');
  }
  const normalized = {
    name: safeName,
    description: payload.description || '',
    ...(payload.maxPromptChars != null ? { maxPromptChars: Number(payload.maxPromptChars) } : {}),
    rules: payload.rules,
  };
  const filePath = path.join(TEMPLATES_DIR, `${safeName}.json`);
  fs.writeFileSync(filePath, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  return normalized;
}

export function listTemplates({ includeBaseline = false } = {}) {
  return fs
    .readdirSync(TEMPLATES_DIR)
    .filter((f) => f.endsWith('.json') && (includeBaseline || f !== 'baseline.json'))
    .map((f) => {
      const data = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, f), 'utf8'));
      return {
        name: data.name,
        description: data.description,
        mandatory: data.name === 'baseline',
        maxPromptChars: data.maxPromptChars ?? config.guardrails.maxPromptChars,
        ruleCount: Array.isArray(data.rules) ? data.rules.length : 0,
      };
    });
}

function tagRules(rules = [], source) {
  return rules.map((r) => ({ ...r, source }));
}

/**
 * Resolves the effective guardrail policy by merging:
 *   1. Platform mandatory baseline (cannot be disabled)
 *   2. Selected rule template (default: "default")
 *   3. App-specific custom rules (passed by the app via SDK)
 */
export function resolvePolicy({ template = 'default', customRules = [] } = {}) {
  const baseline = loadTemplateFile('baseline');
  const tpl = loadTemplateFile(template);

  const baselineMax = baseline.maxPromptChars ?? config.guardrails.maxPromptChars;
  const tplMax = tpl.maxPromptChars ?? baselineMax;
  const effectiveMaxPromptChars = Math.min(baselineMax, tplMax, config.guardrails.maxPromptChars);

  const sanitizedCustomRules = Array.isArray(customRules)
    ? customRules.filter((r) => r && typeof r === 'object' && r.id && r.type)
    : [];

  return {
    template: tpl.name,
    maxPromptChars: effectiveMaxPromptChars,
    appRulesCount: sanitizedCustomRules.length,
    rules: [
      ...tagRules(baseline.rules, 'baseline'),
      ...tagRules(tpl.rules, `template:${tpl.name}`),
      ...tagRules(sanitizedCustomRules, 'app'),
    ],
  };
}
