// LeetCode Capture - background worker (an ES module).
//
// Its jobs:
//   - Open the options page when the Tutor panel's gear is clicked (content
//     scripts can't call runtime.openOptionsPage themselves).
//   - Run the tutor itself for the "extension" runtime (local models and API
//     keys, nothing to install): captures from content.js and messages from
//     the Tutor panel come here instead of going to the relay, and the panel
//     follows the conversation over a port. The logic is in
//     shared/tutor-service.js; this file only binds the browser APIs to it.
//   - Answer the options page's settings calls for that runtime.
//   - For the helper runtime, once the optional nativeMessaging permission
//     is granted, start the Native Messaging helper while a LeetCode problem
//     tab is open and stop it 30 s after the last one closes
//     (shared/helper-launcher.js has the rules).
//   - Keep the solved problems the Progress tab shows (shared/solved.js),
//     whichever runtime runs the tutor. They stay in storage.local.
// Only this extension's own content scripts and pages are listened to.
//
// API keys live in storage.local and are only ever sent to the provider's
// API. No message to a content script carries one (tutor-service.js).

import { createTutorService, SETTINGS_KEY } from "./shared/tutor-service.js";
import { KEY_DATA_COLLECTION, normalizeSettings, setHelperAvailable, usesDataConsent } from "./shared/extension-settings.js";
import { createHelperLauncher, HELPER_HOST_NAME } from "./shared/helper-launcher.js";
import { MIN_HELPER_VERSION, helperTooOld } from "./shared/helper-version.js";
import { createExtensionUpdater } from "./shared/extension-update.js";
import { createSolvedService, isSlug, slugFromUrl } from "./shared/solved.js";
import { createGitHubSync, GITHUB_ORIGINS } from "./shared/github-sync.js";
import { createNativeSetup } from "./shared/native-setup.js";
import { registerUninstallPage } from "./shared/uninstall-page.js";
import { createUpdateNotice } from "./shared/update-notice.js";
import { createLeetCodeTabs } from "./shared/leetcode-tab.js";

const api = typeof browser !== "undefined" ? browser : chrome;
// Firefox asks for data collection consent (see KEY_DATA_COLLECTION).
const DATA_CONSENT = usesDataConsent(api.runtime);
const PANEL_PORT = "lc-tutor-panel";

// Sync from LeetCode and Sync all run in a LeetCode problem tab, one opened in
// the background when none is (shared/leetcode-tab.js). Such a tab is not one
// the student works in, so it starts no helper until they switch to it: its
// panel's address waits here, by tab id, until then.
const leetcodeTabs = createLeetCodeTabs({ tabs: api.tabs });
const backgroundPanels = new Map();
api.tabs.onRemoved.addListener((tabId) => {
  leetcodeTabs.forget(tabId);
  backgroundPanels.delete(tabId);
});
api.tabs.onActivated.addListener(({ tabId }) => {
  if (!leetcodeTabs.isBackground(tabId)) return;
  leetcodeTabs.forget(tabId);
  if (backgroundPanels.has(tabId)) {
    launcher.tabOpened(tabId, backgroundPanels.get(tabId));
    backgroundPanels.delete(tabId);
  }
});

const NATIVE = { permissions: ["nativeMessaging"] };
// How long the setup reload waits after telling the panels about it.
const SETUP_NOTICE_FLUSH_MS = 300;

// Whether this browser session already looked for a newer helper (storage.session
// lasts until the browser closes; without it, once per worker start).
let sessionUpdateSeen = false;
const SESSION_UPDATE_KEY = "helperUpdateChecked";
const sessionUpdate = {
  async done() {
    try {
      if (api.storage && api.storage.session) {
        const stored = await api.storage.session.get(SESSION_UPDATE_KEY);
        return Boolean(stored && stored[SESSION_UPDATE_KEY]);
      }
    } catch {
      // fall back to this worker's own memory
    }
    return sessionUpdateSeen;
  },
  async mark() {
    sessionUpdateSeen = true;
    try {
      if (api.storage && api.storage.session) await api.storage.session.set({ [SESSION_UPDATE_KEY]: true });
    } catch {
      // this worker's own memory still holds it
    }
  },
};

