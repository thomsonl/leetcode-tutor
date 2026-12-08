#!/usr/bin/env node
// demo/live-window.mjs - opens the extension from this checkout in a visible
// Playwright Chromium window, on the REAL leetcode.com, with the REAL helper
// installed into a private home. For manual end-to-end testing.
//
//   node demo/live-window.mjs
//
// Everything lives under ~/.local/share/myleet-live (override with
// MYLEET_LIVE_DIR), so sign-ins (LeetCode, GitHub), the saved model and the
// extension id survive a relaunch. The extension copy is refreshed from the
// checkout on every launch. Nothing touches the real browsers or the real
// helper: the relay runs on its own port (MYLEET_LIVE_PORT, default 8235) and
// every helper file sits in the private home. MYLEET_LIVE_GRANT_GITHUB=1 and
// MYLEET_LIVE_ALLOW_LOCAL=1: see below.
//
// Writes "ready <debug port>" to <dir>/live.log once the window is up, and
// exits when the window is closed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from '../extension/e2e/cdp.mjs';
import { install, layout } from '../helper/install.js';
import { HOST_NAME } from '../helper/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const extensionDir = path.join(repo, 'extension');
const root = process.env.MYLEET_LIVE_DIR || path.join(os.homedir(), '.local', 'share', 'myleet-live');
const relayPort = Number(process.env.MYLEET_LIVE_PORT || 8235);
const debugPort = Number(process.env.MYLEET_LIVE_DEBUG_PORT || 9321);
const dirs = { ext: path.join(root, 'extension'), profile: path.join(root, 'profile'), home: path.join(root, 'home'), data: path.join(root, 'data') };
// A browser from an earlier launch that still holds the profile would take
// this launch over (Chromium hands it to the running instance) and the script
// would report a window that is not this one: stop and say so instead. Its
// SingletonLock points at "<host>-<pid>"; a lock whose process is gone is
// stale and Chromium clears it itself.
function lockHolder(profile) {
  let target;
  try {
    target = fs.readlinkSync(path.join(profile, 'SingletonLock'));
  } catch {
    return null;
  }
  const m = /^(.*)-(\d+)$/.exec(target);
  if (!m || m[1] !== os.hostname()) return null;
  const pid = Number(m[2]);
  try {
    process.kill(pid, 0);
    return pid;
  } catch (err) {
    return err.code === 'EPERM' ? pid : null;
  }
}
const holder = lockHolder(dirs.profile);
if (holder) {
  console.error(`A browser (pid ${holder}) still has the profile ${dirs.profile} open. Close that window first, then run this again.`);
  process.exit(1);
}
const portTaken = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(1500) }).then(
  () => true,
  () => false
);
if (portTaken) {
  console.error(`Something already answers on debug port ${debugPort} (most likely the live window from an earlier launch). Close it first, or set MYLEET_LIVE_DEBUG_PORT.`);
  process.exit(1);
}

for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
const log = path.join(root, 'live.log');
fs.writeFileSync(log, '');
const say = (line) => {
  fs.appendFileSync(log, `${line}\n`);
  console.log(line);
};

