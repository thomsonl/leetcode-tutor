#!/usr/bin/env node
// demo/preview.mjs - plays the extension preview in a real, visible Chrome for
// Testing window with the unpacked extension, for a screen recording.
//
//   node demo/preview.mjs                 manual pace: Enter starts each scene
//   node demo/preview.mjs --auto          every scene waits its speaking time
//   node demo/preview.mjs --scene=optimal,progress   only those scenes
//   node demo/preview.mjs --shots=DIR     also save 1280x800 store screenshots into DIR
//   node demo/preview.mjs --headless      no window (smoke test of the extension pages)
//
// It drives the REAL leetcode.com in its own profile (demo/.profile, gitignored),
// so you sign in as the test account once and the sign-in is kept. The first
// run also needs a model chosen in Settings (it stays in the profile). It makes
// real submissions on that account: use thomson_test, never a real one.
// The installation preview is a separate script: demo/install-preview.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from '../extension/e2e/cdp.mjs';
import { SCENES, BRUTE_FORCE, OPTIMAL, QUESTIONS } from './scenes.mjs';
import { ask, announce, closePrompt, finishScene, parseArgs, sleep } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PROBLEM = 'https://leetcode.com/problems/two-sum/';
const HOST = 'document.getElementById("lc-tutor-panel-host")';

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(fs.readFileSync(import.meta.filename, 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(0);
}

const browser = await launch({
  extensionDir: path.resolve(here, '..', 'extension'),
  profileDir: path.join(here, '.profile'),
  headless: opts.headless,
  args: ['--window-size=1440,900', '--force-device-scale-factor=1', '--enable-unsafe-extension-debugging'],
});
process.once('SIGINT', async () => {
  await browser.close();
  process.exit(130);
});

let page = null;

// Saves a 1280x800 PNG of `target` (the store's screenshot size) when --shots
// is given. The page is laid out at that size for the capture only, then put
// back, so the recording is not disturbed for more than a moment.
async function shot(target, name) {
  if (!opts.shots) return;
  fs.mkdirSync(opts.shots, { recursive: true });
  await target.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await target.send('Emulation.setScrollbarsHidden', { hidden: true });
  await sleep(700);
  const { data } = await target.send('Page.captureScreenshot', { format: 'png' });
  await target.send('Emulation.setScrollbarsHidden', { hidden: false });
  await target.send('Emulation.clearDeviceMetricsOverride');
  const file = path.join(opts.shots, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  console.log(`  saved ${file}`);
}

// ---- the real page ----------------------------------------------------------

// Types `code` into LeetCode's Monaco editor a few characters at a time, so a
// recording shows it being written.
async function typeCode(code) {
  const pick = `(() => monaco.editor.getEditors().find((e) => { const r = e.getDomNode().getBoundingClientRect(); return r.width > 0 && r.height > 0; }))()`;
  const lang = await page.eval(`${pick}.getModel().getLanguageId()`);
  if (lang !== 'python') throw new Error(`the editor is on "${lang}": switch LeetCode to Python3 first, then run again`);
  for (let i = 0; i <= code.length; i += 4) {
    await page.eval(`${pick}.getModel().setValue(${JSON.stringify(code.slice(0, i))})`);
    await sleep(25);
  }
  await page.eval(`${pick}.getModel().setValue(${JSON.stringify(code)})`);
}

// Clicks Submit and waits for LeetCode's verdict ("Accepted", "Wrong Answer"...).
async function submit() {
  await page.eval(`(() => { const old = document.querySelector('[data-e2e-locator="submission-result"]'); if (old) old.remove(); })()`);
  await page.eval(`document.querySelector('[data-e2e-locator="console-submit-button"]').click()`);
  const verdict = await page.waitFor(`document.querySelector('[data-e2e-locator="submission-result"]')?.textContent?.trim()`, { timeout: 60000, what: 'the verdict' });
  console.log(`  LeetCode says: ${verdict}`);
  return verdict;
}

// How much text the Tutor panel holds. A reply is done when this stops growing.
const panelSize = () => page.eval(`(${HOST} && ${HOST}.shadowRoot ? ${HOST}.shadowRoot.textContent.length : 0)`);

async function waitForTutor({ minMs = 4000, quietMs = 3500, maxMs = 150000 } = {}) {
  const start = Date.now();
  const before = await panelSize();
  let last = before;
  let lastChange = Date.now();
  for (;;) {
    await sleep(500);
    const now = await panelSize();
    if (now !== last) {
      last = now;
      lastChange = Date.now();
    }
    const grown = now > before;
    if (grown && Date.now() - start > minMs && Date.now() - lastChange > quietMs) return;
    if (Date.now() - start > maxMs) {
      console.log('  (the Tutor did not finish in time: is a model chosen in Settings?)');
      return;
    }
  }
}

// The Tutor tab selects on pointerdown, like LeetCode's own tabs.
async function openTutorTab() {
  const ok = await page.eval(`(() => {
    const el = [...document.querySelectorAll('[data-lc-tutor-button], .flexlayout__tab_button')].find((e) => /^\\s*tutor/i.test(e.textContent));
    if (!el) return false;
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }));
    return true;
  })()`);
  if (!ok) throw new Error('no Tutor tab on the page: is the extension loaded and is a helper or model set up?');
  await sleep(800);
}

async function typeInPanel(text) {
  const set = (value) => page.eval(`(() => {
    const box = ${HOST}.shadowRoot.querySelector('textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, ${JSON.stringify(value)});
    box.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  for (let i = 1; i <= text.length; i += 1) {
    await set(text.slice(0, i));
    await sleep(45);
  }
  await sleep(400);
  await page.eval(`${HOST}.shadowRoot.querySelector('button[aria-label="Send"]').click()`);
}

// ---- extension pages --------------------------------------------------------

async function openExtensionPage(hash) {
  const tab = await browser.openPage(`chrome-extension://${browser.extensionId}/settings.html${hash}`);
  await tab.send('Page.bringToFront');
  return tab;
}

// Scrolls a page top to bottom and back slowly enough to read.
async function slowScroll(tab, seconds) {
  const steps = seconds * 20;
  const max = await tab.eval('document.documentElement.scrollHeight - innerHeight');
  if (max <= 0) return sleep(seconds * 1000);
  for (let i = 0; i <= steps; i += 1) {
    await tab.eval(`scrollTo(0, ${Math.round((max * i) / steps)})`);
    await sleep(50);
  }
  await sleep(600);
  await tab.eval('scrollTo(0, 0)');
}

// ---- setup ------------------------------------------------------------------

async function openProblem() {
  page = await browser.openPage(PROBLEM);
  await page.send('Page.bringToFront');
  for (;;) {
    const ready = await page.eval(`Boolean(document.querySelector('[data-e2e-locator="console-submit-button"]')) && typeof monaco !== 'undefined'`).catch(() => false);
    if (ready) return;
    console.log('\nThe problem page is not ready (not signed in, a Cloudflare check, or still loading).');
    await ask('Fix it in the window (sign in as thomson_test, set Python3), then press Enter ');
    await page.send('Page.navigate', { url: PROBLEM });
    await sleep(4000);
  }
}

async function checkModel() {
  const saved = await browser.serviceWorkerEval(`chrome.storage.local.get(null).then((all) => JSON.stringify(Object.keys(all)))`).catch(() => '[]');
  console.log(`Extension storage keys: ${saved}`);
}

// ---- scenes -----------------------------------------------------------------

const play = {
  'brute-force': async () => {
    await openProblem();
    await typeCode(BRUTE_FORCE);
    await sleep(1200);
    await submit();
  },
  'wrong-answer': async () => {
    await waitForTutor({ minMs: 1000 });
    await openTutorTab();
    await sleep(6000);
    await shot(page, 'shot-1-tutor-reply');
  },
  ask: async () => {
    for (const question of QUESTIONS) {
      await typeInPanel(question);
      await waitForTutor();
      await sleep(1500);
    }
    await shot(page, 'shot-2-hint');
  },
  optimal: async () => {
    await typeCode(OPTIMAL);
    await sleep(1200);
    await submit();
    await waitForTutor({ minMs: 6000 });
    await sleep(5000);
    await shot(page, 'shot-3-accepted-next-problem');
  },
  progress: async () => {
    // The panel's graph button opens the progress popup, as a user would.
    const popup = await page
      .eval(`(() => { const b = ${HOST}.shadowRoot.querySelector('.progress-open'); if (!b) return false; b.click(); return true; })()`)
      .catch(() => false);
    if (popup) {
      await sleep(5000);
      await shot(page, 'shot-4-progress-popup');
    }
    const tab = await openExtensionPage('#progress');
    await sleep(1500);
    await shot(tab, 'shot-5-progress-page');
    await slowScroll(tab, 6);
  },
  settings: async () => {
    const tab = await openExtensionPage('');
    await sleep(1500);
    await shot(tab, 'shot-6-settings');
    await slowScroll(tab, 12);
  },
};

const chosen = SCENES.filter((s) => !opts.only || opts.only.includes(s.id));
try {
  if (opts.headless) console.log('Headless: the LeetCode scenes cannot run without a sign-in, only progress and settings.');
  await checkModel();
  for (const scene of chosen) {
    if (opts.headless && !['progress', 'settings'].includes(scene.id)) continue;
    await announce(scene, opts);
    const t0 = Date.now();
    if (opts.headless && scene.id === 'progress') page = { eval: async () => false };
    await play[scene.id]();
    await finishScene(scene, opts, Date.now() - t0);
  }
  console.log('\nDone. The window stays open: press Enter to close it.');
  if (!opts.headless) await ask('');
} finally {
  closePrompt();
  await browser.close();
}
