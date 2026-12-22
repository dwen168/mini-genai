import fs from 'node:fs';
import { trace } from '@opentelemetry/api';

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
    cmBaseUrl = 'http://localhost:4004',
    agentId = 'default-agent',
    guardrails = {},
    tenant = {},
  } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.cmBaseUrl = cmBaseUrl.replace(/\/+$/, '');
    this.agentId = agentId;
    this.defaultGuardrails = {
      template: guardrails.template || 'default',
      customRules: Array.isArray(guardrails.customRules) ? guardrails.customRules : [],
    };
    this.tenant = {
      businessUnit: tenant.businessUnit || 'retail-banking',
      clientId: tenant.clientId || agentId,
      workspaceId: tenant.workspaceId || 'ws-default',
    };
  }

  async _request(path, options = {}, targetBaseUrl = this.baseUrl) {
    const customHeaders = { ...(options.headers || {}) };
    // When OTel auto-instrumentation is active, undici injects traceparent automatically;
    // passing a manual traceparent header would create a duplicate comma-separated header.
    if (trace.getActiveSpan()) {
      delete customHeaders.traceparent;
      delete customHeaders.TRACEPARENT;
    }
    const res = await fetch(`${targetBaseUrl}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'x-business-unit': this.tenant.businessUnit,
        'x-client-id': this.tenant.clientId,
        'x-workspace-id': this.tenant.workspaceId,
        ...customHeaders,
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
     * Runs the centralised guardrail engine directly (caller-invoked) without invoking an LLM.
     */
    evaluate: ({ messages, text, direction = 'input', sessionId = 'default-session', guardrails, traceparent } = {}) => {
      const effectiveGuardrails = this._mergeGuardrails(guardrails);
      return this._request('/v1/guardrails/evaluate', {
        method: 'POST',
        headers: traceparent ? { traceparent } : {},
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

  conversations = {
    listAgents: () => this._request('/v1/conversations/agents', { method: 'GET' }, this.cmBaseUrl),

    get: (sessionId) =>
      this._request(`/v1/conversations/${encodeURIComponent(sessionId)}`, { method: 'GET' }, this.cmBaseUrl),

    clear: (sessionId) =>
      this._request(`/v1/conversations/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }, this.cmBaseUrl),

    /**
     * Sends a multi-channel conversational turn through Conversation Manager (CM).
     */
    send: ({ sessionId, channel = 'web', message, model = 'mock/demo', agent, guardrails } = {}) => {
      const effectiveGuardrails = this._mergeGuardrails(guardrails);
      return this._request(
        '/v1/conversations/turns',
        {
          method: 'POST',
          body: JSON.stringify({
            sessionId,
            channel,
            message,
            model,
            agent,
            guardrails: effectiveGuardrails,
          }),
        },
        this.cmBaseUrl
      );
    },
  };

  chat = {
    /**
     * Caller-invoked Guardrails + Portkey-style Gateway call (for direct / non-CM callers):
     * 1. Evaluates input guardrails via genai-guardrails
     * 2. Calls genai-gateway (which does NO content inspection)
     * 3. Evaluates output guardrails via genai-guardrails
     */
    completions: async ({
      model = 'mock/demo',
      fallbackModel,
      messages,
      temperature,
      sessionId = 'default-session',
      guardrails,
      skipGuardrails = false,
      traceparent,
    } = {}) => {
      let outboundMessages = messages;
      let inputMeta = null;

      if (!skipGuardrails) {
        const inputRes = await this.guardrails.evaluate({
          messages,
          direction: 'input',
          sessionId,
          guardrails,
          traceparent,
        });
        if (!inputRes.ok || !inputRes.data.allowed) {
          return {
            status: inputRes.ok ? 403 : inputRes.status,
            ok: false,
            data: {
              error: {
                type: 'guardrail_violation',
                message: `Request blocked by guardrails: ${(inputRes.data.reasons || []).join('; ') || inputRes.data.error?.message}`,
              },
              guardrails: { input: inputRes.data },
              traceId: inputRes.data.traceId,
            },
          };
        }
        outboundMessages = inputRes.data.sanitizedMessages;
        inputMeta = inputRes.data;
      }

      const gwRes = await this._request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          ...(traceparent ? { traceparent } : {}),
          ...(inputMeta?.guardrailToken ? { 'x-guardrail-token': inputMeta.guardrailToken } : {}),
        },
        body: JSON.stringify({
          model,
          fallbackModel,
          messages: outboundMessages,
          temperature,
          agent_id: this.agentId,
          session_id: sessionId,
        }),
      });

      if (!gwRes.ok || skipGuardrails) {
        return gwRes;
      }

      const rawText = gwRes.data.choices?.[0]?.message?.content || '';
      const outputRes = await this.guardrails.evaluate({
        text: rawText,
        direction: 'output',
        sessionId,
        guardrails,
        traceparent,
      });

      if (!outputRes.ok || !outputRes.data.allowed) {
        return {
          status: 403,
          ok: false,
          data: {
            error: {
              type: 'guardrail_violation',
              message: `Response blocked by output guardrails: ${(outputRes.data.reasons || []).join('; ')}`,
            },
            traceId: gwRes.data.platform_meta?.traceId,
          },
        };
      }

      gwRes.data.choices[0].message.content = outputRes.data.text;
      gwRes.data.platform_meta = {
        ...gwRes.data.platform_meta,
        guardrails: {
          template: inputMeta?.policyMeta?.template,
          appRulesCount: inputMeta?.policyMeta?.appRulesCount,
          input: { action: inputMeta?.action, findings: inputMeta?.findings },
          output: { action: outputRes.data.action, findings: outputRes.data.findings },
        },
      };
      return gwRes;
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