// A fixed folder keeps the unpacked extension's id stable across launches.
// MYLEET_LIVE_KEEP_COPY=1 reuses the copy as it is (to try a patch made
// there without touching the checkout).
const keepCopy = process.env.MYLEET_LIVE_KEEP_COPY === '1' && fs.existsSync(path.join(dirs.ext, 'manifest.json'));
if (!keepCopy) {
  fs.rmSync(dirs.ext, { recursive: true, force: true });
  fs.cpSync(extensionDir, dirs.ext, {
    recursive: true,
    filter: (src) => !/[\\/](e2e|node_modules|web-ext-artifacts)([\\/]|$)/.test(`/${path.relative(extensionDir, src)}`),
  });
  const manifestPath = path.join(dirs.ext, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.permissions = [...new Set([...(manifest.permissions || []), 'nativeMessaging'])];
  // MYLEET_LIVE_GRANT_GITHUB=1 grants GitHub access up front, so Connect does
  // not stop at the browser's permission prompt (for scripted runs only; a
  // manual test should leave it off to see the real prompt).
  const extraHosts = [`http://localhost:${relayPort}/*`, ...(process.env.MYLEET_LIVE_GRANT_GITHUB === '1' ? ['https://github.com/*', 'https://api.github.com/*'] : [])];
  manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), ...extraHosts])];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  // Content scripts and the worker reach the relay directly, so the copy's
  // relay address itself points at this window's port.
  for (const file of ['content.js', 'panel.js', 'settings.js', 'shared/tutor-service.js']) {
    const target = path.join(dirs.ext, file);
    fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replaceAll('http://localhost:8135', `http://localhost:${relayPort}`));
  }
  // Chrome keeps the extension's background worker code across launches while
  // the version number stays the same, so a fresh copy would still run the
  // old worker (seen live: Settings showed a prompt the checkout no longer
  // had). Dropping the profile's worker and code caches makes it load the
  // copy; sign-ins and extension storage live elsewhere and stay.
  for (const cache of ['Service Worker', 'Code Cache']) fs.rmSync(path.join(dirs.profile, 'Default', cache), { recursive: true, force: true });
}

const env = {
  CAPTURE_PORT: String(relayPort),
  CAPTURE_LOG_PATH: path.join(dirs.data, 'captures.jsonl'),
  LEETCODE_CAPTURES_FILE: path.join(dirs.data, 'captures.jsonl'),
  LEETCODE_CAPTURE_SETTINGS: path.join(dirs.data, 'settings.json'),
  LEETCODE_COMPANION_STATE_FILE: path.join(dirs.data, 'state.json'),
  LEETCODE_COMPANION_SCRATCH: path.join(dirs.data, 'companion-scratch'),
  LEETCODE_CAPTURE_HELPER_LOG_DIR: dirs.data,
  VAULT_AUTO_SUMMARY: '0',
};

const browser = await launch({
  extensionDir: dirs.ext,
  profileDir: dirs.profile,
  port: debugPort,
  allowLivePort: true,
  headless: false,
  env,
  // MYLEET_LIVE_ALLOW_LOCAL=1 skips Chrome's "reach apps on this device" prompt
  // for leetcode.com (scripted runs only, like MYLEET_LIVE_GRANT_GITHUB: CDP
  // cannot answer it, and until it is answered the panel stays on Connecting).
  args: ['--window-size=1440,900', '--force-device-scale-factor=1', ...(process.env.MYLEET_LIVE_ALLOW_LOCAL === '1' ? ['--disable-features=LocalNetworkAccessChecks'] : [])],
});

// The real installer, into the private home, registered for this extension
// id, then placed where this profile looks for Native Messaging hosts.
install({ platform: 'linux', home: dirs.home, env: {}, root: repo, chromeIds: [browser.extensionId], browsers: ['chromium'] });
const registration = layout({ platform: 'linux', home: dirs.home, env: {} }).targets.find((t) => t.id === 'chromium').manifestPath;
fs.mkdirSync(path.join(dirs.profile, 'NativeMessagingHosts'), { recursive: true });
fs.copyFileSync(registration, path.join(dirs.profile, 'NativeMessagingHosts', `${HOST_NAME}.json`));

await browser.openPage(`chrome-extension://${browser.extensionId}/settings.html`);
await browser.openPage('https://leetcode.com/problems/two-sum/');
say(`ready ${debugPort} extension ${browser.extensionId} relay ${relayPort}`);

const quit = async () => {
  await browser.close();
  process.exit(0);
};
process.once('SIGINT', quit);
process.once('SIGTERM', quit);
// Exit when the window is closed: the debug port stops answering several
// times in a row (one slow answer while the browser is busy is not a close).
let misses = 0;
setInterval(async () => {
  try {
    await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(5000) });
    misses = 0;
  } catch (err) {
    misses += 1;
    if (misses < 3) return;
    say(`window closed (${err.cause?.code || err.message})`);
    process.exit(0);
  }
}, 2000);
