// The extension runtime's tutor (tutor-service.js, which wires
// tutor-engine.js and event-hub.js) driven the way the background worker
// drives it: runtime messages for captures and settings, and a panel port
// for events and messages. The backend is a recording stub, storage and
// permissions are in-memory fakes, so nothing real is read or reached.
//
// Run with: node --test engine.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { createTutorService, SECRETS_KEY, SETTINGS_KEY } from './shared/tutor-service.js';
import { NEW_PROBLEM_NOTICE } from './shared/tutor-engine.js';
import { accessRequest, buildBackend, usesDataConsent } from './shared/extension-settings.js';
import { StallError } from './shared/stall-fetch.js';

const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const OPTIONS_PAGE = { url: `${ORIGIN}/settings.html` };
const CONTENT_SCRIPT = { url: 'https://leetcode.com/problems/two-sum/', tab: { id: 1 } };

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      const out = {};
      for (const k of keys) if (k in data) out[k] = structuredClone(data[k]);
      return out;
    },
    async set(obj) {
      Object.assign(data, structuredClone(obj));
    },
  };
}

// A backend that records every call and answers "reply N", streamed in two
// chunks, or the next of `script` (streamed four characters at a time). It
// supports the post-check guard's re-ask (the next of `script`) and records
// each replaced reply.
function recordingBackends() {
  const built = [];
  const script = [];
  function make(settings) {
    const backend = {
      model: settings.providers[settings.provider].model,
      calls: [],
      resets: 0,
      revisions: [],
      replaced: [],
      async sendMessage(text, options) {
        backend.calls.push({ text, options });
        if (script.length) {
          const reply = script.shift();
          for (let i = 0; i < reply.length; i += 4) options.onChunk?.(reply.slice(i, i + 4));
          return reply;
        }
        const reply = `reply ${backend.calls.length}`;
        if (options.onChunk) {
          options.onChunk('reply ');
          options.onChunk(String(backend.calls.length));
        }
        return reply;
      },
      async reviseLastReply(instruction) {
        backend.revisions.push(instruction);
        return script.shift();
      },
      replaceLastReply(text) {
        backend.replaced.push(text);
      },
      resetContext() {
        backend.resets += 1;
      },
      takeWarnings: () => [],
    };
    built.push(backend);
    return backend;
  }
  return {
    built,
    script,
    impl(settings, secrets, opts) {
      // Validates like the real one, then hands back the stub.
      buildBackend(settings, secrets, { probe: async () => null, ...(opts || {}) });
      return make(settings);
    },
  };
}

function fakePort() {
  const listeners = { message: [], disconnect: [] };
  const received = [];
  return {
    received,
    postMessage: (m) => received.push(structuredClone(m)),
    onMessage: { addListener: (fn) => listeners.message.push(fn) },
    onDisconnect: { addListener: (fn) => listeners.disconnect.push(fn) },
    send: (m) => listeners.message.forEach((fn) => fn(m)),
    disconnect: () => listeners.disconnect.forEach((fn) => fn()),
    events: () => received.filter((m) => m.type === 'event').map((m) => m.event),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(service) {
  for (let i = 0; i < 5; i++) {
    await service.engine.idle();
    await tick();
  }
}

const LOCAL = { provider: 'local', runtime: 'extension', providers: { local: { model: 'model-a', baseUrl: 'http://localhost:11434/v1' } } };

async function setup({ stored = {}, granted = true } = {}) {
  const backends = recordingBackends();
  const storage = memoryStorage(stored);
  const service = createTutorService({
    storage,
    permissions: { contains: async () => granted },
    extensionOrigin: ORIGIN,
    buildBackendImpl: backends.impl,
  });
  await service.ready;
  return { service, storage, backends };
}

const code1 = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
const code2 = code1.replace('line 5', 'line five');
const capture = (trigger, code, slug = 'two-sum') => ({
  type: 'lc-tutor:capture',
  capture: { trigger, code, problemSlug: slug, problemTitle: slug, problemDescription: `About ${slug}.`, language: 'python3' },
});

test('only the options page can read or change settings, and a key never comes back', async () => {
  const { service, storage } = await setup();
  const refused = await service.handleMessage({ type: 'lc-tutor:settings-get' }, CONTENT_SCRIPT);
  assert.deepEqual(refused, { ok: false, error: { message: 'not allowed' } });
  const saveRefused = await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: LOCAL } }, CONTENT_SCRIPT);
  assert.equal(saveRefused.ok, false);
  assert.deepEqual(storage.data, {}, 'nothing was written');

  const patch = { provider: 'anthropic', providers: { anthropic: { apiKey: 'sk-ant-very-secret-key' } } };
  const saved = await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch } }, OPTIONS_PAGE);
  assert.equal(saved.ok, true);
  assert.equal(saved.result.settings.providers.anthropic.hasKey, true);
  assert.equal(JSON.stringify(saved).includes('very-secret'), false, 'the answer carries no key');
  assert.equal(storage.data[SECRETS_KEY].anthropic, 'sk-ant-very-secret-key');
  assert.equal(JSON.stringify(storage.data[SETTINGS_KEY]).includes('very-secret'), false, 'the settings record carries no key');
  const got = await service.handleMessage({ type: 'lc-tutor:settings-get' }, OPTIONS_PAGE);
  assert.equal(JSON.stringify(got).includes('very-secret'), false);
});