const launcher = createHelperLauncher({
  sessionUpdate,
  connectNative: (name) => api.runtime.connectNative(name),
  // Firefox puts the reason on the port, Chrome in runtime.lastError.
  lastError: (port) =>
    (port && port.error && port.error.message) || (api.runtime.lastError && api.runtime.lastError.message) || null,
  // Called through this object, so each is wrapped: a browser's own timer
  // functions throw "Illegal invocation" when `this` is not the global.
  timers: {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
  },
  log: (text) => console.warn(`[MyLeet] ${text}`),
});

let runtime = null;
// Whether a provider is saved at all. With none, nothing reaches the relay
// (the panel and content.js only use it for a chosen helper provider), and
// the extension does not start the helper for a problem tab: its companion
// would run its own default provider, which nobody chose, and look saved.
let chosen = false;
// While the options page shows a subscription provider's Helper section it
// asks for the helper (`want` on its status calls, every 5 s), so the helper
// can start before that provider is saved: saving it needs the helper
// running. The wish lapses OPTIONS_WANT_MS after the last ask, when the page
// is closed or another provider is chosen.
const OPTIONS_WANT_MS = 20000;
let optionsWantUntil = 0;
let optionsWantTimer = null;
function optionsWant() {
  optionsWantUntil = Date.now() + OPTIONS_WANT_MS;
  clearTimeout(optionsWantTimer);
  optionsWantTimer = setTimeout(() => refreshHelper(), OPTIONS_WANT_MS + 100);
}
// Whether the browser can start the helper, which decides where a local
// model runs (shared/extension-settings.js runtimeFor). Asked of the host
// itself at most once a minute, since asking starts it for a moment.
let helperAvailable = false;
let helperProbedAt = 0;
async function updateHelperAvailability(granted) {
  let next = false;
  if (granted && typeof api.runtime.connectNative === "function") {
    if (launcher.view().state === "running") next = true;
    else if (Date.now() - helperProbedAt > 60000) {
      helperProbedAt = Date.now();
      next = await hostAnswers();
    } else next = helperAvailable;
  }
  if (next === helperAvailable) return;
  helperAvailable = next;
  setHelperAvailable(next);
  await service.runtimeChanged();
}

async function refreshHelper() {
  let granted = false;
  try {
    granted = await api.permissions.contains(NATIVE);
  } catch {
    granted = false;
  }
  await updateHelperAvailability(granted);
  const wanted = (runtime === "helper" && chosen) || Date.now() < optionsWantUntil;
  const hasApi = typeof api.runtime.connectNative === "function";
  await nativeSetup.check(granted);
  const allowed = granted && hasApi;
  launcher.setHeld(allowed && Date.now() < optionsWantUntil);
  launcher.setWanted(wanted && allowed);
}

// ---- finishing the setup after the permission is granted -------------------
//
// A worker that was running when the user allowed nativeMessaging has no
// runtime.connectNative until it starts again, so it reloads the extension
// once; the options page, which the reload closes, opens again with the
// choice its form had (shared/native-setup.js has the rules).
const nativeSetup = createNativeSetup({
  storage: {
    get: (keys) => api.storage.local.get(keys),
    set: (items) => api.storage.local.set(items),
    remove: (key) => api.storage.local.remove(key),
  },
  permitted: () => api.permissions.contains(NATIVE),
  hasApi: () => typeof api.runtime.connectNative === "function",
  reload: typeof api.runtime.reload === "function" ? () => api.runtime.reload() : null,
  settingsOpen: async () => {
    const base = api.runtime.getURL("settings.html");
    const contexts = api.runtime.getContexts ? await api.runtime.getContexts({ contextTypes: ["TAB"] }) : [];
    return contexts.some((c) => typeof c.documentUrl === "string" && c.documentUrl.split("#")[0] === base);
  },
  openSettings: () => openOurPage("settings"),
  timers: { setTimeout: (fn, ms) => setTimeout(fn, ms) },
  log: (text) => console.warn(`[MyLeet] ${text}`),
  // Each open Tutor panel hears that the coming drop is this reload, so it
  // says "Finishing setup" and reloads its page once the extension is back
  // (panel.js, setupRestart). A short wait lets the messages leave before
  // the reload ends this worker.
  beforeReload: async () => {
    for (const port of panelPorts) {
      try {
        port.postMessage({ type: "setup-reload" });
      } catch {
        // gone
      }
    }
    await new Promise((resolve) => setTimeout(resolve, SETUP_NOTICE_FLUSH_MS));
  },
});

