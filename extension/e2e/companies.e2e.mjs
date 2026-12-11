// End-to-end check of the Companies tab in the REAL unpacked extension
// (Playwright's cached Chromium). The daily snapshot on raw.githubusercontent.com
// is answered by the browser itself (CDP Fetch), so no network is needed.
//
// Proves: the tabs read Problem Sets, Companies, Settings, Changelog; the grid
// shows the featured companies (Meta for "facebook"); search finds any company;
// a click replaces the grid with the problem list, most asked first, with
// solved marks, no percent signs and a link to each problem; the sort buttons
// reorder with the tie breaks; Back returns to the grid; reopening the tab
// fetches only version.json when its date is not newer; newer lists replace the
// grid in place; offline the last download stays, and with none the lists
// shipped with the extension are used.
//
// Run with:  node extension/e2e/companies.e2e.mjs
// Screenshots land in $LC_E2E_SHOTS (default /tmp/lc-companies-shots).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extensionCopy, launch } from './cdp.mjs';
import { LEETCODE_ICONS } from '../shared/company-leetcode-icons.js';
import { COMPANY_ICONS } from '../shared/company-icon-map.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(here, '..');
const shots = process.env.LC_E2E_SHOTS || '/tmp/lc-companies-shots';
fs.mkdirSync(shots, { recursive: true });

const row = (id, slug, title, d, f) => [id, slug, title, d, f];
const INDEX = { schema: 1, generatedAt: '2026-12-01T00:00:00Z', companies: [
  { slug: 'google', name: 'Google', count: 6 }, { slug: 'facebook', name: 'Facebook', count: 3 }, { slug: 'amazon', name: 'Amazon', count: 2 },
  { slug: 'goldman-sachs', name: 'Goldman Sachs', count: 2 }, { slug: 'zebra', name: 'Zebra', count: 1 },
  { slug: 'dxc', name: 'DXC Technology', count: 1 },
] };
const GOOGLE = { schema: 1, slug: 'google', name: 'Google', timeframes: { all: [
  row(1, 'two-sum', 'Two Sum', 'E', 100), row(4, 'median-of-two-sorted-arrays', 'Median of Two Sorted Arrays', 'H', 74),
  row(3, 'longest-substring-without-repeating-characters', 'Longest Substring Without Repeating Characters', 'M', 74),
  row(2, 'add-two-numbers', 'Add Two Numbers', 'M', 74), row(9, 'palindrome-number', 'Palindrome Number', 'E', 40), row(14, 'longest-common-prefix', 'Longest Common Prefix', 'E', 40),
] } };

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
const check = (c, m) => {
  if (!c) throw new Error(m);
};