test('a panel port gets the runtime, a replay, config and status, and a message streams a reply', async () => {
  const { service } = await setup();
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: LOCAL } }, OPTIONS_PAGE);
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  await settle(service);
  assert.deepEqual(port.received[0], { type: 'runtime', runtime: 'extension', chosen: true, mode: 'tutor' });
  const config = port.events().find((e) => e.type === 'config');
  assert.deepEqual([config.provider, config.label, config.model], ['local', 'Local model', 'model-a']);
  const status = port.events().find((e) => e.type === 'status');
  assert.equal(status.companionOnline, true);

  port.send({ type: 'message', id: 7, text: 'hello tutor', problemSlug: 'two-sum', snapshot: { code: code1, language: 'python3', problemTitle: 'Two Sum' } });
  await settle(service);
  assert.deepEqual(port.received.find((m) => m.type === 'reply'), { type: 'reply', id: 7, ok: true });
  const kinds = port.events().filter((e) => typeof e.seq === 'number').map((e) => e.type);
  // The post-check guard releases a chat reply sentence by sentence, so the
  // two raw chunks of one short sentence arrive as one.
  assert.deepEqual(kinds, ['user', 'turn-start', 'chunk', 'turn-end']);
  const end = port.events().find((e) => e.type === 'turn-end');
  assert.equal(end.text, 'reply 1');
  assert.equal(end.problemSlug, 'two-sum');
  // "Processing" while the turn ran, then idle.
  await new Promise((r) => setTimeout(r, 150));
  const busy = port.events().filter((e) => e.type === 'status').map((e) => e.busy);
  assert.deepEqual(busy, [false, true, false]);

  port.send({ type: 'message', id: 8, text: 'x'.repeat(8001), problemSlug: 'two-sum' });
  await settle(service);
  assert.deepEqual(port.received.filter((m) => m.type === 'reply').at(-1), { type: 'reply', id: 8, ok: false, error: 'too-long' });
});

test('the code rules: Runs are never sent, a Submit only when changed, messages carry diffs against held code', async () => {
  const { service, backends } = await setup();
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: LOCAL } }, OPTIONS_PAGE);
  const backend = backends.built.at(-1);

  assert.deepEqual(await service.handleMessage(capture('run', code1), CONTENT_SCRIPT), { handled: true });
  await settle(service);
  assert.equal(backend.calls.length, 0, 'a Run is only recorded');
  const chips = () => service.hub.events().filter((e) => e.type === 'capture');
  assert.equal(chips().length, 0, 'a Run shows no chip');

  await service.handleMessage(capture('submit', code1), CONTENT_SCRIPT);
  await settle(service);
  assert.equal(backend.calls.length, 1);
  assert.match(backend.calls[0].text, /\[LeetCode capture\] Submit - two-sum \(two-sum\)/);
  assert.match(backend.calls[0].text, /line 29/, 'the first Submit carries the full code');
  assert.match(backend.calls[0].text, /This was a Submit/);
  assert.equal(backend.calls[0].options.problemContext.description, 'About two-sum.');
  assert.deepEqual(
    chips().map((e) => [e.trigger, e.attemptSeq, e.triggerSeq]),
    [['submit', 2, 1]],
    'a Submit sent to the tutor keeps its chip: second capture, first Submit'
  );
  const events = service.hub.events();
  assert.ok(
    events.indexOf(chips()[0]) < events.findIndex((e) => e.type === 'turn-start'),
    'the chip comes before the reply'
  );

  await service.handleMessage(capture('submit', code1), CONTENT_SCRIPT);
  await settle(service);
  assert.equal(backend.calls.length, 1, 'an unchanged Submit is not sent');
  assert.equal(chips().length, 1, 'an unchanged Submit shows no chip');

  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'message', id: 1, text: 'is this right?', problemSlug: 'two-sum', snapshot: { code: code2 } });
  await settle(service);
  assert.equal(backend.calls.length, 2);
  const sent = backend.calls[1];
  assert.match(sent.text, /line five/);
  assert.doesNotMatch(sent.text, /line 29/, 'a message carries a diff, not the whole code');
  assert.equal(sent.options.currentCode.code, code2, 'the request pins the current full code, with the diff applied');

  port.send({ type: 'message', id: 2, text: 'and now?', problemSlug: 'two-sum', snapshot: { code: code2 } });
  await settle(service);
  assert.doesNotMatch(backend.calls[2].text, /line five/, 'no change means no code at all');

  port.send({ type: 'message', id: 3, text: 'no editor', problemSlug: 'two-sum' });
  await settle(service);
  assert.match(backend.calls[3].text, /editor could not be read/);
});

