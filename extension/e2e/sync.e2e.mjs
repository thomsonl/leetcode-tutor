// End-to-end check of "Sync from LeetCode" in the REAL unpacked extension
// (Playwright's cached Chromium): a leetcode.com problem page is served by the
// browser itself (CDP Fetch fulfils it with panel-fixture.html) and so is
// LeetCode's /graphql/ problem list, scripted per scenario.
//
// Proves: opening a problem page syncs on its own once (the worker is asked
// whether one is due); the button adds only what is missing and keeps hand
// marks and detected solves; a signed-out tab is reported; a second page load
// inside 12 hours does not sync again; with no LeetCode tab open the button
// opens one in the background (served the same way through serveNewTabs),
// syncs once and closes it, signed in or not; the tab order is Progress then
// Settings.
//
// Run with:  node extension/e2e/sync.e2e.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extensionCopy, launch } from './cdp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(here, '..');
const fixture = fs.readFileSync(path.join(here, 'panel-fixture.html'), 'utf8').replace('<head>', '<head><script>window.__nativeFetch = window.fetch.bind(window);</script>');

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

// What the account has accepted, and whether it is signed in.
const account = { signedIn: true, slugs: Array.from({ length: 130 }, (_, i) => `synced-problem-${i}`) };
const graphqlCalls = [];
const loginCalls = [];

