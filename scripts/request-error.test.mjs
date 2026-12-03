import './ts-loader.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MistaiError } from '@tik-choco/mistai';
const { chatErrorKey, agentToolsErrorKey } = await import('../src/lib/requestError.ts');
const { aiMessages } = await import('../src/i18n/ai.ts');
const { assistantMessages } = await import('../src/i18n/assistant.ts');
const { agentToolsMessages } = await import('../src/i18n/agentTools.ts');

test('chat failures select actionable messages in every supported language', () => {
  const cases = [
    [new MistaiError('ENDPOINT_NOT_CONFIGURED', ''), 'assistant-not-configured'],
    [new MistaiError('MODEL_NOT_SHARED', ''), 'assistant-not-configured'],
    [new MistaiError('UPSTREAM_HTTP_ERROR', 'private provider response', { status: 401 }), 'ai-error-auth'],
    [MistaiError.fromRemote('LLM API returned an error (403): private provider response'), 'ai-error-auth'],
    [new MistaiError('UPSTREAM_HTTP_ERROR', '', { status: 429 }), 'ai-error-rate-limit'],
    [new MistaiError('UPSTREAM_REQUEST_FAILED', ''), 'ai-error-network'],
    [new MistaiError('REQUEST_TIMEOUT', ''), 'ai-error-network'],
    [new TypeError('Failed to fetch'), 'ai-error-network'],
    [new Error('Unexpected response'), 'assistant-error'],
  ];

  for (const [error, key] of cases) {
    assert.equal(chatErrorKey(error), key);
    for (const locale of Object.keys(aiMessages)) {
      assert.ok(aiMessages[locale][key] ?? assistantMessages[locale][key], `${locale}: ${key}`);
    }
  }
});

test('agent tools failures select localized pairing guidance', () => {
  const cases = [
    [new Error('invalid pairing code'), 'agent-tools-pairing-code-error'],
    [Object.assign(new Error(), { code: 'AUTH_FAILED' }), 'agent-tools-pairing-code-error'],
    [new DOMException('Pairing timed out', 'AbortError'), 'agent-tools-reconnect-error'],
    [new Error('Unpair before pairing another gateway'), 'agent-tools-unpair-first'],
    ['private failure details', 'agent-tools-action-error'],
  ];

  for (const [error, key] of cases) {
    assert.equal(agentToolsErrorKey(error), key);
    for (const locale of Object.keys(agentToolsMessages)) {
      assert.ok(agentToolsMessages[locale][key], `${locale}: ${key}`);
    }
  }
});