test('activity on another problem resets the tutor, drops the old chat, and the first message carries the full code', async () => {
  const { service, backends } = await setup();
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: LOCAL } }, OPTIONS_PAGE);
  const backend = backends.built.at(-1);
  await service.handleMessage(capture('submit', code1, 'two-sum'), CONTENT_SCRIPT);
  await settle(service);
  assert.equal(service.hub.events().filter((e) => e.problemSlug === 'two-sum').length > 0, true);

  // A Run on another problem is enough to switch.
  await service.handleMessage(capture('run', code2, 'add-two-numbers'), CONTENT_SCRIPT);
  await settle(service);
  assert.equal(backend.resets, 1);
  assert.equal(service.hub.events().filter((e) => e.problemSlug === 'two-sum').length, 0, "the old problem's chat is dropped");
  const notice = service.hub.events().find((e) => e.type === 'notice');
  assert.deepEqual([notice.problemSlug, notice.text, notice.switch], ['add-two-numbers', NEW_PROBLEM_NOTICE, true]);
  assert.equal(service.engine.activeProblemId, 'add-two-numbers');

  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'message', id: 1, text: 'help', problemSlug: 'add-two-numbers', snapshot: { code: code2 } });
  await settle(service);
  const sent = backend.calls.at(-1);
  assert.match(sent.text, /line 29/, 'the tutor holds nothing after a reset, so the full code goes');
  assert.equal(sent.options.currentCode.code, code2, 'and pins it');

  // A message from the old problem's tab switches back and says so.
  port.send({ type: 'message', id: 2, text: 'back', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  assert.equal(backend.resets, 2);
  assert.match(backend.calls.at(-1).text, /now working on the LeetCode problem "two-sum"/);
});

test('a Run or Submit on the problem already active publishes no switch notice', async () => {
  const { service, backends } = await setup();
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: LOCAL } }, OPTIONS_PAGE);
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'message', id: 1, text: 'first', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  port.send({ type: 'message', id: 2, text: 'switch', problemSlug: 'valid-parentheses', snapshot: { code: code2 } });
  await settle(service);
  const notices = () => service.hub.events().filter((e) => e.type === 'notice');
  assert.equal(notices().length, 1);
  await service.handleMessage(capture('run', code2, 'valid-parentheses'), CONTENT_SCRIPT);
  await service.handleMessage(capture('submit', code1, 'valid-parentheses'), CONTENT_SCRIPT);
  await settle(service);
  assert.equal(notices().length, 1, JSON.stringify(notices()));
  assert.equal(backends.built.at(-1).resets, 1);
});

test('a problem-switch notice appears before the panel message that triggered it', async () => {
  const { service } = await setup();
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: LOCAL } }, OPTIONS_PAGE);
  await service.handleMessage(capture('run', code1, 'two-sum'), CONTENT_SCRIPT);
  await settle(service);
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'message', id: 1, text: 'new question', problemSlug: 'add-two-numbers', snapshot: { code: code2 } });
  await settle(service);
  const events = service.hub.events().filter((event) => event.problemSlug === 'add-two-numbers');
  const notice = events.findIndex((event) => event.type === 'notice');
  const user = events.findIndex((event) => event.type === 'user');
  assert.ok(notice >= 0 && user >= 0 && notice < user, JSON.stringify(events.map((event) => event.type)));
});

test('saving a different model swaps the backend and the next message carries the full code again', async () => {
  const { service, backends } = await setup();
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: LOCAL } }, OPTIONS_PAGE);
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  port.send({ type: 'message', id: 1, text: 'one', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  // Only an option changes: the same backend is kept.
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { options: { autoClearContext: true } } } }, OPTIONS_PAGE);
  assert.equal(backends.built.length, 1);
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { providers: { local: { model: 'model-b' } } } } }, OPTIONS_PAGE);
  assert.equal(backends.built.length, 2);
  port.send({ type: 'message', id: 2, text: 'two', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  const fresh = backends.built[1];
  assert.equal(fresh.calls.length, 1);
  assert.match(fresh.calls[0].text, /line 29/);
  const config = port.events().filter((e) => e.type === 'config').at(-1);
  assert.equal(config.model, 'model-b');
});

test('a reconnect replays only what it missed, and a worker restart (new epoch) replays everything', async () => {
  const { service } = await setup();
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: LOCAL } }, OPTIONS_PAGE);
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'message', id: 1, text: 'one', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  const stored = service.hub.events();
  const lastSeq = stored.at(-1).seq;
  port.send({ type: 'message', id: 2, text: 'two', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  const again = fakePort();
  service.connectPort(again);
  again.send({ type: 'subscribe', after: lastSeq, epoch: service.hub.epoch });
  await settle(service);
  const replayed = again.events().filter((e) => typeof e.seq === 'number');
  assert.ok(replayed.every((e) => e.seq > lastSeq));
  assert.equal(replayed[0].type, 'user');
  const other = fakePort();
  service.connectPort(other);
  other.send({ type: 'subscribe', after: lastSeq, epoch: 'another-run' });
  await settle(service);
  assert.equal(other.events().filter((e) => typeof e.seq === 'number')[0].seq, 1);
});

test('the helper runtime leaves captures to the relay, nothing chosen sends them nowhere, and missing setup or permission is explained', async () => {
  const { service } = await setup();
  assert.deepEqual(await service.handleMessage(capture('submit', code1), CONTENT_SCRIPT), { handled: false, relay: false }, 'no model chosen: not even the relay');
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { provider: 'claude' } } }, OPTIONS_PAGE);
  assert.deepEqual(await service.handleMessage({ type: 'lc-tutor:runtime' }, CONTENT_SCRIPT), { runtime: 'helper' });
  assert.deepEqual(await service.handleMessage(capture('submit', code1), CONTENT_SCRIPT), { handled: false, relay: true });

  const denied = await setup({ granted: false, stored: { [SETTINGS_KEY]: { provider: 'local', providers: { local: { model: 'm' } } } } });
  const port = fakePort();
  denied.service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  port.send({ type: 'message', id: 1, text: 'hi', problemSlug: 'two-sum' });
  await settle(denied.service);
  const end = port.events().find((e) => e.type === 'turn-end');
  assert.match(end.error, /isn't allowed to reach http:\/\/localhost:11434\/v1/);
  const tested = await denied.service.handleMessage({ type: 'lc-tutor:settings-test', params: { patch: {} } }, OPTIONS_PAGE);
  assert.equal(tested.result.ok, false);
  assert.match(tested.result.message, /isn't allowed/);
});

