// End-to-end check of "Sync from LeetCode" in the REAL unpacked extension
// (Playwright's cached Chromium): a leetcode.com problem page is served by the
// browser itself (CDP Fetch fulfils it with panel-fixture.html) and so is
// LeetCode's /graphql/ problem list, scripted per scenario.
//
// Proves: with no LeetCode tab open the button says to open one; opening a
// problem page syncs on its own once (the worker is asked whether one is
// due); the button adds only what is missing and keeps hand marks and
// detected solves; a signed-out tab is reported; a second page load inside
// 12 hours does not sync again; the tab order is Progress then Settings.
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

  await scenario('with no LeetCode tab open the button says to open one', async () => {
    const text = await sync();
    check(/Open any LeetCode problem page/.test(text), text);
    const state = await buttonState();
    check(state.result === 'fail' && isColour(state.bg, 'red'), `red button: ${JSON.stringify(state)}`);
    check(/Open any LeetCode problem page/.test(state.beside) && state.besideRed, `the reason shows beside the button: ${JSON.stringify(state)}`);
    check(!(await stored()).solvedProblems, 'nothing is stored');
  });

  const openProblem = async (slug) => {
    const tab = await browser.openPage('about:blank');
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: 'https://leetcode.com/*' }] });
    tab.on('Fetch.requestPaused', async (p) => {
      const url = new URL(p.request.url);
      if (url.pathname === '/graphql/') {
        const { query, variables } = JSON.parse(p.request.postData);
        // The login-only check the Progress tab uses to colour its button.
        if (/lcTutorLogin/.test(query)) {
          loginCalls.push(account.signedIn);
          await tab.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify({ data: { userStatus: { isSignedIn: account.signedIn } } })).toString('base64') });
          return;
        }
        // LeetCode rejects an inline enum string (status: "AC"): it must be a typed variable.
        if (/status:\s*"/.test(query) || !/\$filters: QuestionListFilterInput/.test(query) || variables.filters.status !== 'AC') {
          await tab.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 400, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from('{"errors":[{"message":"invalid filters"}]}').toString('base64') });
          return;
        }
        graphqlCalls.push(variables.skip);
        // Signed out, the real LeetCode answers isSignedIn false with an empty list.
        const shown = account.signedIn ? account.slugs : [];
        const questions = shown.slice(variables.skip, variables.skip + variables.limit).map((titleSlug) => ({ titleSlug, status: 'ac' }));
        const data = { userStatus: { isSignedIn: account.signedIn }, problemsetQuestionList: { total: shown.length, questions } };
        await tab.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify({ data })).toString('base64'),
        });
        return;
      }
      const isPage = url.pathname.startsWith('/problems/');
      await tab.send('Fetch.fulfillRequest', {
        requestId: p.requestId,
        responseCode: isPage ? 200 : 404,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(isPage ? fixture : '').toString('base64'),
      });
    });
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

  const syncUi = () => options.eval(`(() => { const b = document.getElementById('sync-btn'); const l = document.getElementById('sync-last'); return { label: b.textContent, disabled: b.disabled, login: b.dataset.login || '', bg: getComputedStyle(b).backgroundColor, last: l.textContent, lastSize: parseFloat(getComputedStyle(l).fontSize), btnSize: parseFloat(getComputedStyle(b).fontSize), lastLeft: l.getBoundingClientRect().left, btnRight: b.getBoundingClientRect().right, lastTop: l.getBoundingClientRect().top, btnTop: b.getBoundingClientRect().top, btnH: b.getBoundingClientRect().height }; })()`);
  const wake = () => options.eval(`window.dispatchEvent(new Event('focus'))`);

  await scenario('Last synced shows beside the button in a smaller font', async () => {
    const ui = await syncUi();
    check(/^Last synced (just now|\d+ min ago)$/.test(ui.last), ui.last);
    check(ui.lastSize < ui.btnSize, `font ${ui.lastSize} vs ${ui.btnSize}`);
    check(ui.lastLeft >= ui.btnRight && ui.lastLeft - ui.btnRight < 24, `gap ${ui.lastLeft - ui.btnRight}`);
    check(Math.abs(ui.lastTop + 8 - (ui.btnTop + ui.btnH / 2)) < 4, 'vertically centred on the button');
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
} finally {
  await browser.close();
  copy.cleanup && copy.cleanup();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} scenarios passed`);
process.exit(failed ? 1 : 0);
