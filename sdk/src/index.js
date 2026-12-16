import fs from 'node:fs';

/**
 * Loads an app's declarative guardrail rules JSON file:
 * { "template": "customer-support", "customRules": [ ... ] }
 */
export function loadGuardrailRulesFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  return {
    template: parsed.template || 'default',
    customRules: Array.isArray(parsed.customRules) ? parsed.customRules : [],
  };
}

export class GenAIPlatformClient {
  constructor({
    baseUrl = 'http://localhost:4000',
    agentId = 'default-agent',
    guardrails = {},
  } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.agentId = agentId;
    this.defaultGuardrails = {
      template: guardrails.template || 'default',
      customRules: Array.isArray(guardrails.customRules) ? guardrails.customRules : [],
    };
  }

  async _request(path, options = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    const data = await res.json();
    return { status: res.status, ok: res.ok, data };
  }

  models = {
    list: () => this._request('/v1/models', { method: 'GET' }),
  };

  guardrails = {
    listTemplates: () => this._request('/v1/guardrails/templates', { method: 'GET' }),

    /**
     * Runs the centralised guardrail engine directly (Mode A) without invoking an LLM.
     */
    evaluate: ({ messages, text, direction = 'input', sessionId = 'default-session', guardrails } = {}) => {
      const effectiveGuardrails = this._mergeGuardrails(guardrails);
      return this._request('/v1/guardrails/evaluate', {
        method: 'POST',
        body: JSON.stringify({
          messages,
          text,
          direction,
          agent_id: this.agentId,
          session_id: sessionId,
          guardrails: effectiveGuardrails,
        }),
      });
    },
  };

  chat = {
    /**
     * Sends a chat completion request through the centralised LLM proxy
     * with platform baseline + template + app customRules enforced server-side.
     */
    completions: ({ model = 'mock/demo', messages, temperature, sessionId = 'default-session', guardrails } = {}) => {
      const effectiveGuardrails = this._mergeGuardrails(guardrails);
      return this._request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model,
          messages,
          temperature,
          agent_id: this.agentId,
          session_id: sessionId,
          guardrails: effectiveGuardrails,
        }),
      });
    },
  };

  _mergeGuardrails(override) {
    if (!override) return this.defaultGuardrails;
    return {
      template: override.template || this.defaultGuardrails.template,
      customRules: [
        ...this.defaultGuardrails.customRules,
        ...(Array.isArray(override.customRules) ? override.customRules : []),
      ],
    };
  }
}

export function createGenAIClient(options) {
  return new GenAIPlatformClient(options);
}