// ---- the model switcher -------------------------------------------------------

const TWO_LOCAL = {
  ...LOCAL,
  profiles: [
    { id: 'gpt', provider: 'local', model: 'model-a', label: null },
    { id: 'gemma', provider: 'local', model: 'model-b', label: 'Gemma' },
    { id: 'opus', provider: 'anthropic', model: null, label: null },
    { id: 'haiku', provider: 'claude', model: 'claude-haiku-5-5', label: null },
  ],
  activeProfile: 'gpt',
};

test('settings from before profiles become one active profile, and the port lists profiles without secrets', async () => {
  const { service, storage } = await setup({
    stored: { [SETTINGS_KEY]: { provider: 'local', runtimes: { local: 'extension' }, providers: { local: { model: 'model-a' } } }, [SECRETS_KEY]: { anthropic: 'sk-ant-hidden-key-123' } },
  });
  const port = fakePort();
  service.connectPort(port);
  await settle(service);
  const list = port.received.find((m) => m.type === 'profiles');
  assert.equal(list.active, 'default');
  assert.deepEqual(list.profiles.map((p) => [p.id, p.provider, p.model, p.runtime, p.available]), [['default', 'local', 'model-a', 'extension', true]]);
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { profiles: TWO_LOCAL.profiles, activeProfile: 'gpt' } } }, OPTIONS_PAGE);
  await settle(service);
  const after = port.received.filter((m) => m.type === 'profiles').pop();
  assert.deepEqual(after.profiles.map((p) => p.name), ['model-a', 'Gemma', 'Opus 5.5', 'Haiku 5.5']);
  assert.deepEqual(after.profiles.map((p) => p.runtime), ['extension', 'extension', 'extension', 'helper']);
  // The Claude key exists, so that entry is available; nothing secret goes out.
  assert.equal(after.profiles[2].available, true);
  assert.equal(JSON.stringify(port.received).includes('hidden-key'), false);
  assert.equal(storage.data[SETTINGS_KEY].version, 2);
});

test('a disabled entry says why: no key, no permission, or no helper', async () => {
  const backends = recordingBackends();
  const service = createTutorService({
    storage: memoryStorage({ [SETTINGS_KEY]: TWO_LOCAL }),
    permissions: { contains: async ({ origins }) => !origins[0].includes('anthropic') },
    extensionOrigin: ORIGIN,
    buildBackendImpl: backends.impl,
    helperProblem: async (current) => (current === 'helper' ? null : 'Helper app not installed'),
  });
  await service.ready;
  const port = fakePort();
  service.connectPort(port);
  await settle(service);
  const list = port.received.find((m) => m.type === 'profiles');
  const byId = Object.fromEntries(list.profiles.map((p) => [p.id, p]));
  assert.equal(byId.opus.available, false);
  assert.equal(byId.opus.reason, 'No API key saved');
  assert.equal(byId.haiku.reason, 'Helper app not installed');
  const refused = await service.switchProfile('opus');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /No API key saved/);
});

test('a switch keeps the chat and the held code, waits for a running reply, and an unknown id is refused', async () => {
  const backends = recordingBackends();
  let release;
  const gate = new Promise((r) => (release = r));
  const storage = memoryStorage({ [SETTINGS_KEY]: TWO_LOCAL });
  const service = createTutorService({
    storage,
    permissions: { contains: async () => true },
    extensionOrigin: ORIGIN,
    buildBackendImpl: (settings, secrets, opts) => {
      const backend = backends.impl(settings, secrets, opts);
      const plain = backend.sendMessage;
      // The first model's first reply hangs until released; every backend
      // keeps its turns so the conversation can move.
      backend.turns = [];
      backend.sendMessage = async (text, options) => {
        if (backends.built.indexOf(backend) === 0 && backend.calls.length === 0) await gate;
        const reply = await plain(text, options);
        backend.turns.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
        return reply;
      };
      backend.exportConversation = () => ({ turns: backend.turns, summary: null, problem: null });
      backend.importConversation = (state) => {
        backend.turns = [...state.turns];
      };
      return backend;
    },
  });
  await service.ready;
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  port.send({ type: 'message', id: 1, text: 'first question', problemSlug: 'two-sum', snapshot: { code: code1, language: 'python3' } });
  await tick();
  port.send({ type: 'switch-profile', reqId: 7, id: 'gemma' });
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(port.received.some((m) => m.type === 'switch-result'), false, 'the switch waits for the running reply');
  release();
  await settle(service);
  const result = port.received.find((m) => m.type === 'switch-result');
  assert.deepEqual(result, { type: 'switch-result', reqId: 7, ok: true, runtime: 'extension' });
  assert.equal(storage.data[SETTINGS_KEY].activeProfile, 'gemma');
  assert.equal(storage.data[SETTINGS_KEY].providers.local.model, 'model-b');
  assert.equal(storage.data[SETTINGS_KEY].providers.local.baseUrl, 'http://localhost:11434/v1', 'the URL is untouched');
  const [first, second] = backends.built;
  assert.equal(second.model, 'model-b');
  assert.deepEqual(second.turns.map((t) => t.content), [first.turns[0].content, 'reply 1'], 'the chat moved');
  assert.match(second.turns[0].content, /first question/);
  // The next message goes to the new model as a diff against the held code.
  port.send({ type: 'message', id: 2, text: 'second question', problemSlug: 'two-sum', snapshot: { code: code2, language: 'python3' } });
  await settle(service);
  assert.equal(second.calls.length, 1);
  assert.equal(second.calls[0].options.currentCode.code, code2, 'the current code is pinned');
  assert.match(second.calls[0].text, /line five/);
  assert.doesNotMatch(second.calls[0].text, /line 29/, 'only a diff, the held code survived the switch');
  const config = port.events().filter((e) => e.type === 'config').pop();
  assert.equal(config.model, 'model-b');
  // Unknown ids change nothing.
  port.send({ type: 'switch-profile', reqId: 8, id: 'nope' });
  await settle(service);
  const refused = port.received.filter((m) => m.type === 'switch-result').pop();
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'unknown');
  assert.equal(storage.data[SETTINGS_KEY].activeProfile, 'gemma');
});