const copy = extensionCopy(extensionDir, {});
const browser = await launch({ extensionDir: copy.dir });
try {
  const options = await browser.openPage('about:blank');
  await options.failFetch('http://localhost:8135/*');
  await options.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
  await options.send('Page.navigate', { url: `chrome-extension://${browser.extensionId}/settings.html#progress` });
  await options.waitFor(`document.getElementById('sync-btn')`, { what: 'the Progress tab' });
  const stored = () => browser.serviceWorkerEval(`chrome.storage.local.get(['solvedProblems', 'solvedSyncedAt']).then((s) => s)`);
  const sync = async () => {
    await options.eval(`document.getElementById('sync-status').textContent = ''; document.getElementById('sync-btn').click()`);
    await options.waitFor(`document.getElementById('sync-status').textContent && !/Syncing/.test(document.getElementById('sync-status').textContent)`, { what: 'the sync answer' });
    return options.eval(`document.getElementById('sync-status').textContent`);
  };
  const isColour = (bg, name) => {
    const [r, g, b] = (bg.match(/[\d.]+/g) || []).map(Number);
    return name === 'green' ? g > r + 40 && g > b + 40 : r > g + 80 && r > b + 80;
  };
  const buttonState = () => options.eval(`(() => { const b = document.getElementById('sync-btn'); return { result: b.dataset.result || '', bg: getComputedStyle(b).backgroundColor, visibleNote: document.getElementById('sync-status').getBoundingClientRect().height > 1, beside: document.getElementById('sync-last').textContent, besideRed: document.getElementById('sync-last').dataset.result === 'fail' }; })()`);

  await scenario('the tabs read Problem Sets, Companies, Settings, Changelog', async () => {
    const tabs = await options.eval(`[...document.querySelectorAll('.tab')].map((t) => t.textContent).join()`);
    check(tabs === 'Problem Sets,Companies,Settings,Changelog', tabs);
  });

  // LeetCode as the scenarios script it: one paused request answered through
  // `send`, for a tab opened here or one the extension opened itself.
  const answerLeetCode = async (p, send) => {
    const url = new URL(p.request.url);
    if (url.pathname === '/graphql/') {
      const { query, variables } = JSON.parse(p.request.postData);
      // The login-only check the Progress tab uses to colour its button.
      if (/lcTutorLogin/.test(query)) {
        loginCalls.push(account.signedIn);
        await send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify({ data: { userStatus: { isSignedIn: account.signedIn } } })).toString('base64') });
        return;
      }
      // LeetCode rejects an inline enum string (status: "AC"): it must be a typed variable.
      if (/status:\s*"/.test(query) || !/\$filters: QuestionListFilterInput/.test(query) || variables.filters.status !== 'AC') {
        await send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 400, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from('{"errors":[{"message":"invalid filters"}]}').toString('base64') });
        return;
      }
      graphqlCalls.push(variables.skip);
      // Signed out, the real LeetCode answers isSignedIn false with an empty list.
      const shown = account.signedIn ? account.slugs : [];
      const questions = shown.slice(variables.skip, variables.skip + variables.limit).map((titleSlug) => ({ titleSlug, status: 'ac' }));
      const data = { userStatus: { isSignedIn: account.signedIn }, problemsetQuestionList: { total: shown.length, questions } };
      await send('Fetch.fulfillRequest', {
        requestId: p.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify({ data })).toString('base64'),
      });
      return;
    }
    const isPage = url.pathname.startsWith('/problems/');
    await send('Fetch.fulfillRequest', {
      requestId: p.requestId,
      responseCode: isPage ? 200 : 404,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
      body: Buffer.from(isPage ? fixture : '').toString('base64'),
    });
  };
  // Tabs the extension opens for a sync get the same LeetCode.
  const background = await browser.serveNewTabs({ open: (url) => url.startsWith('https://leetcode.com/'), urlPattern: 'https://leetcode.com/*' }, answerLeetCode);
  const leetcodePages = async () => (await browser.listTargets()).filter((t) => t.type === 'page' && t.url.startsWith('https://leetcode.com/'));

  const openProblem = async (slug) => {
    const tab = await browser.openPage('about:blank');
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: 'https://leetcode.com/*' }] });
    tab.on('Fetch.requestPaused', (p) => answerLeetCode(p, (method, params) => tab.send(method, params)));
    await tab.send('Page.navigate', { url: `https://leetcode.com/problems/${slug}/description/` });
    await tab.waitFor(`document.readyState === 'complete'`, { what: `the ${slug} page` });
    return tab;
  };

  const tab = await openProblem('two-sum');
  await scenario('opening a problem page syncs on its own, 100 at a time', async () => {
    for (let i = 0; i < 40 && !(await stored()).solvedSyncedAt; i += 1) await new Promise((r) => setTimeout(r, 150));
    const s = await stored();
    check(s.solvedSyncedAt, 'no sync time stored');
    check(Object.keys(s.solvedProblems).length === 130, `solved: ${Object.keys(s.solvedProblems).length}`);
    check(s.solvedProblems['synced-problem-0'].synced === true && s.solvedProblems['synced-problem-0'].count === 0, JSON.stringify(s.solvedProblems['synced-problem-0']));
    check(graphqlCalls.join() === '0,100', `pages: ${graphqlCalls}`);
  });

  await scenario('the button adds only what is missing and keeps hand marks and detected solves', async () => {
    await browser.serviceWorkerEval(`chrome.storage.local.get('solvedProblems').then((s) => chrome.storage.local.set({ solvedProblems: { ...s.solvedProblems, 'by-hand': { at: '2026-11-01T00:00:00.000Z', count: 0, manual: true }, 'synced-problem-1': { at: '2026-11-02T00:00:00.000Z', count: 3 } } }))`);
    account.slugs.push('brand-new-solve');
    const text = await sync();
    check(/Added 1 problem from LeetCode \(131 solved there\)/.test(text), text);
    const state = await buttonState();
    check(state.result === 'ok' && isColour(state.bg, 'green') && !state.visibleNote && /^Last synced/.test(state.beside), `green button, no visible text: ${JSON.stringify(state)}`);
    await new Promise((r) => setTimeout(r, 7000));
    check((await buttonState()).result === '', 'the colour goes back after a few seconds');
    const s = (await stored()).solvedProblems;
    check(s['by-hand'].manual === true && s['synced-problem-1'].count === 3 && !s['synced-problem-1'].synced, 'marks changed');
    check(s['brand-new-solve'].synced === true && Object.keys(s).length === 132, `count ${Object.keys(s).length}`);
    check(/Up to date: 131 problems/.test(await sync()), 'a second press adds nothing');
  });

  const syncUi = () => options.eval(`(() => { const b = document.getElementById('sync-btn'); const l = document.getElementById('sync-last'); return { label: b.textContent, disabled: b.disabled, login: b.dataset.login || '', bg: getComputedStyle(b).backgroundColor, last: l.textContent, lastSize: parseFloat(getComputedStyle(l).fontSize), btnSize: parseFloat(getComputedStyle(b).fontSize), lastRight: l.getBoundingClientRect().right, btnLeft: b.getBoundingClientRect().left, lastTop: l.getBoundingClientRect().top, btnTop: b.getBoundingClientRect().top, btnH: b.getBoundingClientRect().height }; })()`);
  const wake = () => options.eval(`window.dispatchEvent(new Event('focus'))`);

  await scenario('Last synced shows just before the button in a smaller font', async () => {
    const ui = await syncUi();
    check(/^Last synced (just now|\d+ min ago)$/.test(ui.last), ui.last);
    check(ui.lastSize < ui.btnSize, `font ${ui.lastSize} vs ${ui.btnSize}`);
    check(ui.btnLeft >= ui.lastRight && ui.btnLeft - ui.lastRight < 24, `gap ${ui.btnLeft - ui.lastRight}`);
    check(Math.abs(ui.lastTop + 8 - (ui.btnTop + ui.btnH / 2)) < 4, 'vertically centred on the button');
    // The button stays put whatever the text says (it used to move a few pixels as minutes passed).
    const lefts = await options.eval(`(() => {
      const l = document.getElementById('sync-last');
      const was = l.textContent;
      const texts = ['Last synced just now', 'Last synced 1 min ago', 'Last synced 59 min ago', 'Last synced 23 h ago', 'Last synced 1 day ago', 'Last synced 30 days ago', 'Last synced 365 days ago', 'Never synced'];
      const out = texts.map((t) => { l.textContent = t; return [t, document.getElementById('sync-btn').getBoundingClientRect().left, l.scrollWidth]; });
      l.textContent = was;
      return out;
    })()`);
    check(new Set(lefts.map((x) => x[1])).size === 1, `the button moves with the text: ${JSON.stringify(lefts)}`);
  });

  await scenario('a signed-out LeetCode tab turns the button red and stops it syncing', async () => {
    account.signedIn = false;
    account.slugs.push('would-be-added');
    await wake();
    await options.waitFor(`document.getElementById('sync-btn').dataset.login === 'out'`, { what: 'the signed-out button' });
    const ui = await syncUi();
    check(ui.label === 'LeetCode not logged in', ui.label);
    check(ui.disabled === true && isColour(ui.bg, 'red'), `disabled red: ${JSON.stringify(ui)}`);
    check(/^Last synced/.test(ui.last), 'still says when it last synced');
    await new Promise((r) => setTimeout(r, 6500));
    const later = await syncUi();
    check(later.login === 'out' && later.label === 'LeetCode not logged in' && isColour(later.bg, 'red'), 'stays red, not just for a few seconds');
    check(!(await stored()).solvedProblems['would-be-added'], 'added while signed out');
  });

  await scenario('signing back in unlocks the button again', async () => {
    account.signedIn = true;
    await wake();
    await options.waitFor(`!document.getElementById('sync-btn').dataset.login`, { what: 'the button to unlock' });
    const ui = await syncUi();
    check(ui.label === 'Sync from LeetCode' && ui.disabled === false, JSON.stringify(ui));
    check(/Added 1 problem/.test(await sync()), 'it syncs again');
  });

  await scenario('a synced problem shows its own tip on the Progress tab', async () => {
    await options.send('Page.reload');
    await options.waitFor(`document.getElementById('sync-btn')`, { what: 'the reloaded tab' });
    const shown = await options.eval(`(async () => { document.querySelector('.node, .group').click(); await new Promise((r) => setTimeout(r, 200)); return [...document.querySelectorAll('.mark')].map((m) => m.title).filter(Boolean).length > 0; })()`);
    check(shown === true, 'no marks in the panel');
  });

  await scenario('a page load inside 12 hours does not sync again', async () => {
    const before = graphqlCalls.length;
    await tab.send('Page.reload');
    await tab.waitFor(`document.readyState === 'complete'`, { what: 'the reload' });
    await new Promise((r) => setTimeout(r, 800));
    check(graphqlCalls.length === before, `${graphqlCalls.length - before} new calls`);
  });

  // From here no LeetCode tab is open: Sync opens one out of sight.
  await tab.send('Page.close').catch(() => {});
  for (let i = 0; i < 40 && (await leetcodePages()).length; i += 1) await new Promise((r) => setTimeout(r, 100));

  await scenario('with no LeetCode tab open, Sync opens one in the background, syncs once and closes it', async () => {
    check((await leetcodePages()).length === 0, 'the problem tab is still open');
    account.slugs.push('from-background');
    const before = graphqlCalls.length;
    const focused = await options.eval(`document.hasFocus()`);
    const text = await sync();
    check(/Added 1 problem from LeetCode/.test(text), text);
    check(background.opened.length === 1 && /^https:\/\/leetcode\.com\/problems\/two-sum\//.test(background.opened[0].url), JSON.stringify(background.opened));
    check(graphqlCalls.length - before === 2, `${graphqlCalls.length - before} list requests: the tab ran the sync it was opened for, not its own as well`);
    for (let i = 0; i < 40 && (await leetcodePages()).length; i += 1) await new Promise((r) => setTimeout(r, 100));
    check((await leetcodePages()).length === 0, 'the background tab was not closed');
    check(await options.eval(`document.visibilityState === 'visible' && document.hasFocus() === ${focused}`), 'the Progress tab was hidden or lost focus');
    check((await stored()).solvedProblems['from-background'].synced === true, 'not stored');
  });

  await scenario('signed out, the background tab is closed and the button says so, until the page is back in view', async () => {
    account.signedIn = false;
    await options.eval(`document.getElementById('sync-btn').click()`);
    await options.waitFor(`document.getElementById('sync-btn').dataset.login === 'out'`, { what: 'the signed-out button' });
    check((await syncUi()).label === 'LeetCode not logged in', (await syncUi()).label);
    for (let i = 0; i < 40 && (await leetcodePages()).length; i += 1) await new Promise((r) => setTimeout(r, 100));
    check((await leetcodePages()).length === 0, 'the background tab was not closed');
    check(background.opened.length === 2, `${background.opened.length} tabs opened`);
    // Nothing open can say it is still signed out, so the button is usable again.
    account.signedIn = true;
    await wake();
    await options.waitFor(`!document.getElementById('sync-btn').dataset.login`, { what: 'the button to unlock' });
  });
} finally {
  await browser.close();
  copy.cleanup && copy.cleanup();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} scenarios passed`);
process.exit(failed ? 1 : 0);