// What the options page sends to look for, install or stop installing a newer helper.
const HELPER_UPDATE_MESSAGES = new Set(["lc-tutor:helper-update-check", "lc-tutor:helper-update", "lc-tutor:helper-auto-update"]);

// The options page asks for the helper's state; panels hear it so an offline
// panel can point to Settings.
async function helperView() {
  let granted = false;
  try {
    granted = await api.permissions.contains(NATIVE);
  } catch {
    granted = false;
  }
  // `nativeApi`: whether this worker can reach the helper at all; `native`:
  // 'pending' while the reload that fixes a missing API is coming, 'stuck'
  // when it did not help (see shared/native-setup.js).
  const view = launcher.view();
  return {
    ...view,
    // The helper is older than this version of the extension works with.
    helperOld: helperTooOld(view.host && view.host.version),
    minHelperVersion: MIN_HELPER_VERSION,
    runtime,
    permission: granted,
    nativeApi: typeof api.runtime.connectNative === "function",
    native: nativeSetup.state(),
    extensionId: api.runtime.id,
  };
}

const panelPorts = new Set();
launcher.onChange((view) => {
  service.refreshProfiles();
  for (const port of panelPorts) {
    try {
      port.postMessage({ type: "helper", state: view.wanted ? (view.updating ? "updating" : view.state) : null });
    } catch {
      // gone
    }
  }
});

// Dev builds only (build.mjs --dev-ollama <model>): a dev-seed.json next to
// the manifest picks the local provider and model when nothing is saved yet,
// so removing and re-adding the unpacked extension does not need the options
// page. It never overwrites a saved choice and is absent from real builds.
async function applyDevSeed() {
  try {
    const response = await fetch(api.runtime.getURL("dev-seed.json"));
    if (!response.ok) return;
    const seed = await response.json();
    const stored = await api.storage.local.get([SETTINGS_KEY]);
    const saved = normalizeSettings(stored && stored[SETTINGS_KEY]);
    if (saved.provider) return;
    const next = normalizeSettings({ provider: seed.provider, runtimes: { [seed.provider]: "extension" }, providers: { [seed.provider]: seed.fields } });
    await api.storage.local.set({ [SETTINGS_KEY]: next });
  } catch {
    // no seed file: a normal build
  }
}
applyDevSeed();

// Why the model switcher cannot move to a profile that runs through the
// helper right now, or null. While the helper runtime is in use the panel
// itself sees whether the tutor answers; from the browser runtime the
// extension must be able to start the helper.
async function helperProblem(current) {
  if (current === "helper") return null;
  let granted = false;
  try {
    granted = await api.permissions.contains(NATIVE);
  } catch {
    granted = false;
  }
  if (!granted || typeof api.runtime.connectNative !== "function") return "Helper app not set up yet";
  if (launcher.view().state === "not-installed") {
    // That state sticks until something asks again (the helper may have been
    // installed since), so look for the host before saying it is missing.
    if (!(await hostAnswers())) return "Helper app not installed";
    launcher.retry();
  }
  return null;
}