test('an options-page save that lands while a switch checks its permission is kept', async () => {
  // The switch's permission check hangs until released, and the page saves
  // in that gap.
  let release;
  const gate = new Promise((r) => (release = r));
  let hold = false;
  const storage = memoryStorage({ [SETTINGS_KEY]: TWO_LOCAL });
  const service = createTutorService({
    storage,
    permissions: {
      contains: async () => {
        if (hold) {
          hold = false;
          await gate;
        }
        return true;
      },
    },
    extensionOrigin: ORIGIN,
    buildBackendImpl: recordingBackends().impl,
  });
  await service.ready;
  hold = true;
  const switching = service.switchProfile('gemma');
  for (let i = 0; i < 5; i++) await tick();
  const saving = service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { options: { autoClearContext: false } } } }, OPTIONS_PAGE);
  for (let i = 0; i < 5; i++) await tick();
  release();
  assert.deepEqual(await switching, { ok: true, runtime: 'extension' });
  assert.equal((await saving).ok, true);
  await settle(service);
  assert.equal(storage.data[SETTINGS_KEY].activeProfile, 'gemma', 'the switch is kept');
  assert.equal(storage.data[SETTINGS_KEY].options.autoClearContext, false, 'and so is the save');
  const got = await service.handleMessage({ type: 'lc-tutor:settings-get' }, OPTIONS_PAGE);
  assert.equal(got.result.settings.options.autoClearContext, false, 'in memory too');
  assert.equal(got.result.settings.activeProfile, 'gemma');
});

test('switching to a helper profile moves the runtime; the helper confirming a switch only records it', async () => {
  const { service, storage } = await setup({ stored: { [SETTINGS_KEY]: TWO_LOCAL } });
  const port = fakePort();
  service.connectPort(port);
  await settle(service);
  const result = await service.switchProfile('haiku');
  assert.deepEqual(result, { ok: true, runtime: 'helper' });
  assert.equal(port.received.filter((m) => m.type === 'runtime').pop().runtime, 'helper');
  assert.equal(storage.data[SETTINGS_KEY].provider, 'claude');
  // A helper-side switch the panel reports: recorded only within the helper runtime.
  const withSonnet = { ...storage.data[SETTINGS_KEY], profiles: [...storage.data[SETTINGS_KEY].profiles, { id: 'sonnet', provider: 'claude', model: 'claude-sonnet-5', label: null }] };
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { profiles: withSonnet.profiles, activeProfile: 'haiku' } } }, OPTIONS_PAGE);
  port.send({ type: 'profile-switched', id: 'sonnet' });
  await settle(service);
  assert.equal(storage.data[SETTINGS_KEY].activeProfile, 'sonnet');
  port.send({ type: 'profile-switched', id: 'gpt' });
  await settle(service);
  assert.equal(storage.data[SETTINGS_KEY].activeProfile, 'sonnet', 'a confirmation never moves the runtime');
});

