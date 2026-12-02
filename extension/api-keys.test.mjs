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

test('every provider that runs in the browser gets the host it needs asked for, the same one the worker checks', async () => {
  const { PROVIDERS } = await import('./shared/providers.js');
  const { originPatternFor, originPatternForProvider } = await import('./shared/extension-settings.js');
  const inBrowser = Object.keys(PROVIDERS).filter((id) => PROVIDERS[id].runtimes.includes('extension'));
  assert.ok(['local', 'anthropic', 'openai', 'gemini', 'grok'].every((id) => inBrowser.includes(id)));
  for (const id of inBrowser) {
    const pattern = originPatternForProvider(id);
    assert.ok(pattern, `${id} has a host to ask for`);
    assert.equal(pattern, originPatternFor(serverUrlFor({ ...emptySettings(), provider: id })), `the page and the worker agree on ${id}`);
  }
  assert.equal(originPatternForProvider('gemini'), 'https://generativelanguage.googleapis.com/*');
  assert.equal(originPatternForProvider('grok'), 'https://api.x.ai/*');
  assert.equal(originPatternForProvider('anthropic'), 'https://api.anthropic.com/*');
  assert.equal(originPatternForProvider('local', 'http://192.0.2.10:11434/v1'), 'http://192.0.2.10/*', 'a typed address wins');
  assert.equal(originPatternForProvider('local', 'ftp://localhost:11434/v1'), null, 'an address it could never reach asks for nothing');
  assert.equal(originPatternForProvider('claude'), null, 'a subscription reaches no server from the browser');
  assert.equal(originPatternForProvider('chatgpt'), null);
});