// Whether the browser can start the helper's host right now: a connection
// that is not refused straight away. Closed again at once.
function hostAnswers() {
  return new Promise((resolve) => {
    let port = null;
    try {
      port = api.runtime.connectNative(HELPER_HOST_NAME);
    } catch {
      resolve(false);
      return;
    }
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try {
        port.disconnect();
      } catch {
        // already closed
      }
      resolve(ok);
    };
    port.onDisconnect.addListener(() => finish(false));
    setTimeout(() => finish(true), 500);
  });
}

const service = createTutorService({
  helperProblem,
  onRuntime: (next, isChosen) => {
    runtime = next;
    chosen = isChosen === true;
    refreshHelper();
  },
  storage: {
    get: (keys) => api.storage.local.get(keys),
    set: (items) => api.storage.local.set(items),
  },
  permissions: { contains: (request) => api.permissions.contains(request) },
  dataConsent: DATA_CONSENT,
  extensionOrigin: new URL(api.runtime.getURL("")).origin,
  log: (text) => console.warn(`[MyLeet] ${text}`),
});

const solved = createSolvedService({
  storage: {
    get: (keys) => api.storage.local.get(keys),
    set: (items) => api.storage.local.set(items),
  },
  extensionOrigin: new URL(api.runtime.getURL("")).origin,
  log: (text) => console.warn(`[MyLeet] ${text}`),
});
// The toolbar badge and the note that an update happened.
const updateNotice = createUpdateNotice({
  storage: {
    get: (keys) => api.storage.local.get(keys),
    set: (items) => api.storage.local.set(items),
    remove: (keys) => api.storage.local.remove(keys),
  },
  badge: {
    set: async (text) => {
      if (!api.action || !api.action.setBadgeText) return;
      await api.action.setBadgeText({ text });
      if (text && api.action.setBadgeBackgroundColor) await api.action.setBadgeBackgroundColor({ color: "#2cbb5d" });
    },
  },
  version: () => api.runtime.getManifest().version,
  log: (text) => console.warn(`[MyLeet] ${text}`),
});
const GITHUB_RETRY_ALARM = "github-retry";
// Accepted solutions saved to the student's own GitHub repo, once connected
// in Settings (shared/github-sync.js).
const github = createGitHubSync({
  storage: {
    get: (keys) => api.storage.local.get(keys),
    set: (items) => api.storage.local.set(items),
    remove: (keys) => api.storage.local.remove(keys),
  },
  fetch: (...args) => fetch(...args),
  // On Firefox the GitHub sign-in is sent only with the student's consent.
  hasAccess: () => api.permissions.contains({ origins: GITHUB_ORIGINS, ...(DATA_CONSENT ? { data_collection: KEY_DATA_COLLECTION } : {}) }),
  // Sync all runs in a problem tab, which is signed in to LeetCode, and goes
  // on there after it answers.
  startBulk: () => leetcodeTabs.run({ type: "lc-tutor:github-bulk-start" }, { hold: true }),
  // A failed commit is tried again by an alarm, which outlives the worker.
  scheduleRetry: async (minutes) => {
    if (!api.alarms) return;
    if (minutes == null) await api.alarms.clear(GITHUB_RETRY_ALARM);
    else await api.alarms.create(GITHUB_RETRY_ALARM, { delayInMinutes: minutes });
  },
  log: (text) => console.warn(`[MyLeet] ${text}`),
});
if (api.alarms && api.alarms.onAlarm) {
  api.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === GITHUB_RETRY_ALARM) github.retry().catch(() => {});
  });
}
// A browser restart may drop alarms: failed commits get a fresh try.
if (api.runtime.onStartup) api.runtime.onStartup.addListener(() => github.retry().catch(() => {}));
const SOLVED_MESSAGES = new Set(["lc-tutor:accepted", "lc-tutor:solved-set", "lc-tutor:star-set", "lc-tutor:set-list", "lc-tutor:practice", "lc-tutor:sync-check", "lc-tutor:sync-solved"]);