test('the post-check guard: a leaking first hint is re-asked and the panel never sees the leak', async () => {
  const { service, backends } = await setup();
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: LOCAL } }, OPTIONS_PAGE);
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  await settle(service);
  backends.script.push('Use a hash map to look up each complement in constant time.', 'What does your inner loop do for every i?');
  port.send({ type: 'message', id: 1, text: 'Give me a hint.', problemSlug: 'two-sum', snapshot: { code: code1, language: 'python3' } });
  await settle(service);
  const backend = backends.built.at(-1);
  assert.equal(backend.revisions.length, 1);
  assert.match(backend.revisions[0], /hash map/);
  const turn = port.events().filter((e) => e.type === 'chunk' || e.type === 'turn-end');
  assert.ok(!JSON.stringify(turn).includes('hash map'), 'no event carried the rejected hint');
  assert.deepEqual(turn.map((e) => e.type), ['chunk', 'turn-end']);
  assert.equal(turn.at(-1).text, 'What does your inner loop do for every i?');
  assert.deepEqual(backend.replaced, ['What does your inner loop do for every i?']);

  // A chat reply streams in sentences, with an unrequested fix dropped, and
  // the turn-end text is exactly what streamed.
  backends.script.push('Yes, it can. To fix this, start j at i + 1. Your loops check pairs.');
  port.send({ type: 'message', id: 2, text: 'Can my code use the same element twice?', problemSlug: 'two-sum', snapshot: { code: code1, language: 'python3' } });
  await settle(service);
  const events = port.events();
  const start = events.findLastIndex((e) => e.type === 'turn-start');
  const chunks = events.slice(start).filter((e) => e.type === 'chunk').map((e) => e.text);
  const end = events.slice(start).find((e) => e.type === 'turn-end');
  assert.equal(end.text, 'Yes, it can. Your loops check pairs.');
  assert.equal(chunks.join(''), end.text);
  assert.ok(chunks.length >= 2);
});

test('the post-check guard counts hints per problem and starts over on a problem switch', async () => {
  const { service, backends } = await setup();
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: LOCAL } }, OPTIONS_PAGE);
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  await settle(service);
  // A second hint may be longer and more concrete than a first.
  const second = `Look at the line that starts j. ${'It decides which pairs you compare. '.repeat(14)}`.trim();
  assert.ok(second.length > 450);
  backends.script.push('What does j start at?', second);
  port.send({ type: 'message', id: 1, text: 'Give me a hint.', problemSlug: 'two-sum', snapshot: { code: code1 } });
  port.send({ type: 'message', id: 2, text: 'Another hint.', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  assert.equal(backends.built.at(-1).revisions.length, 0, 'the second hint was held to the later-hint limit');
  // On another problem the same long reply is a first hint again: re-asked.
  backends.script.push(second, 'What does your code return first?');
  port.send({ type: 'message', id: 3, text: 'Give me a hint.', problemSlug: 'house-robber', snapshot: { code: code1 } });
  await settle(service);
  assert.equal(backends.built.at(-1).revisions.length, 1);
});

test('the worker hears whether a provider is saved at all, so it does not start the helper for nothing chosen', async () => {
  const calls = [];
  const service = createTutorService({
    storage: memoryStorage({}),
    permissions: { contains: async () => true },
    extensionOrigin: ORIGIN,
    buildBackendImpl: recordingBackends().impl,
    onRuntime: (runtime, chosen) => calls.push([runtime, chosen]),
  });
  await service.ready;
  // Nothing saved routes to the helper (a tutor started from a terminal),
  // but is not a choice.
  assert.deepEqual(calls, [['helper', false]]);
  const saved = await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { provider: 'claude', runtime: 'helper' } } }, OPTIONS_PAGE);
  assert.equal(saved.ok, true);
  assert.deepEqual(calls.at(-1), ['helper', true]);
});

// ---- the Tutor | Interviewer switch and the editable prompts ----------------

async function chatted() {
  const made = await setup({ stored: { [SETTINGS_KEY]: LOCAL } });
  const port = fakePort();
  made.service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  await settle(made.service);
  port.send({ type: 'message', id: 1, text: 'What does this problem ask?', problemSlug: 'two-sum', snapshot: { code: code1, language: 'python3' } });
  await settle(made.service);
  return { ...made, port };
}

test('switching mode builds a new backend, starts the chat over, tells the panel, and forgets the old transcript', async () => {
  const { service, storage, backends, port } = await chatted();
  const before = backends.built.length;
  assert.ok(port.events().some((e) => e.type === 'turn-end'), 'there is a chat to start over');
  port.send({ type: 'switch-mode', reqId: 'm1', mode: 'interviewer' });
  await settle(service);
  assert.deepEqual(port.received.filter((m) => m.type === 'switch-result').at(-1), { type: 'switch-result', reqId: 'm1', ok: true, runtime: 'extension' });
  assert.equal(storage.data[SETTINGS_KEY].mode, 'interviewer');
  assert.equal(backends.built.length, before + 1, 'a new backend carries the new instructions');
  const notice = port.events().filter((e) => e.type === 'notice').at(-1);
  assert.equal(notice.switch, true, 'the panel starts a fresh session');
  assert.match(notice.text, /Switched to Interviewer mode\. Started a fresh conversation\./);
  assert.equal(port.events().filter((e) => e.type === 'config').at(-1).mode, 'interviewer');
  // A panel that connects now replays nothing of the old chat.
  const late = fakePort();
  service.connectPort(late);
  late.send({ type: 'subscribe', after: 0 });
  await settle(service);
  assert.deepEqual(late.events().filter((e) => e.type !== 'config' && e.type !== 'status').map((e) => e.type), ['notice']);
  // The next message goes to the new backend and carries the full code again.
  port.send({ type: 'message', id: 2, text: 'Where do I start?', problemSlug: 'two-sum', snapshot: { code: code1, language: 'python3' } });
  await settle(service);
  const fresh = backends.built.at(-1);
  assert.equal(fresh.calls.length, 1);
  assert.match(fresh.calls[0].text, /Where do I start\?/);
  assert.equal(fresh.calls[0].options.currentCode.code, code1, 'the code is sent in full, not as a diff');
});

