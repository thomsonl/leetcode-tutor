// End-to-end check of the extension's options page, running the REAL unpacked
// extension in Playwright's cached Chromium, a fresh browser (and so fresh
// extension storage) per scenario.
//
// Helper runtime: the page's calls to the relay (localhost:8135/settings/rpc)
// are answered by a scripted stand-in for the companion that uses the real
// settings.js, so the data shapes are the real ones and the assertions are
// about what the page sends and shows.
//
// Browser runtime: the page talks only to the extension's own background
// worker, which reaches stub model servers on ephemeral ports; every request
// to localhost:8135 fails as if no relay ran, so these scenarios prove the
// relay is not needed. The extension is a copy whose manifest pre-grants
// 127.0.0.1 and api.anthropic.com, since a headless browser cannot answer the
// permission prompt (a denied prompt is simulated in the page).
//
// The last scenario is live instead: a real companion.js (with a temporary
// settings file and two stub models) and the real relay it starts on a free
// port, with the page's requests to localhost:8135 sent to that port by the
// browser itself, so the relay sees the page's real extension Origin.
//
// Run with:  node extension/e2e/settings-page.e2e.mjs
// Screenshots land in $LC_E2E_SHOTS (default /tmp/lc-settings-shots).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extensionCopy, launch } from './cdp.mjs';
import {
  applyPatch,
  emptySettings,
  missingRequirement,
  publicView,
  resolveEffective,
  statusSummary,
} from '../../companion/settings.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(here, '..');
const shots = process.env.LC_E2E_SHOTS || '/tmp/lc-settings-shots';
fs.mkdirSync(shots, { recursive: true });

const SETTINGS_FILE = '/home/you/.config/leetcode-capture/settings.json';

// A scripted companion: real settings logic, canned model list and test result.
function companion({ env = {}, stored = emptySettings(), models = ['gpt-oss:20b', 'llama3.2:latest'], testResult, saveError, httpStatus, signedIn = { claude: true, chatgpt: false } } = {}) {
  let st = stored;
  // Like the companion, a test that finds no sign-in marks it until one passes.
  let attention = null;
  const view = () => ({
    settings: publicView(st, env, SETTINGS_FILE),
    active: statusSummary(resolveEffective(st, env)),
    attention,
  });
  return {
    handler: async ({ body }) => {
      if (httpStatus) return { status: httpStatus, json: { error: 'x' } };
      const ok = (result) => ({ json: { ok: true, result } });
      const fail = (message, field) => ({ json: { ok: false, error: { message, field } } });
      switch (body.method) {
        case 'get':
          return ok(view());
        case 'save': {
          if (saveError) return fail(saveError.message, saveError.field);
          try {
            const next = applyPatch(st, body.params.patch);
            const problem = missingRequirement(resolveEffective(next, env));
            if (problem) return fail(problem, 'provider');
            st = next;
            return ok({ ...view(), saved: true });
          } catch (err) {
            return fail(err.message, err.field);
          }
        }
        case 'test': {
          const result = typeof testResult === 'function' ? testResult() : testResult || { ok: true, message: 'Connected in 0.4s', reply: 'OK' };
          attention = result.signIn ? 'signin' : result.ok ? null : attention;
          return ok(result);
        }
        case 'signIn':
          return ok({ provider: body.params.provider, signedIn: signedIn[body.params.provider] ?? null });
        case 'models':
          return ok({ models });
        case 'setProfiles':
          st = applyPatch(st, { profiles: body.params.profiles });
          return ok({ ...view(), saved: true });
        default:
          return fail('unknown method');
      }
    },
  };
}

const copy = extensionCopy(extensionDir, { extraHosts: ['http://127.0.0.1/*', 'http://localhost/*', 'https://api.anthropic.com/*'] });
let browser = null;
let failures = 0;