// Resolves to the merge's answer, or { ok: false, reason: "no-tab" | "signed-out" | "failed" }.
async function syncNow() {
  const answer = await leetcodeTabs.run({ type: "lc-tutor:sync-fetch" });
  if (answer && answer.ok === true && Array.isArray(answer.slugs)) {
    const merged = await solved.mergeFromLeetCode(answer.slugs);
    return merged.ok ? merged : { ok: false, reason: "failed" };
  }
  if (answer && (answer.reason === "signed-out" || answer.reason === "no-tab")) return { ok: false, reason: answer.reason };
  return { ok: false, reason: "failed" };
}

// Whether LeetCode is signed in, asked of the first problem tab that answers.
// "no-tab" when none is open, "unknown" when one is open but would not say.
async function loginState() {
  const tabs = (await api.tabs.query({})).slice(0, 200);
  let reached = false;
  for (const tab of tabs) {
    let answer = null;
    try {
      answer = await api.tabs.sendMessage(tab.id, { type: "lc-tutor:login-state" });
    } catch {
      answer = null;
    }
    if (answer) reached = true;
    if (answer && answer.ok === true) return { ok: true, state: answer.signedIn ? "signed-in" : "signed-out" };
  }
  return { ok: true, state: reached ? "unknown" : "no-tab" };
}