test('the same mode again changes nothing, and an unknown mode is refused', async () => {
  const { service, storage, backends, port } = await chatted();
  const before = backends.built.length;
  port.send({ type: 'switch-mode', reqId: 'a', mode: 'tutor' });
  port.send({ type: 'switch-mode', reqId: 'b', mode: 'pirate' });
  await settle(service);
  const results = port.received.filter((m) => m.type === 'switch-result');
  assert.deepEqual(results[0], { type: 'switch-result', reqId: 'a', ok: true, runtime: 'extension', unchanged: true });
  assert.equal(results[1].ok, false);
  assert.equal(results[1].code, 'unknown');
  assert.equal(backends.built.length, before, 'no new backend');
  assert.ok(!port.events().some((e) => e.type === 'notice'), 'no fresh start');
  assert.equal(storage.data[SETTINGS_KEY].mode ?? 'tutor', 'tutor');
});

test('saving a new prompt starts a fresh chat; saving something else keeps it', async () => {
  const { service, storage, backends, port } = await chatted();
  const before = backends.built.length;
  await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { options: { autoClearContext: false } } } }, OPTIONS_PAGE);
  await settle(service);
  assert.equal(backends.built.length, before, 'an option alone keeps the backend');
  assert.ok(!port.events().some((e) => e.type === 'notice'));
  const saved = await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { prompts: { tutor: 'Be terse. Ask one question per reply and never give code.' } } } }, OPTIONS_PAGE);
  assert.equal(saved.ok, true);
  await settle(service);
  assert.equal(backends.built.length, before + 1);
  assert.equal(port.events().filter((e) => e.type === 'notice').at(-1).text, 'Prompt changed. Started a fresh conversation.');
  assert.equal(storage.data[SETTINGS_KEY].prompts.tutor, 'Be terse. Ask one question per reply and never give code.');
  const refused = await service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { prompts: { tutor: 'tiny' } } } }, OPTIONS_PAGE);
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /at least/);
});

test('the helper confirming a mode switch only records it, and builds nothing', async () => {
  const { service, storage, backends } = await setup({ stored: { [SETTINGS_KEY]: { provider: 'claude', runtime: 'helper' } } });
  const port = fakePort();
  service.connectPort(port);
  await settle(service);
  port.send({ type: 'mode-switched', mode: 'interviewer' });
  await settle(service);
  assert.equal(storage.data[SETTINGS_KEY].mode, 'interviewer');
  assert.equal(backends.built.length, 0);
  port.send({ type: 'mode-switched', mode: 'pirate' });
  await settle(service);
  assert.equal(storage.data[SETTINGS_KEY].mode, 'interviewer', 'junk is ignored');
});

// Resolves to what `promise` gave, or 'timed out' after `ms`.
const within = (promise, ms) => Promise.race([promise, new Promise((r) => setTimeout(() => r('timed out'), ms))]);