const copy = extensionCopy(extensionDir, {});
const browser = await launch({ extensionDir: copy.dir });
try {
  await browser.serviceWorkerEval(`chrome.storage.local.set({ solvedProblems: { 'two-sum': { at: '2026-11-01T00:00:00.000Z', count: 1 }, 'add-two-numbers': { at: '2026-11-02T00:00:00.000Z', count: 2 } } })`);
  // The snapshot "on GitHub": version.json carries its date, companies.json every list.
  // Its dates are later than the copy shipped with the extension, so the first open downloads it.
  let snapshot = { generatedAt: '2030-01-01T00:00:00.000Z', index: INDEX };
  let failDownloads = false;
  let holdVersion = null; // a promise that delays the answer to version.json
  const served = []; // file names GitHub was asked for
  const bundleOf = (s) => ({
    schema: 1,
    generatedAt: s.generatedAt,
    companies: s.index.companies,
    lists: Object.fromEntries(s.index.companies.map((c) => [c.slug, { timeframes: c.slug === 'google' ? GOOGLE.timeframes : { all: [row(1, 'two-sum', 'Two Sum', 'E', 50)] } }])),
  });
  async function open(hash, { waitForSnapshot = true } = {}) {
    const page = await browser.openPage('about:blank');
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://raw.githubusercontent.com/*' }, { urlPattern: 'http://localhost:8135/*' }] });
    page.on('Fetch.requestPaused', async (p) => {
      const url = new URL(p.request.url);
      if (url.host === 'localhost:8135') return void (await page.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'ConnectionRefused' }));
      const name = url.pathname.split('/').pop();
      served.push(name);
      if (name === 'version.json' && holdVersion) await holdVersion;
      const body = name === 'version.json' ? { schema: 1, generatedAt: snapshot.generatedAt } : name === 'companies.json' ? bundleOf(snapshot) : null;
      if (failDownloads || !body) return void (await page.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 500, responseHeaders: [], body: '' }));
      await page.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }], body: Buffer.from(JSON.stringify(body)).toString('base64') });
    });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 1, mobile: false });
    const url = `chrome-extension://${browser.extensionId}/settings.html${hash}`;
    await page.send('Page.navigate', { url });
    await page.waitFor(`document.getElementById('tab-companies') && document.readyState === 'complete'`, { what: 'the options page' });
    if (waitForSnapshot) {
      // Until the snapshot is the local copy, the tab shows the shipped lists; then it starts clean from it.
      const saved = `chrome.storage.local.get('companyDataVersion').then((v) => (v.companyDataVersion || {}).generatedAt === ${JSON.stringify(snapshot.generatedAt)})`;
      if (!(await page.eval(saved))) {
        if (!hash.startsWith('#companies')) await page.eval(`document.getElementById('tab-companies').click()`);
        await page.waitFor(saved, { what: 'the snapshot saved locally' });
        page.close();
        return open(hash, { waitForSnapshot: false });
      }
    }
    return page;
  }
  const rows = (page) => page.eval(`[...document.querySelectorAll('.problem-link')].map((a) => a.querySelector('.problem-title').textContent)`);

  await scenario('the tabs are Problem Sets, Companies, Settings and Changelog', async () => {
    const page = await open('');
    const tabs = await page.eval(`[...document.querySelectorAll('.tab')].map((t) => t.textContent).join('|')`);
    check(tabs === 'Problem Sets|Companies|Settings|Changelog', tabs);
    page.close();
  });

  await scenario('the grid shows featured companies as letter tiles, Meta for facebook, and search finds the rest', async () => {
    const page = await open('#companies');
    await page.waitFor(`document.querySelector('.company')`, { what: 'the grid' });
    const names = await page.eval(`[...document.querySelectorAll('.company-name')].map((n) => n.textContent).join('|')`);
    check(names === 'Google|Meta|Amazon|Goldman Sachs', `the first view lists only companies with a logo, not Zebra: ${names}`);
    check(await page.eval(`[...document.querySelectorAll('.company-tile img')].every((i) => i.src.startsWith('chrome-extension://') && i.naturalWidth > 0)`), 'logos are extension files and they load');
    check(await page.eval(`document.querySelector('.company[data-slug="google"] .company-tile img') !== null`), 'Google has its logo');
    check(await page.eval(`[...document.querySelectorAll('.company-name')].every((n) => n.title === n.textContent)`), 'a name cut short can be read in full on hover');
    await page.screenshot(path.join(shots, 'companies-grid.png'), { width: 1100, height: 700 });
    await page.type('#company-search', 'zeb');
    await page.waitFor(`document.querySelectorAll('.company').length === 1`, { what: 'one search result' });
    check((await page.eval(`document.querySelector('.company-name').textContent`)) === 'Zebra', 'Zebra found');
    await page.screenshot(path.join(shots, 'companies-letters.png'), { width: 1100, height: 400 });
    // An acronym keeps its own letters on the tile, and they fit it.
    await page.type('#company-search', 'dxc');
    await page.waitFor(`document.querySelector('.company-name')?.textContent === 'DXC Technology'`, { what: 'DXC found' });
    const tile = await page.eval(`(() => { const t = document.querySelector('.company-tile'); const r = document.createRange(); r.selectNodeContents(t); const a = r.getBoundingClientRect(); const b = t.getBoundingClientRect(); return { text: t.textContent, fits: a.left >= b.left + 4 && a.right <= b.right - 4 }; })()`);
    check(tile.text === 'DXC' && tile.fits, `the DXC tile: ${JSON.stringify(tile)}`);
    await page.screenshot(path.join(shots, 'companies-acronym.png'), { width: 1100, height: 400 });
    await page.type('#company-search', 'qqq');
    await page.waitFor(`document.querySelector('.company-grid-box .help')`, { what: 'the empty message' });
    page.close();
  });

  await scenario('a click shows the list, most asked first, ties by difficulty then number, solved marked, no percent signs', async () => {
    const page = await open('#companies');
    await page.waitFor(`document.querySelector('.company[data-slug="google"]')`, { what: 'Google' });
    await page.click('.company[data-slug="google"]');
    await page.waitFor(`document.querySelector('.problem-link')`, { what: 'the list' });
    check(await page.eval(`!document.querySelector('.company')`), 'the icons are gone');
    const titles = await rows(page);
    check(titles.join('|') === ['1. Two Sum', '2. Add Two Numbers', '3. Longest Substring Without Repeating Characters', '4. Median of Two Sorted Arrays', '9. Palindrome Number', '14. Longest Common Prefix'].join('|'), titles.join('|'));
    const text = await page.eval(`document.querySelector('.problem-list').textContent`);
    check(!text.includes('%'), 'no percent signs');
    const marks = await page.eval(`[...document.querySelectorAll('.problem-link')].map((a) => a.querySelector('.problem-check').textContent)`);
    check(marks.join('|') === '✓|✓||||', marks.join('|'));
    const levels = await page.eval(`[...document.querySelectorAll('.problem-level')].map((n) => n.textContent + ':' + (n.scrollWidth <= n.clientWidth)).join('|')`);
    check(levels === 'Easy:true|Medium:true|Medium:true|Hard:true|Easy:true|Easy:true', `difficulty in full words, as on Problem Sets, and not cut: ${levels}`);
    const href = await page.eval(`document.querySelector('.problem-link').href`);
    check(href === 'https://leetcode.com/problems/two-sum/', href);
    await page.screenshot(path.join(shots, 'companies-list.png'), { width: 1100, height: 700 });
    page.close();
  });

  await scenario('the sort buttons reorder with the tie breaks, and a second press reverses', async () => {
    const page = await open('#companies');
    await page.waitFor(`document.querySelector('.company[data-slug="google"]')`, { what: 'Google' });
    await page.click('.company[data-slug="google"]');
    await page.waitFor(`document.querySelector('.problem-link')`, { what: 'the list' });
    await page.click('.sort-btn[data-sort="difficulty"]');
    check((await rows(page)).map((t) => t.split('.')[0]).join(',') === '1,9,14,2,3,4', 'difficulty ascending: easy first, then most asked, then number');
    await page.click('.sort-btn[data-sort="difficulty"]');
    check((await rows(page)).map((t) => t.split('.')[0]).join(',') === '4,2,3,1,9,14', 'difficulty descending');
    await page.click('.sort-btn[data-sort="frequency"]');
    check((await rows(page)).map((t) => t.split('.')[0]).join(',') === '1,2,3,4,9,14', 'frequency again');
    await page.click('.sort-btn[data-sort="frequency"]');
    check((await rows(page)).map((t) => t.split('.')[0]).join(',') === '9,14,2,3,4,1', 'frequency ascending');
    page.close();
  });

  await scenario('Back returns to the grid', async () => {
    const page = await open('#companies');
    await page.waitFor(`document.querySelector('.company[data-slug="google"]')`, { what: 'Google' });
    await page.click('.company[data-slug="google"]');
    await page.waitFor(`document.querySelector('.problem-link')`, { what: 'the list' });
    check(await page.eval(`location.hash === '#companies/google' && document.title === 'MyLeet: Companies'`), 'the address names the company and the title the tab');
    await page.click('#companies-back');
    await page.waitFor(`document.querySelector('.company')`, { what: 'the grid again' });
    check(await page.eval(`location.hash === '#companies'`), 'the address drops the company');
    page.close();
  });

  await scenario('an address naming a company opens it, a tab click keeps it, and #companies shows the grid', async () => {
    const page = await open('#companies/google');
    await page.waitFor(`document.querySelector('.problem-link')`, { what: 'Google from the address' });
    check(await page.eval(`document.querySelector('.company-back') !== null && location.hash === '#companies/google'`), 'Google is open');
    await page.eval(`document.getElementById('tab-settings').click()`);
    check(await page.eval(`document.title === 'MyLeet: Settings' && location.hash === ''`), 'Settings has its own title and address');
    await page.eval(`document.getElementById('tab-companies').click()`);
    await page.waitFor(`document.querySelector('.problem-link')`, { what: 'Google kept across tabs' });
    check(await page.eval(`location.hash === '#companies/google'`), `a tab click keeps the open company: ${await page.eval('location.hash')}`);
    await page.eval(`location.hash = '#companies'`);
    await page.waitFor(`document.querySelector('.company') && !document.querySelector('.problem-link')`, { what: 'the grid from the address' });
    await page.eval(`location.hash = '#companies/nope'`);
    await page.waitFor(`location.hash === '#companies'`, { what: 'an unknown company falls back to the grid' });
    check(await page.eval(`document.querySelector('.company') !== null`), 'the grid shows');
    page.close();
  });

  await scenario('the first view holds only what fits on one screen, with no scrolling, and follows the window size', async () => {
    const slugs = [...new Set([...LEETCODE_ICONS, ...Object.keys(COMPANY_ICONS)])];
    snapshot = { generatedAt: '2030-01-02T00:00:00.000Z', index: { schema: 1, companies: slugs.map((slug, i) => ({ slug, name: slug.replace(/-/g, ' '), count: slugs.length - i })) } };
    const page = await open('#companies');
    await page.waitFor(`document.querySelectorAll('.company').length > 0`, { what: 'the grid' });
    const metrics = () => page.eval(`({ n: document.querySelectorAll('.company').length, scroll: document.scrollingElement.scrollHeight - window.innerHeight })`);
    check(await page.eval(`[...document.querySelectorAll('.company-tile')].every((t) => t.querySelector('img'))`), 'every tile in the first view has a real logo, never letters');
    const small = await metrics();
    check(small.n > 0 && small.n < 300 && small.scroll <= 1, `fits one screen at 900 high: ${JSON.stringify(small)}`);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 1500, deviceScaleFactor: 1, mobile: false });
    await page.waitFor(`document.querySelectorAll('.company').length > ${small.n}`, { what: 'more tiles on a taller window' });
    const tall = await metrics();
    check(tall.scroll <= 1, `still no scrolling when taller: ${JSON.stringify(tall)}`);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 600, deviceScaleFactor: 1, mobile: false });
    await page.waitFor(`document.querySelectorAll('.company').length < ${tall.n}`, { what: 'fewer tiles on a shorter window' });
    check((await metrics()).scroll <= 1, 'no scrolling when shorter');
    await page.screenshot(path.join(shots, 'companies-fit.png'), { width: 1100, height: 900 });
    page.close();
  });

  await scenario('opening the tab again with the same date on GitHub fetches only version.json', async () => {
    snapshot = { generatedAt: '2030-01-03T00:00:00.000Z', index: INDEX };
    const page = await open('#companies');
    await page.waitFor(`document.querySelector('.company')`, { what: 'the grid' });
    await new Promise((r) => setTimeout(r, 500));
    served.length = 0;
    await page.eval(`document.getElementById('tab-progress').click()`);
    await page.eval(`document.getElementById('tab-companies').click()`);
    await page.waitFor(`document.querySelector('.company')`, { what: 'the grid again' });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !served.length) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 500));
    check(JSON.stringify(served) === '["version.json"]', `only the date is fetched: ${JSON.stringify(served)}`);
    page.close();
  });

  await scenario('newer lists on GitHub replace the grid in place, keeping the search text and focus', async () => {
    let release;
    holdVersion = new Promise((r) => {
      release = r;
    });
    const page = await open('#companies', { waitForSnapshot: false });
    await page.waitFor(`document.getElementById('company-search') && document.querySelector('.company')`, { what: 'the grid' });
    await page.eval(`(() => { const s = document.getElementById('company-search'); s.focus(); s.value = 'newc'; s.dispatchEvent(new Event('input')); })()`);
    await page.waitFor(`/No company matches/.test(document.querySelector('.company-grid-box').textContent)`, { what: 'no match yet' });
    snapshot = { generatedAt: '2030-01-04T00:00:00.000Z', index: { ...INDEX, companies: [...INDEX.companies, { slug: 'newco', name: 'Newco', count: 1 }] } };
    release();
    holdVersion = null;
    await page.waitFor(`[...document.querySelectorAll('.company')].some((c) => /Newco/.test(c.textContent))`, { what: 'the new company' });
    check(await page.eval(`document.activeElement && document.activeElement.id === 'company-search' && document.activeElement.value === 'newc'`), 'the search box keeps its text and focus');
    const saved = await page.eval(`chrome.storage.local.get('companyDataVersion').then((v) => v.companyDataVersion.generatedAt)`);
    check(saved === '2030-01-04T00:00:00.000Z', `the new date is saved: ${saved}`);
    page.close();
  });

  await scenario('offline, the tab keeps the lists it downloaded last', async () => {
    failDownloads = true;
    const page = await open('#companies', { waitForSnapshot: false });
    await page.waitFor(`document.getElementById('company-search') && document.querySelector('.company')`, { what: 'the grid' });
    await page.eval(`(() => { const s = document.getElementById('company-search'); s.value = 'newco'; s.dispatchEvent(new Event('input')); })()`);
    await page.waitFor(`[...document.querySelectorAll('.company')].some((c) => /Newco/.test(c.textContent))`, { what: 'the downloaded company' });
    check(await page.eval(`!document.querySelector('#panel-companies [role="alert"]')`), 'no error is shown');
    failDownloads = false;
    page.close();
  });

  await scenario('with nothing downloaded and GitHub failing, the lists shipped with the extension still work', async () => {
    await browser.serviceWorkerEval(`chrome.storage.local.get(null).then((all) => chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('companyData'))))`);
    failDownloads = true;
    const page = await open('#companies', { waitForSnapshot: false });
    await page.waitFor(`document.querySelector('.company')`, { what: 'the grid from the bundled lists' });
    check(await page.eval(`!document.querySelector('#panel-companies [role="alert"]')`), 'no error is shown');
    // A company opens from the bundled copy too.
    await page.eval(`document.querySelector('.company').click()`);
    await page.waitFor(`document.querySelector('#panel-companies .problem-list li')`, { what: 'the problem list' });
    failDownloads = false;
    page.close();
  });
} finally {
  await browser.close();
  copy.cleanup();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} scenarios passed`);
process.exit(failed ? 1 : 0);