// The extension's page on one of its tabs ("settings" or "progress"): a page
// already open is moved to that tab and brought forward (the browser's own
// openOptionsPage would leave it on whichever tab it was showing), or a new
// tab opens. Without a tabs permission tab addresses are hidden, but the
// extension can list its own pages with runtime.getContexts.
async function openOurPage(which) {
  const base = api.runtime.getURL("settings.html");
  const url = `${base}#${which}`;
  try {
    const contexts = api.runtime.getContexts ? await api.runtime.getContexts({ contextTypes: ["TAB"] }) : [];
    const open = contexts.find((c) => typeof c.documentUrl === "string" && c.documentUrl.split("#")[0] === base && c.tabId >= 0);
    if (open) {
      await api.tabs.update(open.tabId, { url, active: true });
      if (api.windows && open.windowId >= 0) await api.windows.update(open.windowId, { focused: true });
      return;
    }
  } catch {
    // fall through to a new tab
  }
  await api.tabs.create({ url });
}

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== api.runtime.id) return undefined;
  if (message && message.type === "lc-tutor:open-settings") {
    openOurPage("settings");
    return undefined;
  }
  // The Tutor panel's "See your progress" link: the options page on its
  // Progress tab (an extension page of its own, so no permission is needed).
  if (message && message.type === "lc-tutor:open-progress") {
    openOurPage(message.tab === "companies" ? "companies" : "progress");
    return undefined;
  }
  // The Progress tab's "Sync from LeetCode": ask an open problem tab (it is
  // signed in to LeetCode) for the accepted problems, then merge them.
  if (message && message.type === "lc-tutor:sync-now") {
    if (!sender.url || !sender.url.startsWith(`${new URL(api.runtime.getURL("")).origin}/`)) {
      sendResponse({ ok: false, reason: "failed" });
      return undefined;
    }
    syncNow().then(sendResponse, () => sendResponse({ ok: false, reason: "failed" }));
    return true;
  }
  // The Progress tab asks whether LeetCode is signed in, to colour the button.
  // An update the extension noticed (shared/update-notice.js): the Tutor tab's
  // card and the Changelog tab ask for it, and tell the worker when it is seen.
  if (message && message.type === "lc-tutor:update-notice") {
    updateNotice.pending().then((notice) => sendResponse({ ok: true, notice }), () => sendResponse({ ok: false }));
    return true;
  }
  if (message && message.type === "lc-tutor:update-seen") {
    updateNotice.seen().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  if (message && message.type === "lc-tutor:open-changelog") {
    openOurPage("changelog");
    return undefined;
  }
  if (message && message.type === "lc-tutor:login-state") {
    if (!sender.url || !sender.url.startsWith(`${new URL(api.runtime.getURL("")).origin}/`)) {
      sendResponse({ ok: false });
      return undefined;
    }
    loginState().then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  }
  if (message && message.type === "lc-tutor:accepted") {
    // The answer also says whether the tab should read the accepted code for GitHub.
    Promise.all([solved.handleMessage(message, sender), github.wantsUploads().catch(() => false)]).then(
      ([answer, wants]) => sendResponse(answer && answer.ok ? { ...answer, github: wants } : answer),
      () => sendResponse({ ok: false })
    );
    return true;
  }
  // A tab opened in the background for a sync runs that sync, not its own.
  if (message && message.type === "lc-tutor:sync-check" && sender.tab && leetcodeTabs.isBackground(sender.tab.id)) {
    sendResponse({ ok: false });
    return undefined;
  }
  if (message && SOLVED_MESSAGES.has(message.type)) {
    solved.handleMessage(message, sender).then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  }
  if (message && typeof message.type === "string" && message.type.startsWith("lc-tutor:github-")) {
    const fromPage = Boolean(sender.url && sender.url.startsWith(`${new URL(api.runtime.getURL("")).origin}/`));
    // Like lc-tutor:accepted: a problem page in a tab, named by its live address.
    const fromProblemTab = Boolean(sender.tab && slugFromUrl(sender.url));
    const pageSlug = fromProblemTab && isSlug(message.slug) ? message.slug : null;
    // A background tab running Sync all is closed once it is told the run is over.
    const tabId = sender.tab && sender.tab.id;
    const bulkTab = message.type === "lc-tutor:github-bulk-next" && leetcodeTabs.isBackground(tabId);
    if (bulkTab) leetcodeTabs.touch(tabId);
    github.handleMessage(message, { fromPage, pageSlug, fromProblemTab }).then(
      (answer) => {
        sendResponse(answer);
        if (bulkTab && !(answer && answer.ok === true && answer.done !== true)) leetcodeTabs.finished(tabId);
      },
      () => sendResponse({ ok: false })
    );
    return true;
  }
  // A Run or Submit makes its tab the active problem.
  if (message && message.type === "lc-tutor:capture" && sender.tab) launcher.markActive(sender.tab.id);
  if (message && (message.type === "lc-tutor:helper-status" || message.type === "lc-tutor:helper-retry" || HELPER_UPDATE_MESSAGES.has(message.type))) {
    // Only the extension's own pages (the options page, even open in a tab),
    // never a content script on leetcode.com.
    if (!sender.url || !sender.url.startsWith(api.runtime.getURL(""))) return undefined;
    (async () => {
      if (message.want === true) {
        optionsWant();
        await refreshHelper();
      }
      if (message.type === "lc-tutor:helper-retry") {
        await refreshHelper();
        // A helper too old to use may already be updated on disk: starting it
        // again picks that copy up now, instead of after every tab and this
        // page are closed.
        const running = launcher.view();
        if (running.state === "running" && helperTooOld(running.host && running.host.version)) launcher.restart();
        else launcher.retry();
      }
      if (message.type === "lc-tutor:helper-update-check") launcher.checkUpdate();
      if (message.type === "lc-tutor:helper-update") launcher.updateNow();
      if (message.type === "lc-tutor:helper-auto-update") launcher.setAutoUpdate(message.enabled === true);
      return helperView();
    })().then(sendResponse, () => sendResponse(null));
    return true;
  }
  service
    .handleMessage(message, sender)
    .then((answer) => sendResponse(answer))
    .catch((err) => sendResponse({ ok: false, error: { message: err && err.message ? err.message : "failed" } }));
  // The answer is sent asynchronously.
  return true;
});

