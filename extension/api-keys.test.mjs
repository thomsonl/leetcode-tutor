import test from 'node:test';
import assert from 'node:assert/strict';
import { detectApiProvider, API_PROVIDERS } from './shared/api-keys.js';

test('a key is matched to its provider by how it begins', () => {
  assert.equal(detectApiProvider('sk-ant-api03-AbCdEf1234567890'), 'anthropic');
  assert.equal(detectApiProvider('xai-AbCdEf1234567890AbCdEf'), 'grok');
  assert.equal(detectApiProvider('AIzaSyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY'), 'gemini');
  assert.equal(detectApiProvider('sk-proj-AbCdEf1234567890AbCdEf1234'), 'openai');
  assert.equal(detectApiProvider('sk-AbCdEf1234567890AbCdEf1234'), 'openai');
  assert.equal(detectApiProvider('  sk-ant-api03-AbCdEf1234567890  '), 'anthropic', 'spaces around a paste are ignored');
});

test('a key that is not recognised is not guessed at', () => {
  assert.equal(detectApiProvider(''), null);
  assert.equal(detectApiProvider(null), null);
  assert.equal(detectApiProvider('sk-or-v1-AbCdEf1234567890AbCdEf'), null, 'an OpenRouter key borrows sk-');
  assert.equal(detectApiProvider('gsk_AbCdEf1234567890'), null);
  assert.equal(detectApiProvider('sk-short'), null);
  assert.equal(detectApiProvider('hello'), null);
});

test('the providers an API key can be for are the four the options page lists', () => {
  assert.deepEqual(API_PROVIDERS, ['anthropic', 'openai', 'gemini', 'grok']);
});

import { applyPatch, emptySettings, emptySecrets, serverUrlFor, buildBackend } from './shared/extension-settings.js';

test('Gemini and Grok run through the OpenAI-style backend at their own address, with their own key', () => {
  for (const [provider, host, key] of [['gemini', 'generativelanguage.googleapis.com', 'AIzaSyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY'], ['grok', 'api.x.ai', 'xai-AbCdEf1234567890AbCdEf']]) {
    const { settings, secrets } = applyPatch(emptySettings(), emptySecrets(), { provider, providers: { [provider]: { model: 'some-model', apiKey: key } } });
    assert.ok(serverUrlFor(settings).includes(host), `${provider} talks to ${host}`);
    const backend = buildBackend(settings, secrets);
    assert.equal(backend.baseUrl.includes(host), true);
    assert.equal(backend.model, 'some-model');
    assert.equal(secrets[provider], key);
    assert.equal(secrets.openai, null, 'the key is kept for that provider only');
  }
});

test('the options page script detects keys exactly as the shared module does', async () => {
  const { readFileSync } = await import('node:fs');
  const body = (file, re) => {
    const m = re.exec(readFileSync(new URL(file, import.meta.url), 'utf8'));
    assert.ok(m, `detectApiProvider not found in ${file}`);
    return m[1].replace(/^\s*\/\/.*$/gm, '').replace(/['"]/g, "'").replace(/\s+/g, ' ').trim();
  };
  const shared = body('./shared/api-keys.js', /function detectApiProvider\(key\) \{([\s\S]*?)\n\}/);
  const page = body('./settings.js', /function detectApiProvider\(key\) \{([\s\S]*?)\n  \}/);
  assert.equal(page, shared);
});