test('a save answers while a reply is still streaming, and the new model takes over once that reply ends', async () => {
  const backends = recordingBackends();
  let release;
  const gate = new Promise((r) => (release = r));
  const service = createTutorService({
    storage: memoryStorage({ [SETTINGS_KEY]: LOCAL }),
    permissions: { contains: async () => true },
    extensionOrigin: ORIGIN,
    buildBackendImpl: (settings, secrets, opts) => {
      const backend = backends.impl(settings, secrets, opts);
      const plain = backend.sendMessage;
      // The first model's first reply streams a piece, then hangs until released.
      backend.sendMessage = async (text, options) => {
        if (backends.built.indexOf(backend) === 0 && backend.calls.length === 0) {
          backend.calls.push({ text, options });
          options.onChunk?.('Thinking ');
          await gate;
          options.onChunk?.('done.');
          return 'Thinking done.';
        }
        return plain(text, options);
      };
      return backend;
    },
  });
  await service.ready;
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  port.send({ type: 'message', id: 1, text: 'one', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await tick();
  const saved = await within(service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { providers: { local: { model: 'model-b' } } } } }, OPTIONS_PAGE), 1000);
  assert.notEqual(saved, 'timed out', 'the save did not wait for the reply');
  assert.equal(saved.ok, true);
  assert.equal(saved.result.active.model, 'model-b');
  assert.equal(port.events().filter((e) => e.type === 'turn-end').length, 0, 'the reply is still running');
  release();
  await settle(service);
  const ends = port.events().filter((e) => e.type === 'turn-end');
  assert.equal(ends.at(-1).text, 'Thinking done.', 'the running reply finished on the old model');
  assert.equal(port.events().filter((e) => e.type === 'config').at(-1).model, 'model-b');
  port.send({ type: 'message', id: 2, text: 'two', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  assert.equal(backends.built.at(-1).model, 'model-b');
  assert.equal(backends.built.at(-1).calls.length, 1, 'the next message goes to the new model');
});

test('two settings changes reaching the engine at once apply in order, each from its own settings', async () => {
  // A permission change (refresh) starts with the old model and its
  // permission check hangs; a save of a new model lands meanwhile.
  let release;
  const gate = new Promise((r) => (release = r));
  let hold = false;
  const backends = recordingBackends();
  const service = createTutorService({
    storage: memoryStorage({ [SETTINGS_KEY]: LOCAL }),
    permissions: {
      contains: async () => {
        if (hold) {
          hold = false;
          await gate;
        }
        return true;
      },
    },
    extensionOrigin: ORIGIN,
    buildBackendImpl: backends.impl,
  });
  await service.ready;
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  await settle(service);
  hold = true;
  const refreshing = service.refresh();
  for (let i = 0; i < 5; i++) await tick();
  const saving = service.handleMessage({ type: 'lc-tutor:settings-save', params: { patch: { providers: { local: { model: 'model-b' } } } } }, OPTIONS_PAGE);
  for (let i = 0; i < 5; i++) await tick();
  release();
  await refreshing;
  assert.equal((await saving).ok, true);
  await settle(service);
  assert.equal(port.events().filter((e) => e.type === 'config').at(-1).model, 'model-b', 'the header names the model that answers');
  port.send({ type: 'message', id: 1, text: 'hi', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  assert.equal(backends.built.at(-1).model, 'model-b');
  assert.equal(backends.built.at(-1).calls.length, 1);
});

test('a model that goes quiet ends the turn as interrupted, keeps what it showed, and the next message is answered', async () => {
  const backends = recordingBackends();
  const service = createTutorService({
    storage: memoryStorage({ [SETTINGS_KEY]: LOCAL }),
    permissions: { contains: async () => true },
    extensionOrigin: ORIGIN,
    buildBackendImpl: (settings, secrets, opts) => {
      const backend = backends.impl(settings, secrets, opts);
      const plain = backend.sendMessage;
      backend.sendMessage = async (text, options) => {
        if (backend.calls.length === 0) {
          backend.calls.push({ text, options });
          options.onChunk?.('Look at the loop. ');
          throw new StallError(120000);
        }
        return plain(text, options);
      };
      return backend;
    },
  });
  await service.ready;
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  port.send({ type: 'message', id: 1, text: 'one', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  const end = port.events().filter((e) => e.type === 'turn-end').at(-1);
  assert.equal(end.interrupted, true);
  assert.equal(end.text, 'Look at the loop. ');
  assert.match(end.error, /stopped sending anything for 120 seconds/);
  port.send({ type: 'message', id: 2, text: 'two', problemSlug: 'two-sum', snapshot: { code: code1 } });
  await settle(service);
  assert.equal(port.events().filter((e) => e.type === 'turn-end').at(-1).text, 'reply 2');
});

test('on Firefox an API key is sent only with the data consent too; a local model needs only its host', () => {
  assert.equal(usesDataConsent({ getURL: () => 'moz-extension://abc/' }), true);
  assert.equal(usesDataConsent({ getURL: () => 'chrome-extension://abc/' }), false);
  assert.equal(usesDataConsent(undefined), false);
  assert.deepEqual(accessRequest('https://api.x.ai/*', 'grok', true), { origins: ['https://api.x.ai/*'], data_collection: ['authenticationInfo'] });
  assert.deepEqual(accessRequest('https://api.anthropic.com/*', 'anthropic', false), { origins: ['https://api.anthropic.com/*'] }, 'Chrome refuses the key, so it is never sent there');
  assert.deepEqual(accessRequest('http://localhost/*', 'local', true), { origins: ['http://localhost/*'] });
});

test('the worker builds no API backend on Firefox until the key consent is granted', async () => {
  const asked = [];
  const stored = { [SETTINGS_KEY]: { provider: 'anthropic', runtimes: { anthropic: 'extension' }, providers: { anthropic: {} } }, [SECRETS_KEY]: { anthropic: 'sk-ant-hidden-key-123' } };
  for (const consent of [false, true]) {
    const backends = recordingBackends();
    const service = createTutorService({
      storage: memoryStorage(stored),
      permissions: { contains: async (request) => (asked.push(request), !request.data_collection || consent) },
      dataConsent: true,
      extensionOrigin: ORIGIN,
      buildBackendImpl: backends.impl,
    });
    await service.ready;
    await settle(service);
    assert.equal(backends.built.length, consent ? 1 : 0, consent ? 'built with consent' : 'nothing built without it');
  }
  assert.ok(asked.filter((r) => r.data_collection).every((r) => r.data_collection[0] === 'authenticationInfo'));
});

test('a Firefox key saved before the consent existed is held back with a message that says only the consent is missing', async () => {
  const stored = { [SETTINGS_KEY]: { provider: 'anthropic', runtimes: { anthropic: 'extension' }, providers: { anthropic: {} } }, [SECRETS_KEY]: { anthropic: 'sk-ant-hidden-key-123' } };
  const backends = recordingBackends();
  const service = createTutorService({
    storage: memoryStorage(stored),
    // The host was allowed before 1.5.0; the consent never was.
    permissions: { contains: async (request) => !request.data_collection },
    dataConsent: true,
    extensionOrigin: ORIGIN,
    buildBackendImpl: backends.impl,
  });
  await service.ready;
  const port = fakePort();
  service.connectPort(port);
  port.send({ type: 'subscribe', after: 0 });
  port.send({ type: 'message', id: 1, text: 'hi', problemSlug: 'two-sum' });
  await settle(service);
  assert.equal(backends.built.length, 0, 'the key is not sent without the consent');
  const end = port.events().find((e) => e.type === 'turn-end');
  assert.match(end.error, /^Firefox now asks before the extension sends your API key to https:\/\/api\.anthropic\.com.*press Test connection to allow it\.$/);
});