api.runtime.onConnect.addListener((port) => {
  if (port.name !== PANEL_PORT || !port.sender || port.sender.id !== api.runtime.id) return;
  service.connectPort(port);
  const tab = port.sender.tab;
  if (!tab || typeof tab.id !== "number") return;
  // Listeners first, so nothing below can leave the tab counted forever.
  port.onMessage.addListener((message) => {
    if (message && message.type === "active") launcher.markActive(tab.id);
  });
  port.onDisconnect.addListener(() => {
    panelPorts.delete(port);
    backgroundPanels.delete(tab.id);
    launcher.tabClosed(tab.id);
    // A quiet moment for an update that was waiting for one.
    extensionUpdater.tryApply();
  });
  panelPorts.add(port);
  if (leetcodeTabs.isBackground(tab.id)) backgroundPanels.set(tab.id, tab.url || port.sender.url);
  else launcher.tabOpened(tab.id, tab.url || port.sender.url);
  const view = launcher.view();
  if (view.wanted) {
    try {
      port.postMessage({ type: "helper", state: view.updating ? "updating" : view.state });
    } catch {
      // already gone
    }
  }
});

// Granting or revoking the server's host permission in the options page (or
// the browser's own extension settings) changes whether the tutor can run.
// The same goes for nativeMessaging and the helper.
if (api.permissions.onAdded) {
  api.permissions.onAdded.addListener(() => {
    service.refresh();
    refreshHelper();
  });
}
if (api.permissions.onRemoved) {
  api.permissions.onRemoved.addListener(() => {
    service.refresh();
    refreshHelper();
  });
}

// After the reload above, the options page opens again where the user left it.
// A module worker only starts for an event it listens to, and a reload
// fires runtime.onInstalled (reason "update"); without this listener the
// worker would stay asleep until the next problem tab. The call at start is
// for a worker woken by something else first (the resume record is used
// only once either way).
// Taking the extension's own update as soon as the browser has it: ask the
// store when the browser starts, and reload to apply it when no Tutor panel or
// extension page is open (shared/extension-update.js).
async function extensionInUse() {
  if (panelPorts.size > 0) return true;
  // A browser that cannot list the extension's pages (Chrome before 116;
  // Firefox has it from 127, below this extension's minimum) is taken to
  // have one open: an update then waits for the browser's own restart rather
  // than reloading under a Settings page with unsaved changes.
  if (typeof api.runtime.getContexts !== "function") return true;
  try {
    const pages = await api.runtime.getContexts({ contextTypes: ["TAB", "POPUP", "SIDE_PANEL"] });
    return pages.length > 0;
  } catch {
    return true;
  }
}
const extensionUpdater = createExtensionUpdater({
  runtime: api.runtime,
  busy: extensionInUse,
  timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
  log: (text) => console.warn(`[MyLeet] ${text}`),
});
if (api.runtime.onStartup) api.runtime.onStartup.addListener(() => extensionUpdater.check());
if (api.runtime.onUpdateAvailable) api.runtime.onUpdateAvailable.addListener((details) => extensionUpdater.onUpdateAvailable(details));

if (api.runtime.onInstalled) {
  api.runtime.onInstalled.addListener((details) => {
    nativeSetup.reopenAfterReload();
    // An update the browser made by itself: remember it and badge the icon.
    updateNotice.onInstalled(details).catch(() => {});
  });
}
nativeSetup.reopenAfterReload();
// The badge is gone after a browser restart; an update nobody has looked at
// gets it back.
updateNotice.refreshBadge().catch(() => {});
// The toolbar icon opens the Changelog while an update is waiting to be seen,
// and Settings otherwise.
if (api.action && api.action.onClicked) {
  api.action.onClicked.addListener(() => {
    updateNotice.pending().then(
      (note) => openOurPage(note ? "changelog" : "settings"),
      () => openOurPage("settings")
    );
  });
}

// When the extension is removed from the browser's own extensions page, the
// browser opens this page: how to remove the helper, which the extension
// cannot do from inside a removal (shared/uninstall-page.js).
registerUninstallPage(api.runtime);
