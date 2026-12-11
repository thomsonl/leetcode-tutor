// End-to-end check of the Settings tab's GitHub card in the REAL unpacked
// extension (Playwright's cached Chromium). GitHub itself is a small stand-in
// installed over the worker's fetch, so nothing reaches github.com.
//
// Proves: the device-code screen says what to do with the code and counts
// down one second at a time; Use on a repo MyLeet cannot reach says why the
// install page opened; Create with a taken name shows the error under the
// field, closes the list and keeps Create ready; Public and Private switch
// the repo at once; with no LeetCode tab open, Sync all runs in a tab it
// opens in the background (served through serveNewTabs) and closes when the
// run is over, or says to sign in to LeetCode; a failed commit says why and
// when it is retried.
//
// Run with:  node extension/e2e/github-settings.e2e.mjs
// Screenshots go to $MYLEET_SHOTS when set.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extensionCopy, launch } from './cdp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(here, '..');
const shots = process.env.MYLEET_SHOTS || '';
const isGreen = (bg) => {
  const [r, g, b] = (bg.match(/[\d.]+/g) || []).map(Number);
  return g > r + 40 && g > b + 40;
};
if (shots) fs.mkdirSync(shots, { recursive: true });

const results = [];
async function scenario(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok   ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The stand-in GitHub, run inside the worker (no Node APIs).
const FAKE = `(() => {
  const state = { authorized: false, requests: [] };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const repo = (name, id, isPrivate) => ({ full_name: name, id, private: isPrivate, default_branch: 'main', permissions: { push: true } });
  let leetcode = repo('student/leetcode', 42, true);
  globalThis.__gh = state;
  const real = globalThis.__realFetch || globalThis.fetch;
  globalThis.__realFetch = real;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'github.com' && url.host !== 'api.github.com') return real(input, init);
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    state.requests.push({ path: url.pathname, method, body });
    const p = url.pathname;
    if (p === '/login/device/code') return json(200, { device_code: 'dev-1', user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 });
    if (p === '/login/oauth/access_token') return json(200, state.authorized ? { access_token: 'tok-1' } : { error: 'authorization_pending' });
    if (p === '/user') return json(200, { login: 'student', id: 7, avatar_url: '' });
    if (p === '/user/installations') return json(200, { total_count: 1 });
    if (p === '/user/repos' && method === 'GET') return json(200, [leetcode]);
    if (p === '/user/repos' && method === 'POST') return json(422, { message: 'name already exists on this account' });
    if (p === '/users/student/repos') return json(200, [{ full_name: 'student/leetcode', private: true }, { full_name: 'student/blog', private: false }]);
    if (p === '/repositories/42' || p === '/repos/student/leetcode') {
      if (method === 'PATCH') leetcode = { ...leetcode, private: body.private };
      return json(200, leetcode);
    }
    if (p === '/repos/student/leetcode/git/trees/main') return json(200, { tree: [] });
    return json(404, { message: 'Not Found' });
  };
  return 'installed';
})()`;

const copy = extensionCopy(extensionDir, { extraHosts: ['https://github.com/*', 'https://api.github.com/*'] });
const browser = await launch({ extensionDir: copy.dir });
try {
  check((await browser.serviceWorkerEval(FAKE)) === 'installed', 'the stand-in GitHub did not install');
  const requests = () => browser.serviceWorkerEval('globalThis.__gh.requests');
  const page = await browser.openPage('about:blank');
  await page.failFetch('http://localhost:8135/*');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.navigate', { url: `chrome-extension://${browser.extensionId}/settings.html#settings` });
  await page.waitFor(`document.querySelector('.gh-connect')`, { what: 'the GitHub card' });
  // window.open is recorded, not followed.
  await page.eval(`window.__opened = []; window.open = (url) => { window.__opened.push(url); return null; }`);
  const shot = async (name) => {
    if (!shots) return;
    await page.eval(`document.getElementById('github-card').scrollIntoView({ block: 'center' })`);
    await page.screenshot(path.join(shots, `${name}.png`), { width: 1280, height: 900 });
  };
  const corner = () => page.eval(`[document.getElementById('github-state-text').textContent, document.getElementById('github-state-sub').textContent]`);

  await scenario('the device-code screen says to enter the code on GitHub and counts down second by second', async () => {
    await page.click('.gh-connect');
    await page.waitFor(`document.querySelector('.gh-code')`, { what: 'the code' });
    const hint = await page.eval(`document.querySelector('.gh-code-hint').textContent`);
    check(/Enter this code on GitHub/.test(hint), hint);
    check((await page.eval(`document.querySelector('.gh-code').textContent`)) === 'WDJB-MJHT', 'wrong code');
    check((await page.eval('window.__opened.at(-1)')) === 'https://github.com/login/device', 'GitHub was not opened');
    await shot('gh-device-code');
    const seen = [];
    for (let i = 0; i < 35; i += 1) {
      const text = await page.eval(`document.querySelector('.gh-expires').textContent`);
      const m = /(\d+):(\d\d)/.exec(text);
      const secs = Number(m[1]) * 60 + Number(m[2]);
      if (seen.at(-1) !== secs) seen.push(secs);
      await sleep(100);
    }
    check(seen.length >= 3, `only ${seen.join(',')}`);
    for (let i = 1; i < seen.length; i += 1) check(seen[i - 1] - seen[i] === 1, `the countdown went ${seen.join(', ')}`);
  });

  await scenario('entering the code connects the account', async () => {
    await browser.serviceWorkerEval('globalThis.__gh.authorized = true');
    await page.waitFor(`document.querySelector('.gh-login') && document.querySelector('.gh-login').textContent === 'student'`, { what: 'the account', timeout: 10000 });
  });

  const openList = async () => {
    await page.eval(`(() => { const i = document.getElementById('github-repo'); if (document.getElementById('github-repo-list').hidden) i.click(); })()`);
    await page.waitFor(`[...document.querySelectorAll('#github-repo-list li')].some((li) => li.textContent === 'student/blog')`, { what: 'the repo list' });
  };
  const choose = (text) => page.eval(`[...document.querySelectorAll('#github-repo-list li')].find((li) => li.textContent.startsWith(${JSON.stringify(text)})).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);

  await scenario('Use on a repo MyLeet cannot reach opens the install page and says why', async () => {
    await openList();
    await choose('student/blog');
    const opened = await page.eval('window.__opened.length');
    await page.click('.gh-go');
    await page.waitFor(`window.__opened.length === ${opened + 1}`, { what: 'the install page' });
    check(/\/apps\/myleet-for-leetcode\/installations\/new$/.test(await page.eval('window.__opened.at(-1)')), 'not the install page');
    await page.waitFor(`document.getElementById('github-state-sub').textContent.includes('Give MyLeet access')`, { what: 'the reason' });
    const [line] = await corner();
    check(line === 'Waiting for access', line);
    await shot('gh-use-needs-access');
  });

  await scenario('Create with a taken name shows the error under the field, closes the list and keeps Create ready', async () => {
    await openList();
    await choose('+ Create');
    await page.eval(`(() => { const i = document.getElementById('github-repo'); i.value = 'leetcode'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await page.click('.gh-go');
    await page.waitFor(`document.querySelector('.gh-field-error')`, { what: 'the field error' });
    const after = await page.eval(`({
      error: document.querySelector('.gh-field-error').textContent,
      below: document.querySelector('.gh-field-error').previousElementSibling.classList.contains('gh-combo-row'),
      listHidden: document.getElementById('github-repo-list').hidden,
      button: document.querySelector('.gh-go').textContent,
      disabled: document.querySelector('.gh-go').disabled,
      value: document.getElementById('github-repo').value,
      sub: document.getElementById('github-state-sub').textContent,
    })`);
    check(after.error === 'You already have a repo named leetcode.', after.error);
    check(after.below, 'the error is not under the field');
    check(after.listHidden, 'the list stayed open');
    check(after.button === 'Create' && !after.disabled, `${after.button} disabled=${after.disabled}`);
    check(after.value === 'leetcode', after.value);
    check(!after.sub.includes('already have'), 'the error is also in the corner');
    await shot('gh-create-taken');
    // Typing another name clears the error.
    await page.eval(`(() => { const i = document.getElementById('github-repo'); i.value = 'leetcode-2'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    check(!(await page.eval(`Boolean(document.querySelector('.gh-field-error'))`)), 'the error stayed after typing');
    await page.eval(`document.getElementById('github-repo').blur()`);
  });

  await scenario('Public and Private switch the repo at once, with no second question', async () => {
    await openList();
    await choose('student/leetcode');
    await page.click('.gh-go');
    await page.waitFor(`[...document.querySelectorAll('.gh-seg .prompt-tab')].length === 4`, { what: 'the repo controls' });
    const pressed = () => page.eval(`[...document.querySelectorAll('.gh-seg')][0].querySelector('[aria-pressed="true"]').textContent`);
    const patchBodies = async () => (await requests()).filter((r) => r.method === 'PATCH').map((r) => r.body.private);
    check((await pressed()) === 'Private', 'not private to start with');
    await page.eval(`[...document.querySelectorAll('.gh-seg')][0].querySelectorAll('.prompt-tab')[1].click()`);
    await page.waitFor(`[...document.querySelectorAll('.gh-seg')][0].querySelector('[aria-pressed="true"]').textContent === 'Public'`, { what: 'public' });
    check(!(await page.eval(`Boolean(document.querySelector('[role="alertdialog"]'))`)), 'a question was shown');
    check(JSON.stringify(await patchBodies()) === '[false]', `GitHub was told once: ${JSON.stringify(await patchBodies())}`);
    await shot('gh-public');
    await page.eval(`[...document.querySelectorAll('.gh-seg')][0].querySelectorAll('.prompt-tab')[0].click()`);
    await page.waitFor(`[...document.querySelectorAll('.gh-seg')][0].querySelector('[aria-pressed="true"]').textContent === 'Private'`, { what: 'private again' });
    check(JSON.stringify(await patchBodies()) === '[false,true]', `and back: ${JSON.stringify(await patchBodies())}`);
  });

  // No LeetCode tab is open: Sync all runs in one the extension opens in the
  // background, served here (no network) with LeetCode as scripted below.
  const leetcode = { signedIn: false, asked: [] };
  const fulfil = (send, p, body, type = 'application/json') =>
    send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: type }], body: Buffer.from(body).toString('base64') });
  const fixture = fs.readFileSync(path.join(here, 'panel-fixture.html'), 'utf8');
  const background = await browser.serveNewTabs({ open: (url) => url.startsWith('https://leetcode.com/'), urlPattern: 'https://leetcode.com/*' }, async (p, send) => {
    const url = new URL(p.request.url);
    if (url.pathname !== '/graphql/') return fulfil(send, p, url.pathname.startsWith('/problems/') ? fixture : '', 'text/html; charset=utf-8');
    const { query, variables } = JSON.parse(p.request.postData);
    if (/lcTutorLogin/.test(query)) return fulfil(send, p, JSON.stringify({ data: { userStatus: { isSignedIn: leetcode.signedIn } } }));
    if (/lcTutorSubmissions/.test(query)) {
      leetcode.asked.push(variables.questionSlug);
      return fulfil(send, p, JSON.stringify({ data: { questionSubmissionList: { submissions: [], hasNext: false, lastKey: null } } }));
    }
    return fulfil(send, p, JSON.stringify({ data: {} }));
  });
  const leetcodePages = async () => (await browser.listTargets()).filter((t) => t.type === 'page' && t.url.startsWith('https://leetcode.com/'));
  const untilClosed = async () => {
    for (let i = 0; i < 100 && (await leetcodePages()).length; i += 1) await sleep(100);
    return (await leetcodePages()).length === 0;
  };

  await scenario('Sync all signed out of LeetCode says to sign in, and closes the tab it opened', async () => {
    await browser.serviceWorkerEval(`chrome.storage.local.set({ solvedProblems: { 'two-sum': { at: '2026-12-01T00:00:00Z', count: 1 } } })`);
    await page.waitFor(`document.querySelector('.gh-sync') && !document.querySelector('.gh-sync').disabled`, { what: 'Sync all enabled' });
    await page.click('.gh-sync');
    await page.waitFor(`document.getElementById('github-state-sub').textContent.includes('Sign in to LeetCode first')`, { what: 'the reason', timeout: 20000 });
    check(background.opened.length === 1, `${background.opened.length} tabs opened`);
    check(await untilClosed(), 'the background tab was not closed');
  });

  await scenario('Sync all with no LeetCode tab runs in a background tab and closes it when done', async () => {
    leetcode.signedIn = true;
    await page.waitFor(`document.querySelector('.gh-sync') && !document.querySelector('.gh-sync').disabled`, { what: 'Sync all enabled' });
    await page.click('.gh-sync');
    for (let i = 0; i < 150 && !leetcode.asked.length; i += 1) await sleep(100);
    check(leetcode.asked.join() === 'two-sum', `submissions asked for: ${leetcode.asked.join()}`);
    check(background.opened.length === 2, `${background.opened.length} tabs opened`);
    check(await untilClosed(), 'the background tab was not closed after the run');
    check(!(await page.eval(`document.getElementById('github-state-sub').textContent`)).includes('LeetCode'), 'a LeetCode error shows');
    // With nothing left, the corner says so (once the run's own note is gone), and Sync all greys out.
    await page.waitFor(`document.getElementById('github-state-sub').textContent === 'Up to date'`, { what: 'Up to date', timeout: 15000 });
    const sync = await page.eval(`(() => { const b = document.querySelector('.gh-sync'); const s = getComputedStyle(b); return { disabled: b.disabled, bg: s.backgroundColor, opacity: s.opacity }; })()`);
    check(sync.disabled && sync.opacity === '1' && !isGreen(sync.bg), `a disabled Sync all still looks green: ${JSON.stringify(sync)}`);
    await shot('gh-up-to-date');
  });

  await scenario('a failed commit says why and when it is retried', async () => {
    const retryAt = new Date(Date.now() + 5 * 60_000).toISOString();
    await browser.serviceWorkerEval(`chrome.storage.local.get('githubSync').then(({ githubSync }) => chrome.storage.local.set({
      githubQueue: [{ slug: 'two-sum', subs: [], at: new Date().toISOString(), tries: 3 }],
      githubSync: { ...githubSync, failed: { at: new Date().toISOString(), error: 'GitHub: Service Unavailable', retryAt: ${JSON.stringify(retryAt)} } },
    }))`);
    // (The Sync all note above stays a few seconds.)
    await page.waitFor(`document.getElementById('github-state-text').textContent === 'Commit failed' && document.getElementById('github-state-sub').textContent.includes('Retrying')`, { what: 'Commit failed', timeout: 10000 });
    const [, sub] = await corner();
    check(/^GitHub: Service Unavailable\. Retrying at \d{1,2}:\d\d\s?[AP]M\.$/.test(sub), sub);
    await shot('gh-commit-failed');
  });
} finally {
  await browser.close();
  copy.cleanup();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} scenarios passed`);
process.exit(failed ? 1 : 0);