// `mock` answers the relay; null means no relay at all (every request to it
// fails).
// `seed` is put in the extension's storage first, and the extension reloaded
// so its worker starts on it, the way an update leaves it.
async function scenario(name, mock, run, { seed } = {}) {
  // LC_E2E_ONLY=<regex> runs only the scenarios whose name matches.
  if (process.env.LC_E2E_ONLY && !new RegExp(process.env.LC_E2E_ONLY).test(name)) return;
  browser = await launch({ extensionDir: copy.dir });
  if (seed) {
    await browser.serviceWorkerEval(`chrome.storage.local.set(${JSON.stringify(seed)})`);
    await browser.reloadExtension();
  }
  const page = await browser.openPage('about:blank');
  try {
    if (mock) await page.mockFetch('http://localhost:8135/*', mock.handler);
    else await page.failFetch('http://localhost:8135/*');
    const nav = await page.send('Page.navigate', { url: `chrome-extension://${browser.extensionId}/settings.html` });
    assert.ok(!nav.errorText, nav.errorText);
    await page.waitFor(`document.readyState === 'complete'`);
    await page.waitFor(`document.getElementById('connection-text').textContent !== 'Connecting'`, { what: 'the page to finish loading' });
    await run(page, mock);
    assert.deepEqual(page.console.filter((l) => /error|exception/i.test(l)), [], 'console errors');
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL  ${name}\n      ${err.stack.split("\n").slice(0, 14).join('\n      ')}`);
    await page.screenshot(path.join(shots, `FAIL-${name.replace(/\W+/g, '-')}.png`)).catch(() => {});
  } finally {
    page.close();
    await browser.close();
  }
}

// "Saving..." is shown while a request is in flight; a result replaces it.
const SAVE_DONE = `(() => { const r = document.getElementById('save-result'); return r.dataset.saved === 'yes' || r.textContent.length > 0; })()`;
const text = (page, selector) => page.eval(`(document.querySelector(${JSON.stringify(selector)}) || {}).textContent || ''`);
const profileRows = (page) => page.eval(`[...document.querySelectorAll('#profiles .profile')].map((r) => ({
  id: r.dataset.id,
  name: r.querySelector('.profile-name') ? r.querySelector('.profile-name').textContent : null,
  meta: r.querySelector('.profile-meta') ? r.querySelector('.profile-meta').textContent : null,
  isDefault: r.hasAttribute('data-default'),
}))`);
// Models are chosen in the add row (the local one is a dropdown; a name the
// list lacks goes through "Other"): adding makes the model the default.
const pickLocalModel = (page, name) => useProvider(page, 'local', name);
const value = (page, selector) => page.eval(`document.querySelector(${JSON.stringify(selector)}).value`);
const lastCall = (page, method) => [...page.mockedRequests].reverse().find((r) => r.body && r.body.method === method);
// Settings save themselves. A student edits a field and leaves it, which is
// the browser's "change" event; a test that set a value from a script sends
// that event itself.
const leave = (page, selector) => page.eval(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new Event('change', { bubbles: true }))`);
const SAVED = `document.getElementById('save-result').dataset.saved === 'yes'`;
// The page's own save is what runs; this waits for its answer.
const savedCalls = (page, method) => page.mockedRequests.filter((r) => r.body && r.body.method === method).length;
// Picks a provider the way a student now does: adds a model for it, which
// becomes the default and shows that provider's settings.
const openAdd = async (page) => {
  if (await page.eval(`!document.getElementById('add-provider')`)) await page.click('#add-toggle');
};
// The add row starts on a subscription; a local model's fields show once its type is chosen.
const startLocal = async (page) => {
  await openAdd(page);
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = 'local'; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
};
// With no Refresh button, the add row's model list is read when Local is chosen or its server address changes.
const listLocalModels = async (page) => {
  await page.eval(`document.getElementById('local-baseUrl').dispatchEvent(new Event('change', { bubbles: true }))`);
  await page.waitFor(`document.getElementById('add-model') && document.getElementById('add-model').tagName === 'SELECT' && document.getElementById('add-model').options.length > 2`, { what: 'the local models', timeout: 20000 });
};
const useProvider = async (page, provider, model = '', apiKey = '') => {
  await openAdd(page);
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = ((v) => ['anthropic', 'openai', 'gemini', 'grok'].includes(v) ? 'api' : v === 'local' ? 'local' : 'subscription')(${JSON.stringify(provider)}); t.dispatchEvent(new Event('change', { bubbles: true })); const s = document.getElementById('add-provider'); s.value = ${JSON.stringify(provider)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  // The one "API key" entry: a pasted key says which provider it is for.
  if (['anthropic', 'openai'].includes(provider)) {
    await page.type('#add-apikey', apiKey || (provider === 'anthropic' ? 'sk-ant-e2e-0000000000000000' : 'sk-e2e0000000000000000000'));
  }
  if (model) {
    // A dropdown without that name takes it through "Other".
    await page.eval(`(() => {
      const s = document.getElementById('add-model');
      if (s.tagName === 'SELECT') {
        s.value = [...s.options].some((o) => o.value === ${JSON.stringify(model)}) ? ${JSON.stringify(model)} : '__other__';
        s.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (document.getElementById('add-model').tagName === 'INPUT') document.getElementById('add-model').value = ${JSON.stringify(model)};
    })()`);
  }
  await page.click('#add-profile-button');
};
// A real mouse click (press and release at the element's middle), so focus
// moves and blur fires as for a user; page.click only calls click().
const mouseClick = async (page, selector) => {
  const c = await page.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', { type, x: c.x, y: c.y, button: 'left', clickCount: 1 });
  }
};
// Waits in the test process (for what the page sent to the scripted helper).
const until = async (check, what, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
};
// The selected provider: its row's meta starts with its name, and with no
// row yet the header says the helper is working with no model saved.
const selectedProvider = (page) => page.eval(`(() => { const meta = document.querySelector('#profiles .profile[data-default] .profile-meta'); return meta ? meta.textContent.split(' · ')[0] : document.getElementById('connection-text').textContent.replace(/^[^:]*: /, '').split(',')[0]; })()`);

await scenario('browser runtime, first run: choosing a subscription provider to add hides Test connection, while the Local server group in Advanced is always there', null, async (page) => {
  await page.eval(`(() => { if (!document.getElementById('add-provider')) document.getElementById('add-toggle').click(); })()`);
  await page.waitFor(`document.getElementById('add-provider')`, { what: 'the add form' });
  const pick = (provider) => page.eval(`(() => { const t = document.getElementById('add-type'); t.value = ((v) => ['anthropic', 'openai', 'gemini', 'grok'].includes(v) ? 'api' : v === 'local' ? 'local' : 'subscription')(${JSON.stringify(provider)}); t.dispatchEvent(new Event('change', { bubbles: true })); const s = document.getElementById('add-provider'); s.value = ${JSON.stringify(provider)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const fieldsShown = () => page.eval(`({ url: Boolean(document.getElementById('local-baseUrl')), ctx: Boolean(document.getElementById('local-contextTokens')), key: Boolean(document.getElementById('local-apiKey')), test: !document.getElementById('test').closest('.actions').hidden })`);
  await pick('local');
  assert.deepEqual(await fieldsShown(), { url: true, ctx: true, key: true, test: true }, 'the local model keeps its fields and its test');
  await pick('claude');
  assert.deepEqual(await fieldsShown(), { url: true, ctx: true, key: true, test: false }, 'a subscription needs no test, and the Local server group stays in Advanced');
  await pick('chatgpt');
  assert.deepEqual(await fieldsShown(), { url: true, ctx: true, key: true, test: false });
  await pick('local');
  assert.deepEqual(await fieldsShown(), { url: true, ctx: true, key: true, test: true }, 'and the test comes back for a local model');
});

await scenario('first run shows the historic default (Claude subscription) and the running provider', companion(), async (page) => {
  assert.equal(await page.eval(`document.getElementById('add-type').value + ':' + document.getElementById('add-provider').value`), 'subscription:claude', 'the add row starts on the historic default');
  // The page carries the store name (the manifest's), in its heading and tab title.
  assert.equal(await text(page, 'h1'), "MyLeet");
  assert.equal(await page.eval('document.title'), "MyLeet: Settings");
  // Nothing is saved anywhere: the companion runs its built-in default, which
  // the form starts on, but the header must not call it a saved choice.
  assert.equal(await text(page, '#connection-text'), 'Helper working, no model saved');
  assert.equal(await page.eval(`document.getElementById('connection').getAttribute('data-state')`), 'warn', 'the header light is amber');
  assert.equal(await page.eval(`document.getElementById('connection').hasAttribute('data-ok')`), false);
  assert.equal(await page.eval(`document.querySelectorAll('#providers .provider').length`), 1, 'only the selected model\'s settings are drawn');
  assert.equal(await page.eval(`document.getElementById('save')`), null, 'there is no Save button');
  assert.equal(await page.eval(`document.getElementById('models-section')`), null, 'and no second card for the Tutor tab models');
  assert.equal(await page.eval(`getComputedStyle(document.querySelector('.savebar')).display`), 'none', 'the status bar is not there while it has nothing to say');
  assert.equal(await page.eval(`document.getElementById('foot')`), null, 'no "Stored in" line');
  await page.screenshot(path.join(shots, 'first-run-dark.png'), { scheme: 'dark' });
  await page.screenshot(path.join(shots, 'first-run-light.png'), { scheme: 'light' });
});

const localStored = applyPatch(emptySettings(), { provider: 'local', providers: { local: { model: 'gpt-oss:20b' } }, options: { vaultAutoSummary: true } });
await scenario('a saved local model fills the form, and "Find models" suggests what the server has', companion({ stored: localStored }), async (page) => {
  assert.deepEqual((await profileRows(page)).map((r) => r.name), ['gpt-oss:20b']);
  assert.equal(await page.eval(`document.getElementById('local-model')`), null, 'the card has no second model picker');
  assert.equal(await value(page, '#local-baseUrl'), 'http://localhost:11434/v1');
  assert.equal(await value(page, '#local-contextTokens'), '8192');
  assert.equal(await page.eval(`document.getElementById('vaultAutoSummary')`), null, 'the Obsidian option is left out for now');
  await startLocal(page);
  await listLocalModels(page);
  assert.equal(await page.eval(`document.getElementById('add-model').tagName`), 'SELECT', 'the add row offers a dropdown of the server\'s models');
  assert.equal(await page.eval(`[...document.getElementById('add-model').options].some((o) => o.value === '__other__')`), true);
  const sent = lastCall(page, 'models').body.params;
  assert.deepEqual([sent.provider, sent.baseUrl], ['local', 'http://localhost:11434/v1']);
  await page.screenshot(path.join(shots, 'local-dark.png'), { scheme: 'dark' });
  await page.screenshot(path.join(shots, 'local-light.png'), { scheme: 'light' });
});

await scenario('typing an API key tests and saves it, sends only the chosen provider, and never shows it back', companion({ stored: applyPatch(emptySettings(), { provider: 'anthropic' }) }), async (page) => {
  const secret = 'sk-ant-TYPED-SECRET-1234567890';
  // A setup that already runs through the helper stays on it; a change saves the form.
  await leave(page, '#autoClearContext');
  await page.waitFor(`/Enter the Claude API key/.test(document.getElementById('save-result').textContent)`, { what: 'the note that the key is missing' });
  assert.equal(savedCalls(page, 'save'), 0, 'nothing is saved before the key is there');
  await page.type('#anthropic-apiKey', secret);
  assert.equal(await page.eval(`document.getElementById('anthropic-apiKey').type`), 'password');
  await page.click('#test');
  await page.waitFor(`document.getElementById('test-result').textContent.includes('Connected')`, { what: 'the test result' });
  const tested = lastCall(page, 'test').body.params.patch;
  assert.equal(tested.provider, 'anthropic');
  assert.equal(tested.providers.anthropic.apiKey, secret);
  assert.deepEqual(Object.keys(tested.providers), ['anthropic'], 'only the selected provider is sent');
  await leave(page, '#anthropic-apiKey');
  await page.waitFor(SAVED, { what: 'save confirmation' });
  assert.match(await text(page, '#connection-text'), /Tutor running: Claude API key/);
  // After saving, the page knows a key exists but is never given it.
  assert.match(await text(page, '#anthropic-apiKey') + (await page.eval(`document.getElementById('providers').textContent`)), /A key is saved/);
  assert.equal(await page.eval(`document.documentElement.outerHTML.includes(${JSON.stringify(secret)})`), false, 'the key is not in the page');
  assert.equal(await page.eval(`document.getElementById('anthropic-apiKey')`), null, 'the key box is replaced by the saved-key line');
  // The extension only remembers that this provider runs through the helper.
  const stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
  assert.deepEqual([stored.tutorSettings.provider, stored.tutorSettings.runtimes.anthropic], ['anthropic', 'helper']);
  assert.equal(JSON.stringify(stored).includes(secret), false, 'a helper key is never stored in the extension');
  await page.screenshot(path.join(shots, 'anthropic-saved-dark.png'), { scheme: 'dark' });
});

await scenario('a saved key can be replaced or removed; an environment key is shown but not editable', companion({
  stored: applyPatch(emptySettings(), { provider: 'anthropic', providers: { anthropic: { apiKey: 'sk-ant-saved-key-9999' } } }),
}), async (page) => {
  assert.match(await text(page, '#providers'), /A key is saved/);
  // Removing saves at once; the helper here refuses a provider with no key,
  // and the removal is still what was sent.
  await page.eval(`[...document.querySelectorAll('.linkbtn')].find((b) => b.textContent === 'Remove').click()`);
  await page.waitFor(`document.getElementById('save-result').textContent.startsWith('Not saved')`, { what: 'the refusal' });
  assert.equal(lastCall(page, 'save').body.params.patch.providers.anthropic.apiKey, null, 'a removal is sent as null');
});

await scenario('an API key from the environment is reported with its source and offers no Replace/Remove', companion({
  stored: applyPatch(emptySettings(), { provider: 'openai' }),
  env: { OPENAI_API_KEY: 'sk-env-key-abcdef' },
}), async (page) => {
  assert.match(await text(page, '#providers'), /Using OPENAI_API_KEY from your environment/);
  assert.equal(await page.eval(`[...document.querySelectorAll('.linkbtn')].length`), 0);
  assert.equal(await page.eval(`document.documentElement.outerHTML.includes('sk-env-key-abcdef')`), false);
});

await scenario('environment variables lock their fields and are never sent back as edits', companion({
  stored: applyPatch(emptySettings(), { providers: { local: { model: 'saved-model' } } }),
  env: { COMPANION_BACKEND: 'local', COMPANION_MODEL: 'env-model', VAULT_AUTO_SUMMARY: '1' },
}), async (page) => {
  assert.equal(await page.eval(`document.getElementById('local-model')`), null, 'no model picker in the card');
  assert.match(await text(page, '#local-server'), /Set by COMPANION_MODEL in your environment/);
  assert.equal(await page.eval(`document.getElementById('helper-card').hidden`), false, 'an existing helper setup stays on the helper');
  // The locked option is not editable, so the change that saves is another field's.
  await page.type('#local-contextTokens', '16384');
  await leave(page, '#local-contextTokens');
  await page.waitFor(SAVE_DONE);
  const patch = lastCall(page, 'save').body.params.patch;
  assert.equal(patch.provider, undefined, 'a locked provider is not sent');
  assert.equal('model' in patch.providers.local, false, 'a locked model is not sent');
  assert.equal('vaultAutoSummary' in patch.options, false, 'the left-out option is not sent');
  await page.screenshot(path.join(shots, 'locked-dark.png'), { scheme: 'dark' });
});

await scenario('Advanced has the progress bar colors choice: by difficulty by default, saved at once in storage, and not a tutor setting', companion(), async (page) => {
  assert.equal(await page.eval(`document.getElementById('progressBarByDifficulty').checked`), true, 'by difficulty is the default');
  const before = savedCalls(page, 'save');
  await page.click('#progressBarByDifficulty');
  for (let i = 0; i < 30 && (await browser.serviceWorkerEval(`chrome.storage.local.get('progressBarStyle')`)).progressBarStyle !== 'green'; i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.equal((await browser.serviceWorkerEval(`chrome.storage.local.get('progressBarStyle')`)).progressBarStyle, 'green');
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(savedCalls(page, 'save'), before, 'the tutor settings were not saved for it');
  await page.click('#progressBarByDifficulty');
  for (let i = 0; i < 30 && (await browser.serviceWorkerEval(`chrome.storage.local.get('progressBarStyle')`)).progressBarStyle !== 'difficulty'; i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.equal((await browser.serviceWorkerEval(`chrome.storage.local.get('progressBarStyle')`)).progressBarStyle, 'difficulty');
});

await scenario('a refused save shows the reason, marks the offending field and leaves focus alone', companion({ stored: applyPatch(emptySettings(), { provider: 'local', providers: { local: { model: 'qwen3:8b' } } }), saveError: { message: 'model can\'t be empty', field: 'model' } }), async (page) => {
  await leave(page, '#autoClearContext');
  await page.waitFor(`document.getElementById('save-result').textContent.startsWith('Not saved')`);
  assert.equal(await text(page, '#save-result'), 'Not saved. Model can\'t be empty');
  assert.equal(await page.eval(`document.getElementById('save-result').getAttribute('data-kind')`), 'error');
  assert.equal(await page.eval(`document.querySelector('#profiles input[type=radio]:checked').getAttribute('aria-invalid')`), 'true', 'the selected model is marked');
  assert.notEqual(await page.eval(`(document.activeElement || {}).type`), 'radio', 'focus is not pulled away from what is being typed');
});

await scenario('a refused save names the setting the way the page labels it, with grouped numbers', companion({ stored: applyPatch(emptySettings(), { provider: 'local', providers: { local: { model: 'qwen3:8b' } } }), saveError: { message: 'contextTokens must be a whole number between 1024 and 2000000', field: 'contextTokens' } }), async (page) => {
  await leave(page, '#autoClearContext');
  await page.waitFor(`document.getElementById('save-result').textContent.startsWith('Not saved')`);
  assert.equal(await text(page, '#save-result'), 'Not saved. Context window (tokens) must be a whole number between 1,024 and 2,000,000');
});

await scenario('browser runtime: a server address without http:// is refused under its label, Server URL', null, async (page) => {
  await startLocal(page);
  await page.type('#local-baseUrl', 'ftp://localhost:11434/v1');
  await pickLocalModel(page, 'llama3.2');
  await page.waitFor(`document.getElementById('save-result').textContent.startsWith('Not saved')`, { what: 'the refusal' });
  assert.equal(await text(page, '#save-result'), 'Not saved. Server URL must start with http:// or https://');
});

await scenario('a failing connection test is reported as an error, not as success', companion({ testResult: { ok: false, message: 'ChatGPT sign-in: not logged in. Run "codex login".' } }), async (page) => {
  await useProvider(page, 'chatgpt');
  assert.doesNotMatch(await text(page, '#providers'), /Experimental/);
  await page.click('#test');
  await page.waitFor(`document.getElementById('test-result').textContent.includes('codex login')`);
  assert.equal(await page.eval(`document.getElementById('test-result').getAttribute('data-kind')`), 'error');
});

{
  const SIGN_IN = 'Claude Code is not signed in. In a terminal, run claude and type /login, then press Test connection again.';
  let signedIn = false;
  await scenario('not signed in to Claude: Test connection says how to sign in, the header turns amber until a test passes', companion({
    stored: applyPatch(emptySettings(), { provider: 'claude' }),
    testResult: () => (signedIn ? { ok: true, message: 'Connected in 2.1s', reply: 'OK' } : { ok: false, signIn: true, message: SIGN_IN }),
  }), async (page) => {
    // The light at the top of the card reports the sign-in the helper's CLI has.
    await page.waitFor(`document.getElementById('signin-text').textContent === 'Signed in'`, { what: 'the sign-in light' });
    assert.match(await text(page, '#connection-text'), /^Tutor running: Claude subscription/);
    await page.click('#test');
    await page.waitFor(`document.getElementById('test-result').textContent.includes('/login')`);
    assert.equal(await text(page, '#test-result'), SIGN_IN);
    await page.waitFor(`document.getElementById('connection-text').textContent.startsWith('Sign-in needed')`, { what: 'the amber header' });
    const head = await page.eval(`(() => { const c = document.getElementById('connection'); return { state: c.getAttribute('data-state'), green: c.hasAttribute('data-ok'), dot: getComputedStyle(c.querySelector('.dot')).backgroundColor }; })()`);
    assert.deepEqual(head, { state: 'warn', green: false, dot: 'rgb(255, 161, 22)' });
    await page.screenshot(path.join(shots, 'sign-in-needed.png'), { scheme: 'dark', width: 900, height: 700 });
    signedIn = true;
    await page.click('#test');
    await page.waitFor(`document.getElementById('test-result').textContent.startsWith('Connected')`);
    await page.waitFor(`document.getElementById('connection-text').textContent.startsWith('Tutor running')`, { what: 'the header to turn green again' });
  });
}

await scenario('layout: Test connection keeps its width beside a long message, and the status bar hides what scrolls under it', null, async (page) => {
  await useProvider(page, 'claude');
  await page.waitFor(`!document.getElementById('helper-card').hidden`, { what: 'the Helper section' });
  await page.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
  const size = () => page.eval(`(() => { const r = document.getElementById('test').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  const before = await size();
  await page.eval(`document.getElementById('test-result').textContent = 'Claude Code is not signed in. In a terminal, run claude and type /login, then press Test connection again.'`);
  const after = await size();
  assert.deepEqual(after, before, 'the button kept its one-line size');
  assert.equal(after.h, 32);
  // The status bar at the foot is there only while it has a message; with
  // one, it floats over what scrolls under it (nothing shows through).
  await page.eval(`(() => { const r = document.getElementById('save-result'); r.textContent = 'Not saved. The Claude API key was refused.'; r.setAttribute('data-kind', 'error'); })()`);
  assert.notEqual(await page.eval(`getComputedStyle(document.querySelector('.savebar')).display`), 'none', 'the bar shows with a message');
  await page.eval(`(() => { const r = document.getElementById('test').getBoundingClientRect(); window.scrollBy(0, r.top + r.height / 2 - (innerHeight - 28)); })()`);
  const bg = await page.eval(`getComputedStyle(document.querySelector('.savebar')).backgroundColor`);
  assert.doesNotMatch(bg, /rgba\(.*, 0\)|transparent/, bg);
  await page.screenshot(path.join(shots, 'status-bar-over-helper.png'), { scheme: 'dark', width: 900, height: 700 });
});

await scenario('behavior options round-trip', companion(), async (page) => {
  await page.eval(`document.getElementById('autoClearContext').click()`);
  await page.type('#localMaxHistoryTurns', '3');
  await leave(page, '#localMaxHistoryTurns');
  await until(() => lastCall(page, 'save') && lastCall(page, 'save').body.params.patch.options.localMaxHistoryTurns === 3, 'the saves');
  await page.waitFor(SAVED);
  const options = lastCall(page, 'save').body.params.patch.options;
  assert.deepEqual(options, { autoClearContext: false, localMaxHistoryTurns: 3 });
  assert.equal(await page.eval(`document.getElementById('autoClearContext').checked`), false);
});

// The real helper answers after the page has drawn itself once, with nothing
// from it yet. That first draw's placeholder must not stick: found in a real
// 1.4.0 to 1.5.0 update, where Settings showed 6 for a saved 10 and the next
// save of any other setting wrote 6 back.
const answersLate = (mock, ms) => ({
  handler: async (request) => {
    if (request.body && request.body.method === 'get') await new Promise((r) => setTimeout(r, ms));
    return mock.handler(request);
  },
});
const lateStored = applyPatch(emptySettings(), {
  provider: 'claude',
  providers: { local: { model: 'gpt-oss:20b', contextTokens: 16384 } },
  options: { autoClearContext: false, localMaxHistoryTurns: 10 },
  profiles: [
    { id: 'local-1a2b3c4d', provider: 'local', model: 'gpt-oss:20b', label: 'Gemma local' },
    { id: 'claude-1a2b3c4d', provider: 'claude', model: null, label: 'My Claude' },
  ],
  activeProfile: 'claude-1a2b3c4d',
});
// The browser's own record, as a 1.4.0 student who runs a local model through
// the helper has it: the same models, and options the helper has since moved past.
const lateExtension = {
  tutorSettings: {
    version: 2,
    provider: 'claude',
    runtimes: { local: 'helper', anthropic: 'extension', openai: 'extension' },
    providers: { local: { baseUrl: 'http://localhost:11434/v1', model: 'gpt-oss:20b', contextTokens: 8192 }, anthropic: { model: null }, openai: { model: null, baseUrl: 'https://api.openai.com/v1' } },
    options: { autoClearContext: true, localMaxHistoryTurns: 6 },
    profiles: lateStored.profiles,
    activeProfile: 'claude-1a2b3c4d',
  },
};
const HELPER_ANSWERED = `document.getElementById('connection-text').textContent.includes('Claude subscription')`;
await scenario('a helper that answers late still shows its saved local server settings, and another save keeps them', answersLate(companion({ stored: lateStored }), 1500), async (page) => {
  await page.waitFor(HELPER_ANSWERED, { what: 'the helper\'s answer' });
  assert.equal(await value(page, '#local-contextTokens'), '16384', 'the helper\'s context window');
  assert.equal(await value(page, '#localMaxHistoryTurns'), '10', 'the saved number, not the placeholder');
  await page.eval(`document.getElementById('autoClearContext').click()`);
  await until(() => lastCall(page, 'save'), 'the toggle saved');
  await page.waitFor(SAVED, { what: 'the toggle saved' });
  assert.deepEqual(lastCall(page, 'save').body.params.patch.options, { autoClearContext: true, localMaxHistoryTurns: 10 }, 'the other save leaves the number alone');
  // A number the student types before the helper answers is still theirs after it does.
  await page.send('Page.navigate', { url: `chrome-extension://${browser.extensionId}/settings.html` });
  await page.waitFor(`document.getElementById('localMaxHistoryTurns') !== null && !${HELPER_ANSWERED}`, { what: 'the first draw again' });
  await page.eval(`(() => { const el = document.getElementById('localMaxHistoryTurns'); el.value = '7'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.waitFor(HELPER_ANSWERED, { what: 'the helper\'s answer' });
  assert.equal(await value(page, '#localMaxHistoryTurns'), '7', 'the typed number is kept');
}, { seed: lateExtension });

await scenario('settings save by themselves: a toggle saves at once, a field when it is left, and nothing else changes the note', companion(), async (page) => {
  const result = () => page.eval(`({ text: document.getElementById('save-result').textContent, kind: document.getElementById('save-result').getAttribute('data-kind') })`);
  assert.deepEqual(await result(), { text: '', kind: null }, 'nothing to say on a fresh page');
  assert.equal(savedCalls(page, 'save'), 0, 'opening the page saves nothing');
  // A toggle in Advanced.
  await page.eval(`document.getElementById('autoClearContext').click()`);
  await page.waitFor(SAVED, { what: 'the toggle saved' });
  assert.equal(lastCall(page, 'save').body.params.patch.options.autoClearContext, false);
  // Typing alone saves nothing yet; leaving the field does.
  const before = savedCalls(page, 'save');
  await page.type('#localMaxHistoryTurns', '4');
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(savedCalls(page, 'save'), before, 'typing alone does not save');
  await leave(page, '#localMaxHistoryTurns');
  await until(() => savedCalls(page, 'save') === before + 1, 'the field saved');
  assert.equal(lastCall(page, 'save').body.params.patch.options.localMaxHistoryTurns, 4);
  // Setting up the helper saves nothing and keeps the note.
  await page.waitFor(SAVED);
  const settled = savedCalls(page, 'save');
  await page.eval(`document.getElementById('helper-card').dispatchEvent(new Event('change', { bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(savedCalls(page, 'save'), settled);
  assert.deepEqual(await result(), { text: '', kind: null }, 'a finished save is not announced');
  // A reload starts with no note.
  await page.send('Page.reload');
  await page.waitFor(`document.readyState === 'complete' && document.getElementById('connection-text').textContent !== 'Connecting'`, { what: 'the reloaded page' });
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(await result(), { text: '', kind: null });
  // An error is not hidden by the next edit.
  await page.eval(`(() => { const r = document.getElementById('save-result'); r.textContent = 'The helper refused it.'; r.setAttribute('data-kind', 'error'); })()`);
  await page.type('#localMaxHistoryTurns', '5');
  assert.deepEqual(await result(), { text: 'The helper refused it.', kind: 'error' });
});

await scenario('two quick changes are saved one after the other, and the last one wins', companion(), async (page) => {
  await page.eval(`document.getElementById('autoClearContext').click()`);
  await page.type('#localMaxHistoryTurns', '7');
  await leave(page, '#localMaxHistoryTurns');
  await until(() => lastCall(page, 'save') && lastCall(page, 'save').body.params.patch.options.localMaxHistoryTurns === 7, 'the last change');
  await page.waitFor(SAVED);
  assert.equal(await page.eval(`document.getElementById('autoClearContext').checked`), false, 'the earlier toggle is still what was chosen');
  assert.equal(await page.eval(`document.getElementById('localMaxHistoryTurns').value`), '7', 'and the typed number is kept');
});

for (const [status, pattern, kind] of [
  [503, /The helper isn't answering/, 'tutor not running'],
  [404, /older version without settings support/, 'old relay'],
]) {
  await scenario(`offline: ${kind}`, companion({ httpStatus: status }), async (page) => {
  await startLocal(page);
    // With no helper, a fresh page starts on a local model in the browser,
    // which needs no helper: nothing is disabled and no warning shows.
    assert.equal(await page.eval(`Boolean(document.getElementById('local-baseUrl'))`), true, 'the Local model fields are shown');
    assert.equal(await page.eval(`document.getElementById('offline').hidden`), true);
    assert.equal(await page.eval(`document.getElementById('form').hasAttribute('data-disabled')`), false);
    await useProvider(page, 'claude');
    assert.match(await text(page, '#offline'), pattern);
    assert.equal(await page.eval(`document.getElementById('form').hasAttribute('data-disabled')`), true);
    assert.equal(savedCalls(page, 'save'), 0, 'nothing is saved while the helper is not there');
    await page.screenshot(path.join(shots, `offline-${status}-dark.png`), { scheme: 'dark' });
  });
}

await scenario('the Helper card asks the worker as the page opens, not after the 5 s check', null, async (page) => {
  await page.send('Page.reload');
  await page.waitFor(`document.readyState === 'complete' && !!document.getElementById('helper-body')`, { what: 'the page again' });
  const opened = Date.now();
  await page.waitFor(`!/Looking for the helper/.test(document.getElementById('helper-body').textContent) && document.getElementById('helper-body').textContent.length > 0`, { what: 'the helper answer', timeout: 2500 });
  assert.ok(Date.now() - opened < 2500);
  assert.notEqual(await text(page, '#helper-state-text'), 'Checking');
});

await scenario('a helper started from a terminal, with no browser registration, shows as running, not Not installed', companion({ stored: applyPatch(emptySettings(), { provider: 'claude' }) }), async (page) => {
  // The worker reports what a browser without the helper registered says;
  // the relay (mocked) answers, as one started by hand does.
  await page.eval(`(() => {
    const real = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.connectNative = () => ({ error: { message: 'Specified native messaging host not found.' }, onMessage: { addListener() {} }, onDisconnect: { addListener(fn) { setTimeout(fn, 10); } }, postMessage() {}, disconnect() {} });
    chrome.runtime.sendMessage = (message, ...rest) => /^lc-tutor:helper-(status|retry)$/.test(message && message.type) ? Promise.resolve({ permission: true, nativeApi: true, state: 'not-installed' }) : real(message, ...rest);
  })()`);
  await page.waitFor(`document.getElementById('helper-state-text').textContent === 'Running (started by hand)'`, { what: 'the hand-started label', timeout: 8000 });
  assert.equal(await page.eval(`document.getElementById('helper-state').hasAttribute('data-ok')`), true, 'a green light');
  assert.match(await text(page, '#connection-text'), /^Tutor running: Claude subscription/);
  assert.match(await text(page, '#helper-body'), /^The extension can't start it by itself yet\. To let it, run this in a terminal, then press Check again:/);
  assert.equal(await text(page, '#helper-error'), '', 'no error under the card');
  await page.screenshot(path.join(shots, 'helper-started-by-hand-dark.png'), { scheme: 'dark' });
});

await scenario('no helper at all: a subscription points to the Helper section, the form waits for it, and another model can still be picked', null, async (page) => {
  await useProvider(page, 'claude');
  await page.waitFor(`!document.getElementById('offline').hidden`, { what: 'the helper note' });
  const note = await text(page, '#offline');
  assert.match(note, /^Claude subscription needs the helper app\. Set it up in the Helper section below\./);
  // No terminal command to start the tutor is ever mentioned.
  assert.equal(await page.eval(`document.querySelectorAll('#offline .aside, #offline code').length`), 0);
  assert.doesNotMatch(note, /localhost:8135|companion\.js|leetcode`|terminal/);
  assert.equal(await page.eval(`document.getElementById('form').hasAttribute('data-disabled')`), true);
  assert.equal(await page.eval(`document.getElementById('wait-note').hidden`), false);
  assert.match(await text(page, '#wait-note'), /^Waiting for the helper app/);
  await page.eval(`document.getElementById('wait-note').scrollIntoView({ block: 'end' })`);
  await page.screenshot(path.join(shots, 'helper-missing-dark.png'), { scheme: 'dark' });
  await page.screenshot(path.join(shots, 'helper-missing-light.png'), { scheme: 'light' });
  // Add a local model (the list's controls stay live while the helper is
  // missing) and choose it with a real mouse click, not a scripted one.
  const claudeRow = await page.eval(`document.querySelector('#profiles .profile[data-default]').dataset.id`);
  await useProvider(page, 'local', 'qwen3:8b');
  await page.waitFor(`document.querySelectorAll('#profiles .profile').length === 2`, { what: 'the two models' });
  const localId = await page.eval(`[...document.querySelectorAll('#profiles .profile')].find((r) => r.dataset.id !== ${JSON.stringify(claudeRow)}).dataset.id`);
  await page.eval(`document.getElementById('profile-${claudeRow}-radio').click()`);
  await page.waitFor(`document.getElementById('form').hasAttribute('data-disabled')`, { what: 'the claude model back' });
  await mouseClick(page, `#profile-${localId}-radio`);
  await page.waitFor(`document.getElementById('profile-${localId}-radio').checked`, { what: 'the local model chosen by a click' });
  assert.equal(await page.eval(`document.getElementById('form').hasAttribute('data-disabled')`), false);
  assert.equal(await page.eval(`document.getElementById('wait-note').hidden`), true);
  assert.equal(await page.eval(`document.getElementById('offline').hidden`), true);
});

// ---- browser runtime: the worker runs the tutor, no relay ---------------------

// An OpenAI-compatible stub (Ollama-style /api/tags too) on an ephemeral port.
// `status` makes chat requests fail with that HTTP status.
function stubServer({ status = 200 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, origin: req.headers.origin, body: body ? JSON.parse(body) : null });
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return void res.end(JSON.stringify({ models: [{ name: 'qwen3:8b' }, { name: 'gemma4:26b' }] }));
      }
      if (!/\/chat\/completions$/.test(req.url)) return void res.writeHead(404).end();
      if (status !== 200) return void res.writeHead(status, { 'Content-Type': 'text/plain' }).end('Forbidden');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

{
  const model = await stubServer();
  await scenario('browser runtime: with no helper, a local model is set up, tested and saved without the relay', null, async (page) => {
  await startLocal(page);
    assert.equal(await page.eval(`Boolean(document.getElementById('local-baseUrl'))`), true, 'the Local model fields are shown');
    assert.equal(await page.eval(`document.getElementById('helper-card').hidden`), false, 'the Helper card is always there');
    assert.equal(await text(page, '#connection-text'), 'Helper not set up');
    assert.equal(await page.eval(`document.getElementById('offline').hidden`), true, 'no helper warning');
    assert.match(await text(page, '#local-server'), /OLLAMA_ORIGINS=chrome-extension:\/\//);
    await page.type('#local-baseUrl', model.url);
  await listLocalModels(page);
    await pickLocalModel(page, 'qwen3:8b');
    await page.click('#test');
    await page.waitFor(`document.getElementById('test-result').textContent.includes('Connected')`, { what: 'the connection test', timeout: 20000 });
    assert.equal(await page.eval(`document.getElementById('test-result').getAttribute('data-kind')`), 'ok');
    const chat = model.requests.find((r) => /chat\/completions$/.test(r.url));
    assert.equal(chat.body.model, 'qwen3:8b');
    assert.match(chat.origin, /^chrome-extension:\/\//, 'the worker itself made the request');
    // Choosing the model saved it, with no button to press.
    await page.waitFor(SAVED, { what: 'the save', timeout: 20000 });
    assert.equal(await text(page, '#save-result'), '', 'a finished save is not announced');
    assert.equal(await text(page, '#connection-text'), 'Tutor running in the browser: Local model, qwen3:8b');
    const stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
    assert.deepEqual([stored.tutorSettings.provider, stored.tutorSettings.runtimes.local, stored.tutorSettings.providers.local.model], ['local', 'extension', 'qwen3:8b']);
    assert.ok(page.failedRequests.length > 0, 'the page did look for a helper');
    assert.ok(page.failedRequests.every((r) => /\/settings\/rpc$/.test(r.url)), 'and only asked it for settings');
    await page.screenshot(path.join(shots, 'browser-local-dark.png'), { scheme: 'dark' });
    await page.screenshot(path.join(shots, 'browser-local-light.png'), { scheme: 'light' });
    // In Interviewer mode the header names the interviewer, as the panel does.
    assert.equal((await page.eval(`chrome.runtime.sendMessage({ type: 'lc-tutor:settings-save', params: { patch: { mode: 'interviewer' } } })`)).ok, true);
    await page.send('Page.reload');
    await page.waitFor(`document.getElementById('connection-text').textContent === 'Interviewer running in the browser: Local model, qwen3:8b'`, { what: 'the header in Interviewer mode' });
    await page.screenshot(path.join(shots, 'browser-local-interviewer-dark.png'), { scheme: 'dark' });
  });

  await scenario('removing the last model clears the setup, and it stays cleared after a reload', null, async (page) => {
    await startLocal(page);
    await page.type('#local-baseUrl', model.url);
    await listLocalModels(page);
    await pickLocalModel(page, 'qwen3:8b');
    await page.waitFor(SAVED, { what: 'the save', timeout: 20000 });
    const rows = await profileRows(page);
    assert.equal(rows.length, 1);
    await page.click(`#profile-${rows[0].id}-remove`);
    await page.waitFor(`document.getElementById('save-result').dataset.saved === 'yes'`, { what: 'the removal to be saved', timeout: 20000 });
    assert.equal((await profileRows(page)).length, 0, 'the row is gone and stays gone');
    const stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
    assert.equal(stored.tutorSettings.provider, null);
    assert.deepEqual(stored.tutorSettings.profiles, []);
    assert.equal(await page.eval(`Boolean(document.getElementById('add-provider'))`), true, 'the add row is open again');
    await page.send('Page.reload');
    await page.waitFor(`document.getElementById('connection-text').textContent === 'Helper not set up'`, { what: 'the reload' });
    assert.equal((await profileRows(page)).length, 0, 'still no model after a reload');
  });
  model.server.close();
}

await scenario('browser runtime, first run: choosing API key in the add form detects Claude from the key and offers its models, and a pasted key picks the provider and saves that model', null, async (page) => {
  await page.eval(`(() => { if (!document.getElementById('add-provider')) document.getElementById('add-toggle').click(); })()`);
  await page.waitFor(`document.getElementById('add-provider')`, { what: 'the add form' });
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = 'api'; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.waitFor(`document.getElementById('add-apikey')`, { what: 'the API key field' });
  assert.deepEqual(await page.eval(`({ inModelCard: /OLLAMA_ORIGINS/.test(document.getElementById('providers').textContent), group: document.getElementById('local-server').tagName, folded: !document.getElementById('local-server').open })`), { inModelCard: false, group: 'DETAILS', folded: true }, 'the local server settings are a folded group in Advanced, not in the Model card');
  await page.type('#add-apikey', 'sk-ant-FIRST-RUN-KEY-123456');
  const options = await page.eval(`(() => { const m = document.getElementById('add-model'); return m.tagName + ':' + [...m.options].map((o) => o.value).join(','); })()`);
  assert.match(options, /^SELECT:claude-opus-5-5,claude-sonnet-5-5,claude-haiku-5-5,claude-fable-5-2,/, options);
  assert.equal(await page.eval(`document.getElementById('add-apikey') === document.activeElement`), true, 'typing the key keeps the cursor in the field');
  await page.eval(`(() => { const m = document.getElementById('add-model'); m.value = 'claude-sonnet-5-5'; m.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.click('#add-profile-button');
  await page.waitFor(SAVED, { what: 'the save' });
  assert.match(await text(page, '#connection-text'), /Claude API key, Sonnet 5.5/);
});

await scenario('browser runtime: a Claude key is saved in extension storage only, and never shown back', null, async (page) => {
  const secret = 'sk-ant-BROWSER-SECRET-0987654321';
  await useProvider(page, 'anthropic', '', secret);
  assert.equal(await page.eval(`document.getElementById('helper-card').hidden`), false, 'the Helper card is always there');
  await page.waitFor(SAVED, { what: 'the save' });
  assert.match(await text(page, '#connection-text'), /Claude API key, Opus 5.5/);
  assert.match(await text(page, '#providers'), /A key is saved/);
  assert.equal(await page.eval(`document.documentElement.outerHTML.includes(${JSON.stringify(secret)})`), false, 'the key is not in the page');
  const stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
  assert.equal(stored.tutorSecrets.anthropic, secret, 'the key is in the extension storage');
  assert.equal(JSON.stringify(stored.tutorSettings).includes(secret), false, 'and not in the settings record');
  // Reloading the page gets only hasKey back.
  await page.send('Page.reload');
  await page.waitFor(`document.getElementById('connection-text').textContent.startsWith('Tutor running in the browser')`, { what: 'the reload' });
  assert.equal(await page.eval(`document.documentElement.outerHTML.includes(${JSON.stringify(secret)})`), false);
  // Remove it again.
  await page.eval(`[...document.querySelectorAll('.linkbtn')].find((b) => b.textContent === 'Remove').click()`);
  await page.waitFor(`document.getElementById('save-result').textContent.startsWith('Not saved')`, { what: 'the refusal' });
  assert.equal(await page.eval(`document.getElementById('save-result').getAttribute('data-kind')`), 'error', 'the provider needs a key');
  assert.match(await text(page, '#save-result'), /needs an API key/);
  assert.match(await text(page, '#providers'), /A key is saved/, 'a removal that was refused leaves the key shown as saved');
  await page.screenshot(path.join(shots, 'browser-anthropic-dark.png'), { scheme: 'dark' });
});

await scenario('browser runtime: a denied permission prompt says what happened and saves nothing', null, async (page) => {
  await startLocal(page);
  await page.eval(`chrome.permissions.request = () => Promise.resolve(false)`);
  await page.type('#local-baseUrl', 'http://192.0.2.10:11434/v1');
  await pickLocalModel(page, 'llama3.2');
  await page.waitFor(`document.getElementById('save-result').textContent.startsWith('Not saved')`, { what: 'the refusal' });
  assert.equal(await page.eval(`document.getElementById('save-result').getAttribute('data-kind')`), 'error');
  assert.match(await text(page, '#save-result'), /^Not saved: the browser has not allowed the extension to reach http:\/\/192\.0\.2\.10\./);
  assert.equal(await page.eval(`Boolean(document.getElementById('allow-save'))`), true, 'a button asks again, from a real click');
  const stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
  assert.equal(stored.tutorSettings, undefined, 'nothing was saved');
  await page.click('#test');
  await page.waitFor(`document.getElementById('test-result').getAttribute('data-kind') === 'error'`);
  assert.match(await text(page, '#test-result'), /did not allow/);
});

await scenario('browser runtime: Gemini and Grok keys ask the browser for their own API host on Save and Test', null, async (page) => {
  // Nothing in the copy's manifest grants these hosts, so the page must ask.
  await page.eval(`(() => { window.__asked = []; chrome.permissions.request = (p) => { window.__asked.push(...p.origins); return Promise.resolve(false); }; })()`);
  for (const [key, host] of [['AIzaSyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY', 'https://generativelanguage.googleapis.com/*'], ['xai-AbCdEf1234567890AbCdEf', 'https://api.x.ai/*']]) {
    await openAdd(page);
    await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = 'api'; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await page.eval(`(() => { const k = document.getElementById('add-apikey'); k.value = ''; })()`);
    await page.type('#add-apikey', key);
    await page.eval(`(() => { const m = document.getElementById('add-model'); m.value = m.options[0].value; m.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await page.eval(`window.__asked.length = 0`);
    await page.click('#add-profile-button');
    await page.waitFor(`document.getElementById('save-result').textContent.startsWith('Not saved')`, { what: 'the refusal' });
    assert.deepEqual(await page.eval(`window.__asked`), [host], `Save asks for ${host}`);
    assert.match(await text(page, '#save-result'), /has not allowed the extension to reach https:\/\//);
    await page.eval(`window.__asked.length = 0`);
    await page.click('#test');
    await page.waitFor(`document.getElementById('test-result').getAttribute('data-kind') === 'error'`, { what: 'the test result' });
    assert.deepEqual(await page.eval(`window.__asked`), [host], `Test connection asks for ${host}`);
  }
  const stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
  assert.equal(stored.tutorSettings, undefined, 'nothing was saved');
});

{
  const model = await stubServer({ status: 403 });
  await scenario('browser runtime: an Ollama that refuses the extension (403) gets the OLLAMA_ORIGINS fix in the test result', null, async (page) => {
  await startLocal(page);
    await page.type('#local-baseUrl', model.url);
    await pickLocalModel(page, 'llama3.2');
    await page.click('#test');
    await page.waitFor(`document.getElementById('test-result').getAttribute('data-kind') === 'error'`, { what: 'the failed test', timeout: 20000 });
    const result = await text(page, '#test-result');
    assert.match(result, /refused the request \(403\)/);
    assert.match(result, new RegExp(`OLLAMA_ORIGINS=chrome-extension://${browser.extensionId}`));
  });
  model.server.close();
}


// ---- models in the Tutor tab (profiles) ----------------------------------------

const pickAddModel = async (page, name) => {
  await page.eval(`(() => {
    const s = document.getElementById('add-model');
    if (s.tagName === 'SELECT') { s.value = ${JSON.stringify(name)}; s.dispatchEvent(new Event('change', { bubbles: true })); }
    else s.value = ${JSON.stringify(name)};
  })()`);
};
const keyOn = async (page, selector, key) => {
  await page.eval(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const codes = { Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38 };
  for (const type of ['keyDown', 'keyUp']) {
    await page.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: codes[key], ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}) });
  }
};

const focusedId = (page) => page.eval(`document.activeElement ? document.activeElement.id : null`);

{
  const model = await stubServer();
  await scenario('models card: add several local models, rename, reorder, remove, choose the default and save', null, async (page) => {
  await startLocal(page);
    await page.type('#local-baseUrl', model.url);
    await listLocalModels(page);
    await pickLocalModel(page, 'qwen3:8b');
    await page.waitFor(SAVED, { what: 'the first save', timeout: 20000 });
    let rows = await profileRows(page);
    assert.deepEqual(rows.map((r) => [r.name, r.isDefault]), [['qwen3:8b', true]], 'the first save makes one default model');
    assert.equal(rows[0].meta, 'Local model');

    // Add a second local model from the same dropdown of the server's models, with a name.
    assert.equal(await page.eval(`document.getElementById('add-provider')`), null, 'the add row is behind a button once there is a model');
    await openAdd(page);
    assert.equal(await page.eval(`document.getElementById('add-model').tagName`), 'SELECT', 'the add row reuses the model dropdown');
    await pickAddModel(page, 'gemma4:26b');
    await page.type('#add-label', 'Gemma');
    await page.click('#add-profile-button');
    // A model added is used at once: it becomes the default and is saved.
    await page.waitFor(`document.getElementById('connection-text').textContent.endsWith('gemma4:26b')`, { what: 'the added model saved and running', timeout: 20000 });
    assert.equal((await profileRows(page)).find((r) => r.isDefault).name, 'Gemma', 'the added model is the selected one');
    // A model the list already has is refused.
    await openAdd(page);
    await pickAddModel(page, 'qwen3:8b');
    await page.click('#add-profile-button');
    assert.match(await text(page, '#profiles-note'), /already in the list/);
    // A model a provider needs must be chosen.
    await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = 'api'; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await page.type('#add-apikey', 'sk-e2e-open-ai-key-00000000');
    // The dropdown starts on a model; "Other" left empty is what leaves none chosen.
    await page.eval(`(() => { const s = document.getElementById('add-model'); s.value = '__other__'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await page.click('#add-profile-button');
    assert.match(await text(page, '#profiles-note'), /Choose a model for OpenAI API key/);
    // Pasting a Claude key switches the same entry to Claude's models; the key is saved with the model.
    await page.type('#add-apikey', 'sk-ant-e2e-claude-key-0000');
    await page.click('#add-profile-button');
    rows = await profileRows(page);
    assert.deepEqual(rows.map((r) => r.name), ['qwen3:8b', 'Gemma', 'Opus 5.5']);
    assert.equal(rows[1].meta, 'Local model · gemma4:26b');
    await page.waitFor(SAVED, { what: 'the Claude model saved with its key' });
    assert.equal((await browser.serviceWorkerEval(`chrome.storage.local.get(null)`)).tutorSettings.profiles.length, 3);
    // Removing it takes the default back to the row that took its place, which saves.
    await page.click(`#profile-${rows[2].id}-remove`);
    await page.waitFor(`document.getElementById('connection-text').textContent.endsWith('gemma4:26b') && !/Enter the/.test(document.getElementById('save-result').textContent)`, { what: 'the default back on Gemma', timeout: 20000 });
    rows = await profileRows(page);
    assert.deepEqual(rows.map((r) => [r.name, r.isDefault]), [['qwen3:8b', false], ['Gemma', true]]);
    // The note says what was removed, and the save does not wipe it.
    await page.waitFor(SAVED, { what: 'the removal saved', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(await text(page, '#profiles-note'), 'Removed Opus 5.5.', 'the Removed note stays after the save');

    // Rename with the keyboard: Enter keeps it, and focus returns to the rename button.
    const qwen = rows[0].id;
    const rowBox = () => page.eval(`(() => { const r = document.querySelector('#profiles .profile[data-id="${qwen}"]'); return { height: r.getBoundingClientRect().height, radio: r.querySelector('input[type=radio]').getBoundingClientRect().left }; })()`);
    const still = await rowBox();
    await page.click(`#profile-${qwen}-rename`);
    assert.equal(await page.eval(`document.activeElement.id`), `profile-${qwen}-label`);
    // The row keeps its size and its radio its place while the name is edited.
    assert.deepEqual(await rowBox(), still, 'the row does not change size while renaming');
    await page.type(`#profile-${qwen}-label`, 'Qwen');
    await keyOn(page, `#profile-${qwen}-label`, 'Enter');
    assert.equal(await page.eval(`document.activeElement.id`), `profile-${qwen}-rename`);
    // Escape leaves a name as it was.
    await page.click(`#profile-${qwen}-rename`);
    await page.type(`#profile-${qwen}-label`, 'Nope');
    await keyOn(page, `#profile-${qwen}-label`, 'Escape');
    // Reorder, remove.
    const gemma = rows[1].id;
    // The grip takes the arrow keys (the first cannot move up).
    await keyOn(page, `#profile-${qwen}-drag`, 'ArrowUp');
    assert.deepEqual((await profileRows(page)).map((r) => r.name), ['Qwen', 'Gemma'], 'the first row stays first');
    await keyOn(page, `#profile-${gemma}-drag`, 'ArrowUp');
    rows = await profileRows(page);
    assert.deepEqual(rows.map((r) => r.name), ['Gemma', 'Qwen']);
    assert.equal(await focusedId(page), `profile-${gemma}-drag`, 'focus stays on the grip');
    // Dragging the grip of the last row above the first one reorders and saves
    // (real mouse events: press on the grip, move up past the first row, let go).
    const grip = await page.eval(`(() => { const g = document.getElementById('profile-${qwen}-drag').getBoundingClientRect(); const first = document.querySelector('#profiles .profile').getBoundingClientRect(); return { x: g.left + g.width / 2, y: g.top + g.height / 2, topY: first.top + 4 }; })()`);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: grip.x, y: grip.y });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: grip.x, y: grip.y, button: 'left', clickCount: 1 });
    for (let k = 1; k <= 6; k += 1) await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: grip.x, y: grip.y + ((grip.topY - grip.y) * k) / 6, button: 'left', buttons: 1 });
    assert.equal(await page.eval(`document.querySelectorAll('.profile.dragging').length`), 1, 'the row being dragged looks lifted');
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: grip.x, y: grip.topY, button: 'left', clickCount: 1 });
    assert.deepEqual((await profileRows(page)).map((r) => r.name), ['Qwen', 'Gemma'], 'a drag moves the row');
    assert.equal(await page.eval(`document.querySelector('.profile.dragging')`), null, 'nothing is left looking dragged');
    // An earlier save may have left "Saved" showing, so wait for the stored order itself.
    let dragged;
    for (const deadline = Date.now() + 20000; Date.now() < deadline; ) {
      dragged = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
      if (dragged.tutorSettings.profiles.map((p) => p.label).join() === 'Qwen,Gemma') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.deepEqual(dragged.tutorSettings.profiles.map((p) => p.label), ['Qwen', 'Gemma'], 'the new order is what is saved');
    await keyOn(page, `#profile-${gemma}-drag`, 'ArrowUp');
    rows = await profileRows(page);
    assert.deepEqual(rows.map((r) => r.name), ['Gemma', 'Qwen']);
    await page.screenshot(path.join(shots, 'models-card-dark.png'), { scheme: 'dark' });
    await page.screenshot(path.join(shots, 'models-card-light.png'), { scheme: 'light' });
    await page.screenshot(path.join(shots, 'models-card-narrow.png'), { scheme: 'dark', width: 420 });

    // Choosing the default moves the settings below the list to that model, and saves.
    await page.click(`#profile-${qwen}-radio`);
    await page.waitFor(`document.getElementById('connection-text').textContent.endsWith('qwen3:8b')`, { what: 'qwen saved as the default', timeout: 20000 });
    await page.click(`#profile-${gemma}-radio`);
    await page.waitFor(`document.getElementById('connection-text').textContent.endsWith('gemma4:26b')`, { what: 'the save', timeout: 20000 });
    assert.equal(await text(page, '#connection-text'), 'Tutor running in the browser: Local model, gemma4:26b');
    const stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
    assert.deepEqual(stored.tutorSettings.profiles.map((p) => [p.provider, p.model, p.label]), [['local', 'gemma4:26b', 'Gemma'], ['local', 'qwen3:8b', 'Qwen']]);
    assert.equal(stored.tutorSettings.activeProfile, gemma);
    assert.equal(stored.tutorSettings.providers.local.model, 'gemma4:26b');
    // A name being typed is kept when another row's rename starts, and by Save.
    await mouseClick(page, `#profile-${qwen}-rename`);
    await page.type(`#profile-${qwen}-label`, 'Qwen 3');
    await mouseClick(page, `#profile-${gemma}-rename`);
    assert.equal(await focusedId(page), `profile-${gemma}-label`, 'the other row\'s rename opened with one click');
    assert.equal((await profileRows(page)).find((r) => r.id === qwen).name, 'Qwen 3', 'the first name was kept');
    await page.type(`#profile-${gemma}-label`, 'Gemma 4');
    // Clicking elsewhere leaves the field, which keeps the name and saves.
    await mouseClick(page, '#model-heading');
    await page.waitFor(`!document.querySelector('#profiles input[type=text]')`, { what: 'the rename closed', timeout: 20000 });
    // The save lands a moment later; read the store until it has both names.
    let labels = [];
    for (let i = 0; i < 100; i += 1) {
      const named = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
      labels = named.tutorSettings.profiles.map((p) => p.label).sort();
      if (labels.join() === 'Gemma 4,Qwen 3') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepEqual(labels, ['Gemma 4', 'Qwen 3']);
    // Tab out of a rename keeps it too.
    await mouseClick(page, `#profile-${gemma}-rename`);
    await page.type(`#profile-${gemma}-label`, 'Gemma four');
    await page.eval(`document.getElementById('add-toggle').focus()`);
    assert.equal((await profileRows(page)).find((r) => r.id === gemma).name, 'Gemma four', 'leaving the field keeps the name');
    assert.equal(await focusedId(page), 'add-toggle', 'and focus stays where it went');

    // The keyboard keeps its place when a choice redraws the list or the cards.
    const order = (await profileRows(page)).map((r) => r.id);
    await keyOn(page, `#profile-${order[0]}-radio`, 'ArrowDown');
    assert.equal(await focusedId(page), `profile-${order[1]}-radio`, 'an arrow on the default radios moves focus with the choice');
    assert.equal((await profileRows(page)).find((r) => r.isDefault).id, order[1]);
    await mouseClick(page, `#profile-${order[0]}-remove`);
    assert.equal(await focusedId(page), `profile-${order[1]}-radio`, 'removing a row focuses the row that took its place');
    await mouseClick(page, `#profile-${order[1]}-remove`);
    assert.equal(await focusedId(page), 'add-provider', 'removing the last row focuses the add row');
  });
  model.server.close();
}

await scenario('models card: subscription models are kept by the helper too, and an old single setting shows as one model', companion({
  stored: applyPatch(emptySettings(), { provider: 'claude', providers: { claude: { model: 'claude-haiku-5-5' } } }),
}), async (page) => {
  let rows = await profileRows(page);
  assert.deepEqual(rows.map((r) => [r.name, r.isDefault]), [['Haiku 5.5', true]], 'the old setting is one default model');
  await openAdd(page);
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = ((v) => ['anthropic', 'openai', 'gemini', 'grok'].includes(v) ? 'api' : v === 'local' ? 'local' : 'subscription')('claude'); t.dispatchEvent(new Event('change', { bubbles: true })); const s = document.getElementById('add-provider'); s.value = 'claude'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  assert.deepEqual(await page.eval(`[...document.getElementById('add-model').options].map((o) => o.textContent)`), ['Default', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5', 'Other (type a name)...'], 'the Claude subscription offers its models in a dropdown');
  await page.eval(`(() => { const s = document.getElementById('add-model'); s.value = 'sonnet'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.type('#add-label', 'Sonnet 5.5');
  await page.click('#add-profile-button');
  await openAdd(page);
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = ((v) => ['anthropic', 'openai', 'gemini', 'grok'].includes(v) ? 'api' : v === 'local' ? 'local' : 'subscription')('local'); t.dispatchEvent(new Event('change', { bubbles: true })); const s = document.getElementById('add-provider'); s.value = 'local'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.eval(`(() => { const s = document.getElementById('add-model'); s.value = '__other__'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  assert.equal(await page.eval(`document.getElementById('add-model').tagName`), 'INPUT', '"Other" types a name in the add row');
  await page.type('#add-model', 'llama3.2');
  await page.click('#add-profile-button');
  rows = await profileRows(page);
  assert.deepEqual(rows.map((r) => r.name), ['Haiku 5.5', 'Sonnet 5.5', 'llama3.2']);
  assert.equal(rows[1].meta, 'Claude subscription', 'the model name is not repeated when it is the row name');
  assert.equal(rows[2].meta, 'Local model');
  // The adds saved themselves (two quick ones in one save) and the last one,
  // the browser model, became the default; the helper is told only its own list.
  await page.waitFor(`document.getElementById('connection-text').textContent.includes('llama3.2')`, { what: 'the browser model saved and running', timeout: 20000 });
  await until(() => lastCall(page, 'setProfiles'), 'the helper to be told its list');
  assert.deepEqual(lastCall(page, 'setProfiles').body.params.profiles.map((p) => p.model), ['claude-haiku-5-5', 'sonnet']);
  const stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
  assert.deepEqual(stored.tutorSettings.profiles.map((p) => p.model), ['claude-haiku-5-5', 'sonnet', 'llama3.2'], 'the extension keeps the whole list');
  assert.equal(stored.tutorSettings.activeProfile, rows[2].id);
  await page.screenshot(path.join(shots, 'models-card-helper-dark.png'), { scheme: 'dark' });
});

await scenario('the Claude subscription: a saved alias is shown by its friendly name, and the card has no second model picker', companion({
  stored: applyPatch(emptySettings(), { provider: 'claude', providers: { claude: { model: 'opus' } } }),
}), async (page) => {
  assert.equal(await page.eval(`document.getElementById('claude-model')`), null, 'the rows are where a model is chosen');
  assert.equal(await text(page, '#connection-text'), 'Tutor running: Claude subscription, Opus 5.5', 'the header names the alias as the add dropdown does');
  assert.equal((await profileRows(page))[0].name, 'Opus 5.5');
  await page.screenshot(path.join(shots, 'claude-model-dark.png'), { scheme: 'dark' });
});

await scenario('the ChatGPT dropdown lists the tiers of the live model list, including ones that did not exist when this was written', companion({
  models: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-9-zenith', 'gpt-reserve', 'codex-auto-review'],
}), async (page) => {
  await openAdd(page);
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = ((v) => ['anthropic', 'openai', 'gemini', 'grok'].includes(v) ? 'api' : v === 'local' ? 'local' : 'subscription')('chatgpt'); t.dispatchEvent(new Event('change', { bubbles: true })); const s = document.getElementById('add-provider'); s.value = 'chatgpt'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.waitFor(`[...document.getElementById('add-model').options].some((o) => o.textContent === 'Zenith 9')`, { what: 'the live tiers', timeout: 15000 });
  assert.deepEqual(await page.eval(`[...document.getElementById('add-model').options].map((o) => o.textContent)`), ['Default', 'Zenith 9', 'Astra 6.2', 'Sol 6.2', 'Terra 6.1', 'Luna 6', 'Other (type a name)...']);
  assert.equal(lastCall(page, 'models').body.params.provider, 'chatgpt');
  // The OpenAI key's dropdown names the same tiers.
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = 'api'; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.type('#add-apikey', 'sk-e2e-open-ai-key-00000000');
  assert.deepEqual(await page.eval(`[...document.getElementById('add-model').options].map((o) => o.textContent)`), ['Zenith 9', 'Astra 6.2', 'Sol 6.2', 'Terra 6.1', 'Luna 6', 'Other (type a name)...']);
  // A tier chosen is saved as the tier (the newest of it is found when it runs), named plainly.
  await page.eval(`(() => { const s = document.getElementById('add-model'); s.value = 'zenith'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.click('#add-profile-button');
  assert.equal((await profileRows(page)).find((r) => r.isDefault).name, 'Zenith 9');
});

await scenario('a subscription shows a light for whether the helper is signed in to that provider, and no sign-in text', companion({ signedIn: { claude: true, chatgpt: false } }), async (page) => {
  await openAdd(page);
  const light = () => page.eval(`(() => { const l = document.getElementById('signin-light'); return { hidden: l.hidden, text: document.getElementById('signin-text').textContent, ok: l.hasAttribute('data-ok'), warn: l.getAttribute('data-state') }; })()`);
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = 'subscription'; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.waitFor(`document.getElementById('signin-text').textContent === 'Signed in'`, { what: 'the Claude light' });
  assert.deepEqual(await light(), { hidden: false, text: 'Signed in', ok: true, warn: null });
  await page.eval(`(() => { const s = document.getElementById('add-provider'); s.value = 'chatgpt'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.waitFor(`document.getElementById('signin-text').textContent === 'Not signed in'`, { what: 'the ChatGPT light' });
  assert.deepEqual(await light(), { hidden: false, text: 'Not signed in', ok: false, warn: 'warn' });
  assert.equal(await page.eval(`/To sign in/.test(document.getElementById('providers').textContent)`), false, 'the sign-in hint text is gone');
  await page.screenshot(path.join(shots, 'signin-light.png'), { width: 1100, height: 700 });
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = 'local'; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  assert.equal((await light()).hidden, true, 'a local model has no sign-in light');
});

await scenario('API type starts on no provider, picking one fills in the start of its keys, and a pasted key picks the provider', null, async (page) => {
  await openAdd(page);
  const state = () => page.eval(`({ provider: document.getElementById('add-provider').value, key: document.getElementById('add-apikey').value, model: document.getElementById('add-model').tagName + ':' + document.getElementById('add-model').disabled, keyLast: document.getElementById('add-apikey').closest('.field').nextElementSibling.querySelector('#add-profile-button') !== null })`);
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = 'api'; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  assert.deepEqual(await state(), { provider: '-', key: '', model: 'SELECT:true', keyLast: true });
  await page.eval(`(() => { const s = document.getElementById('add-provider'); s.value = 'gemini'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  assert.equal((await state()).key, 'AIza', 'the start of a Gemini key is filled in');
  assert.equal(await page.eval(`document.getElementById('add-model').tagName`), 'SELECT', 'the model is a dropdown even before its list loads');
  assert.deepEqual(await page.eval(`[...document.getElementById('add-model').options].map((o) => o.textContent)`), ['Carbon 4', 'Neon 4', 'Hydrogen 4', 'Argon 4', 'Flash 3.8', 'Flash-Lite 3.5', 'Pro 3.1 Preview', 'Other (type a name)...'], 'Gemini offers its models before any live list');
  await page.eval(`(() => { const s = document.getElementById('add-provider'); s.value = 'anthropic'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  assert.equal((await state()).key, 'sk-ant-', 'another provider replaces the start');
  await page.type('#add-apikey', 'xai-AbCdEf1234567890AbCdEf');
  assert.equal((await state()).provider, 'grok', 'a whole key of another provider switches the provider');
  assert.deepEqual(await page.eval(`[...document.getElementById('add-model').options].map((o) => o.textContent)`), ['Grok 4.7', 'Grok 4.6', 'Grok 4.5', 'Grok 4.3', 'Other (type a name)...'], 'Grok offers its models before any live list');
  await page.eval(`(() => { const m = document.getElementById('add-model'); m.value = '__other__'; m.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.click('#add-profile-button');
  assert.match(await text(page, '#profiles-note'), /Choose a model/);
  await page.eval(`(() => { const s = document.getElementById('add-provider'); s.value = 'openai'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.eval(`(() => { const k = document.getElementById('add-apikey'); k.value = 'sk-'; k.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.click('#add-profile-button');
  assert.match(await text(page, '#profiles-note'), /Paste your OpenAI API key/, 'the start of a key alone is not a key');
  await page.screenshot(path.join(shots, 'api-row.png'), { width: 1100, height: 700 });
});

const addApiModel = async (page, key, model) => {
  await openAdd(page);
  await page.eval(`(() => { const t = document.getElementById('add-type'); t.value = 'api'; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.type('#add-apikey', key);
  await page.eval(`(() => { const m = document.getElementById('add-model'); m.value = ${JSON.stringify(model)}; m.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.click('#add-profile-button');
  return text(page, '#profiles-note');
};

await scenario('an API model added while the browser still asks for access says it is waiting for that, never Added', null, async (page) => {
  // api.x.ai is not granted in this copy, and a headless browser leaves the prompt open.
  assert.match(await addApiModel(page, 'xai-AbCdEf1234567890AbCdEf', 'grok-4.7'), /^Adding Grok 4\.7\.\.\./, 'not "Added" before the save');
  await page.waitFor(`document.getElementById('profiles-note').textContent === "Adding Grok 4.7... Allow https://api.x.ai in the browser's prompt to save it."`, { what: 'the wait for the prompt' });
  await new Promise((r) => setTimeout(r, 1000));
  assert.doesNotMatch(await text(page, '#profiles-note'), /^Added/);
  // The row waits too: not the saved default, and not choosable yet.
  const row = await page.eval(`(() => { const r = document.querySelector('#profiles .profile'); const radio = r.querySelector('input[type=radio]'); return { pending: r.hasAttribute('data-pending'), isDefault: r.hasAttribute('data-default'), checked: radio.checked, disabled: radio.disabled, meta: r.querySelector('.profile-meta').textContent }; })()`);
  assert.deepEqual({ ...row, meta: undefined }, { pending: true, isDefault: false, checked: false, disabled: true, meta: undefined }, JSON.stringify(row));
  assert.match(row.meta, /Not saved yet$/);
  await page.screenshot(path.join(shots, 'add-pending.png'), { width: 1100, height: 700 });
  // The prompt outlives a reload, and an Allow then would save nothing: the
  // page that comes back says the model was not added.
  await page.waitFor(`chrome.storage.session.get('settingsAddAsking').then((r) => Boolean(r.settingsAddAsking))`, { what: 'the session to remember the question' });
  await page.send('Page.reload');
  await page.waitFor(`document.readyState === 'complete' && /^Grok 4\.7 was not added/.test(document.getElementById('profiles-note').textContent)`, { what: 'the note about the lost add', timeout: 10000 });
  assert.equal(await text(page, '#profiles-note'), 'Grok 4.7 was not added: the page closed while the browser was asking for access to https://api.x.ai. Add it again.');
  assert.equal(await page.eval(`document.querySelectorAll('#profiles .profile').length`), 0);
  assert.equal(await page.eval(`chrome.storage.session.get('settingsAddAsking').then((r) => r.settingsAddAsking === undefined)`), true, 'said once');
  await page.screenshot(path.join(shots, 'add-lost.png'), { width: 1100, height: 700 });
});

await scenario('while an added model waits for the browser, the saved default stays chosen', null, async (page) => {
  // api.anthropic.com is granted in this copy, so this one saves.
  await addApiModel(page, 'sk-ant-FIRST-KEY-1234567890', 'claude-sonnet-5-5');
  await page.waitFor(`/^Added /.test(document.getElementById('profiles-note').textContent)`, { what: 'the first model saved', timeout: 20000 });
  await page.waitFor(SAVED, { what: 'the first save', timeout: 20000 });
  // api.x.ai is not, and a headless browser leaves its prompt open.
  await addApiModel(page, 'xai-AbCdEf1234567890AbCdEf', 'grok-4.7');
  await page.waitFor(`/^Adding Grok 4\\.7\\.\\.\\. Allow/.test(document.getElementById('profiles-note').textContent)`, { what: 'the wait for the prompt' });
  const rows = await page.eval(`[...document.querySelectorAll('#profiles .profile')].map((r) => ({ isDefault: r.hasAttribute('data-default'), pending: r.hasAttribute('data-pending'), checked: r.querySelector('input[type=radio]').checked }))`);
  assert.deepEqual(rows, [{ isDefault: true, pending: false, checked: true }, { isDefault: false, pending: true, checked: false }], JSON.stringify(rows));
  await page.screenshot(path.join(shots, 'add-pending-keeps-default.png'), { width: 1100, height: 700 });
  // Leaves no question open for the next scenario (see the one above).
  await page.send('Page.reload');
  await page.waitFor(`document.readyState === 'complete' && /^Grok 4\\.7 was not added/.test(document.getElementById('profiles-note').textContent)`, { what: 'the lost add', timeout: 10000 });
});

await scenario('an added API model says Added once its save lands, and that it is not saved when the browser refuses access', null, async (page) => {
  await page.eval(`window.__realRequest = chrome.permissions.request.bind(chrome.permissions); chrome.permissions.request = async () => false`);
  assert.match(await addApiModel(page, 'xai-AbCdEf1234567890AbCdEf', 'grok-4.7'), /^Adding Grok 4\.7/);
  await page.waitFor(`document.getElementById('profiles-note').textContent === 'Grok 4.7 is not saved yet.'`, { what: 'the refusal', timeout: 20000 });
  assert.match(await text(page, '#save-result'), /has not allowed the extension to reach https:\/\/api\.x\.ai/);
  let stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
  assert.ok(!((stored.tutorSettings && stored.tutorSettings.profiles) || []).some((p) => p.provider === 'grok'), 'nothing was saved');
  // api.anthropic.com is granted in this copy: the save lands, then it says Added.
  await page.eval(`chrome.permissions.request = window.__realRequest`);
  await page.click(`#profile-${(await profileRows(page))[0].id}-remove`);
  assert.match(await addApiModel(page, 'sk-ant-SECOND-KEY-1234567890', 'claude-sonnet-5-5'), /^Adding /);
  await page.waitFor(`/^Added /.test(document.getElementById('profiles-note').textContent)`, { what: 'Added', timeout: 20000 });
  stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
  assert.ok(stored.tutorSettings.profiles.some((p) => p.provider === 'anthropic'), 'saved');
});

await scenario('local server settings edited in Advanced while a subscription is selected are saved too, and the history length sits in that group', companion({ stored: applyPatch(emptySettings(), { provider: 'claude' }) }), async (page) => {
  assert.equal(await page.eval(`document.querySelector('#local-server #localMaxHistoryTurns') !== null && document.querySelector('#behavior #localMaxHistoryTurns') === null`), true, 'the exchanges setting is in the Local server group');
  await page.eval(`document.getElementById('local-server').open = true`);
  await page.type('#local-baseUrl', 'http://localhost:1234/v1');
  await leave(page, '#local-baseUrl');
  await page.waitFor(SAVED, { what: 'the save' });
  const stored = await browser.serviceWorkerEval(`chrome.storage.local.get(null)`);
  assert.equal(stored.tutorSettings.providers.local.baseUrl, 'http://localhost:1234/v1', 'the local server address is saved');
  assert.equal(stored.tutorSettings.providers.local.model, null, 'the local model is never overwritten from there');
  await page.screenshot(path.join(shots, 'local-server-advanced.png'), { width: 1100, height: 900 });
});

// ---- live: the real relay and companion ------------------------------------------

function stubModel(name) {
  const requests = [];
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !/\/chat\/completions$/.test(req.url)) return void res.writeHead(404).end();
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: `OK from ${name}` }, finish_reason: 'stop' }] }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function liveScenario(name, run) {
  if (process.env.LC_E2E_ONLY && !new RegExp(process.env.LC_E2E_ONLY).test(name)) return;
  const modelA = await stubModel('A');
  const modelB = await stubModel('B');
  const port = await freePort();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-settings-live-'));
  const settingsFile = path.join(scratch, 'config', 'settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ version: 1, provider: 'local', providers: { local: { model: 'model-a', baseUrl: modelA.url } } }));
  const captures = path.join(scratch, 'captures.jsonl');
  fs.writeFileSync(captures, '');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(COMPANION_|VAULT_AUTO_SUMMARY|ANTHROPIC_|OPENAI_)/.test(k)) delete env[k];
  const child = spawn(process.execPath, [path.resolve(here, '../../companion/companion.js')], {
    env: {
      ...env,
      LEETCODE_CAPTURE_SETTINGS: settingsFile,
      COMPANION_LOCAL_API: 'openai',
      CAPTURE_PORT: String(port),
      CAPTURE_LOG_PATH: captures,
      LEETCODE_CAPTURES_FILE: captures,
      LEETCODE_COMPANION_STATE_FILE: path.join(scratch, 'state.json'),
      LEETCODE_COMPANION_SCRATCH: path.join(scratch, 'scratch'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  const exited = new Promise((resolve) => child.on('exit', resolve));
  browser = await launch({ extensionDir: copy.dir });
  const page = await browser.openPage('about:blank');
  try {
    const deadline = Date.now() + 15000;
    while (!out.includes('in-page panel connected')) {
      if (Date.now() > deadline) throw new Error(`the companion did not connect to its relay:\n${out}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await page.redirectFetch('http://localhost:8135/*', (url) => url.replace('http://localhost:8135', `http://localhost:${port}`));
    const nav = await page.send('Page.navigate', { url: `chrome-extension://${browser.extensionId}/settings.html` });
    assert.ok(!nav.errorText, nav.errorText);
    await page.waitFor(`document.getElementById('connection-text').textContent !== 'Connecting'`, { what: 'the page to finish loading' });
    await run(page, { modelA, modelB, settingsFile, out: () => out });
    assert.deepEqual(page.console.filter((l) => /error|exception/i.test(l)), [], 'console errors');
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL  ${name}\n      ${err.stack.split("\n").slice(0, 14).join('\n      ')}`);
    await page.screenshot(path.join(shots, `FAIL-${name.replace(/\W+/g, '-')}.png`)).catch(() => {});
  } finally {
    page.close();
    await browser.close();
    child.kill();
    await exited;
    modelA.server.close();
    modelB.server.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

await liveScenario('live: the page reads, tests and saves through the real relay and companion, and the companion switches models', async (page, live) => {
  assert.match(await text(page, '#connection-text'), /Tutor running: Local model, model-a/);
  const origins = new Set(page.redirectedRequests.map((r) => r.headers.Origin || r.headers.origin));
  assert.deepEqual([...origins], [`chrome-extension://${browser.extensionId}`], 'the page sends its extension origin');
  assert.deepEqual((await profileRows(page)).map((r) => r.name), ['model-a']);
  // Both fields are filled before the first one is left, so the one save has both.
  await page.type('#local-baseUrl', live.modelB.url);
  await pickLocalModel(page, 'model-b');
  await page.click('#test');
  await page.waitFor(`document.getElementById('test-result').textContent.includes('Connected')`, { what: 'the live connection test', timeout: 20000 });
  assert.equal(live.modelB.requests.length, 1, 'the test went to the draft model');
  assert.equal(live.modelB.requests[0].model, 'model-b');
  await page.waitFor(SAVED, { what: 'the live save', timeout: 20000 });
  assert.match(await text(page, '#connection-text'), /Tutor running: Local model, model-b/);
  const saved = JSON.parse(fs.readFileSync(live.settingsFile, 'utf8'));
  assert.deepEqual([saved.provider, saved.providers.local.model, saved.providers.local.baseUrl], ['local', 'model-b', live.modelB.url]);
  // The added model is the default, and the companion keeps the list.
  assert.deepEqual(saved.profiles.map((p) => [p.provider, p.model]), [['local', 'model-a'], ['local', 'model-b']]);
  assert.equal(saved.activeProfile, saved.profiles[1].id);
  assert.equal(fs.statSync(live.settingsFile).mode & 0o777, 0o600);
  const deadline = Date.now() + 5000;
  while (!live.out().includes('settings saved - now using Local model (model-b)')) {
    if (Date.now() > deadline) throw new Error(`the companion did not switch:\n${live.out()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(live.modelA.requests.length, 0);
  await page.screenshot(path.join(shots, 'live-saved-dark.png'), { scheme: 'dark' });
});

await liveScenario('live: removing every model empties the helper too, and the header says no model is saved', async (page, live) => {
  assert.match(await text(page, '#connection-text'), /Tutor running: Local model, model-a/);
  const rows = await profileRows(page);
  assert.equal(rows.length, 1);
  await page.click(`#profile-${rows[0].id}-remove`);
  await page.waitFor(`document.getElementById('save-result').dataset.saved === 'yes'`, { what: 'the removal to be saved', timeout: 20000 });
  assert.equal(await text(page, '#profiles-note'), 'Removed model-a. No model is set up.');
  await page.waitFor(`document.getElementById('connection-text').textContent === 'Helper working, no model saved'`, { what: 'the header to follow', timeout: 5000 });
  const saved = JSON.parse(fs.readFileSync(live.settingsFile, 'utf8'));
  assert.deepEqual([saved.provider, saved.profiles], [null, []], 'the helper keeps no model either');
  await page.send('Page.reload');
  await page.waitFor(`document.getElementById('connection-text').textContent === 'Helper working, no model saved'`, { what: 'the reload' });
  assert.equal((await profileRows(page)).length, 0, 'the model does not come back from the helper');
  await page.screenshot(path.join(shots, 'live-removed-last-dark.png'), { scheme: 'dark' });
});

copy.cleanup();
console.log(failures ? `\n${failures} scenario(s) FAILED` : `\nall scenarios passed; screenshots in ${shots}`);
process.exit(failures ? 1 : 0);
