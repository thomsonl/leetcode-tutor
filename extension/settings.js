// LeetCode Capture - options page logic.
//
// This is an extension page, so it is the one place an API key can be typed
// without any script on leetcode.com being able to see it. It never holds a
// key it didn't just receive from the user's keyboard: whoever stores the key
// only ever reports whether one exists (`hasKey`).
//
// The tutor runs in one of two places (browser or helper):
//   - In the browser (the "extension" runtime): the extension's background
//     worker runs it, for a local model or an API key, nothing to install.
//     Settings and keys live in the extension's own storage, and this page
//     talks only to the worker (runtime messages 'lc-tutor:settings-*', see
//     shared/tutor-service.js). The relay is never needed.
//   - Through the helper (the companion on this computer), which the Claude
//     and ChatGPT subscriptions need. Its settings live in the companion's
//     file and go through the relay's POST /settings/rpc, which only answers
//     an extension origin (see relay-server/panel-broker.js).
// The provider and the runtime chosen are always saved in the extension, so
// the Tutor panel and content.js know where to send things.
//
// The browser asks the user before the extension may reach a server: Save,
// Test connection and Find models request that host permission first, while
// the click still counts as the user's own action.
//
// All text is inserted with textContent / createElement, never innerHTML.
//
// An ES module: what the worker and the companion also decide (which
// provider a key is for, which host a provider needs, how models are named,
// the provider catalog) is imported from shared/, never copied here.

import { API_PROVIDERS, detectApiProvider } from "./shared/api-keys.js";
import { accessRequest, originPatternForProvider, usesDataConsent } from "./shared/extension-settings.js";
import { HELPER_HOST_NAME } from "./shared/helper-launcher.js";
import { FALLBACK_TIERS, openaiModelName, tiersFrom } from "./shared/model-aliases.js";
import { CLAUDE_LATEST, claudeApiName, geminiName, grokName } from "./shared/profiles.js";
import { PROVIDERS } from "./shared/providers.js";

(() => {
  const RELAY = "http://localhost:8135";
  // The add row: Type, then Provider (which the type decides), Model (which the provider decides), Nickname.
  // A subscription signs in through the helper, an API key is pasted here, and a local model needs no provider.
  // The API type starts on no provider: picking one fills in the start of its keys, pasting a whole key picks it.
  const NO_PROVIDER = "-";
  const API_KEY_START = { anthropic: "sk-ant-", openai: "sk-", gemini: "AIza", grok: "xai-" };
  // A key shown with its known start (which says whose it is) in the clear and every other character covered.
  function maskKey(value) {
    const start = Object.values(API_KEY_START).filter((p) => value.startsWith(p)).sort((a, b) => b.length - a.length)[0] || "";
    return start + "\u2022".repeat(value.length - start.length);
  }
  const ADD_TYPES = [
    ["subscription", "Subscription", ["claude", "chatgpt"]],
    ["api", "API", [NO_PROVIDER, ...API_PROVIDERS]],
    ["local", "Local", ["local"]],
  ];
  const ADD_PROVIDER_NAMES = { "-": "-", claude: "Claude", chatgpt: "ChatGPT", anthropic: "Claude", openai: "OpenAI", gemini: "Gemini", grok: "Grok", local: "-" };
  const typeOfProvider = (id) => (ADD_TYPES.find(([, , ids]) => ids.includes(id)) || ADD_TYPES[2])[0];

  const FIELD_LABELS = {
    baseUrl: "Server URL",
    model: "Model",
    contextTokens: "Context window (tokens)",
    apiKey: "API key",
  };
  // The provider catalog, the same one the companion uses
  // (shared/providers.js); null until the worker's settings are read, which
  // the code below takes as "the page has loaded".
  let catalog = null;

  const api = typeof browser !== "undefined" ? browser : chrome;
  const $ = (id) => document.getElementById(id);

  let ext = null; // { settings, active, permission } from the worker
  let helper = null; // the companion's view ({ settings, active }), or null
  let helperOffline = null; // why the helper can't be asked, or null
  let selected = null; // provider currently chosen in the form
  const runtimeChoice = {}; // provider -> "extension" | "helper", as chosen in the form
  const keyAction = {}; // `${runtime}:${provider}` -> "replace" | "remove" | undefined
  let pollTimer = null;

  function h(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs || {})) {
      if (value === false || value === null || value === undefined) continue;
      if (name === "class") node.className = value;
      else if (name === "text") node.textContent = value;
      else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
      else node.setAttribute(name, value === true ? "" : value);
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  // ---- talking to the worker (extension runtime) -----------------------------

  // Resolves to { ok, result } or { ok: false, error: { message, field? } }.
  async function worker(type, params = {}) {
    try {
      const answer = await api.runtime.sendMessage({ type, params });
      if (answer && typeof answer.ok === "boolean") return answer;
      return { ok: false, error: { message: "The extension did not answer." } };
    } catch (err) {
      return { ok: false, error: { message: `The extension did not answer (${err && err.message ? err.message : "error"}).` } };
    }
  }

  // ---- talking to the companion (helper runtime) -----------------------------

  // Resolves to { ok, result } or { ok: false, error: { message, offline? } }.
  async function rpc(method, params, timeoutMs = 20000) {
    let res;
    try {
      res = await fetch(`${RELAY}/settings/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err && err.name === "TimeoutError";
      return {
        ok: false,
        error: {
          message: timedOut ? "That took too long. Try again." : "Can't reach the relay server on localhost:8135.",
          offline: !timedOut ? "relay-down" : undefined,
        },
      };
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      // handled below
    }
    if (res.status === 503) return { ok: false, error: { message: "The tutor isn't running.", offline: "companion-down" } };
    if (res.status === 404) {
      return { ok: false, error: { message: "The relay server is from an older version.", offline: "relay-old" } };
    }
    if (res.status === 403) return { ok: false, error: { message: "The relay refused this request." } };
    if (!body || typeof body.ok !== "boolean") return { ok: false, error: { message: "Unexpected answer from the relay." } };
    return body;
  }

  // The helper's relay and tutor are only up while a LeetCode problem tab is
  // open (or this page asks for them), so a save, a test or a model search
  // made without one finds nothing there. These ask the worker to start the
  // helper, wait for it (up to about 15 s), and try once more.
  async function rpcStarting(method, params, timeoutMs, note) {
    let res = await rpc(method, params, timeoutMs);
    if (res.ok || !res.error.offline || res.error.offline === "relay-old") return res;
    if (note) note("Starting the helper...");
    await workerHelper("lc-tutor:helper-retry");
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 700));
      // eslint-disable-next-line no-await-in-loop
      const up = await rpc("get", {}, 2500);
      if (up.ok) break;
      await workerHelper("lc-tutor:helper-status");
    }
    res = await rpc(method, params, timeoutMs);
    if (!res.ok && res.error.offline) {
      res = { ok: false, error: { ...res.error, message: `${res.error.message} The helper did not start: check the Helper section below and press Check again.` } };
    }
    return res;
  }

  // ---- host permissions ------------------------------------------------------------

  // The match pattern for the server a provider's form points at, or null
  // when it reaches no server from the browser: the worker's own rule
  // (shared/extension-settings.js), for what is typed, else what is saved (an
  // API's address has no field now, but an older setup may hold one), else
  // the provider's own address.
  function originPatternFor(id) {
    const input = $(`${id}-baseUrl`);
    const saved = (ext.settings.providers[id] || {}).baseUrl;
    return originPatternForProvider(id, (input && input.value.trim()) || saved || null);
  }

  // Must be called straight from a click, before anything is awaited, or the
  // browser refuses to ask. Resolves true when the extension may reach the
  // server (already allowed, or the user just allowed it). On Firefox a
  // provider that sends an API key also asks for consent to send it.
  function requestPermission(pattern, id = selected) {
    if (!pattern) return Promise.resolve(true);
    try {
      return Promise.resolve(api.permissions.request(accessRequest(pattern, id, usesDataConsent(api.runtime)))).then(Boolean, () => false);
    } catch {
      return Promise.resolve(false);
    }
  }

  function deniedMessage(pattern) {
    const host = pattern.replace(/\/\*$/, "");
    return `The browser did not allow the extension to reach ${host}, so MyLeet can't use it. Press the button again and choose Allow.`;
  }

  // ---- the helper app (Native Messaging) ----------------------------------------
  //
  // For a provider that runs through the helper, the extension can start the
  // companion and relay itself once the helper app is installed and the
  // optional nativeMessaging permission is granted. The worker owns the
  // connection (shared/helper-launcher.js); this page shows its state, asks
  // for the permission and shows the install command.

  const HELPER_PACKAGE = "leetcode-capture-helper";
  const NATIVE = { permissions: ["nativeMessaging"] };
  let helperInfo = null; // the worker's view, see background.js helperView
  let helperProbe = null; // "installed" | "not-installed" | { error } from a direct ping, or null
  let helperTimer = null;
  let helperError = null;
  // The Check again button: busy while it asks, and what it found, so a press
  // never looks like it did nothing.
  let helperChecking = false;
  // After the setup restart: the chosen provider is not saved yet. Shown in
  // the footer only once the helper runs (while it does not, the wait note
  // already says everything), and gone at the next Save.
  let saveWaiting = false; // a change is waiting for the helper to run
  let helperCheckNote = null;

  function installCommand() {
    const id = api.runtime.id;
    return /^[a-p]{32}$/.test(id) ? `npx ${HELPER_PACKAGE} install --chrome-id ${id}` : `npx ${HELPER_PACKAGE} install`;
  }

  // Only called while the Helper section is shown, that is while a provider
  // that runs through the helper is chosen in the form, so each call also
  // asks the worker to start the helper (`want`): the provider can only be
  // saved once the helper runs. The wish lapses about 20 s after the section
  // hides or this page closes.
  // The card is always shown, so the plain status poll only asks for the
  // helper while a helper model is selected; Check again asks for it too.
  async function workerHelper(type) {
    try {
      const want = type === "lc-tutor:helper-retry" || Boolean(selected && catalog[selected] && runtimeOf(selected) === "helper");
      return await api.runtime.sendMessage({ type, want });
    } catch {
      return null;
    }
  }

  // Whether this page can reach the helper. A page that was open when the
  // permission was granted has no connectNative until it loads again (see
  // shared/native-setup.js), which says nothing about the helper itself.
  function pageHasNativeApi() {
    return typeof api.runtime.connectNative === "function";
  }

  // Pings the helper directly, which only tells whether it is installed: it
  // starts nothing until the worker asks. Only called when pageHasNativeApi().
  function probeHelper() {
    return new Promise((resolve) => {
      let port;
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          port.disconnect();
        } catch {
          // already gone
        }
        resolve(value);
      };
      const timer = setTimeout(() => finish({ error: "The helper did not answer." }), 4000);
      try {
        port = api.runtime.connectNative(HELPER_HOST_NAME);
      } catch (err) {
        finish({ error: err && err.message ? err.message : "Could not start the helper." });
        return;
      }
      port.onMessage.addListener((message) => {
        if (message && message.type === "pong") finish("installed");
      });
      port.onDisconnect.addListener(() => {
        const reason = (port.error && port.error.message) || (api.runtime.lastError && api.runtime.lastError.message) || "";
        finish(/not found|no such native application|not registered|forbidden/i.test(reason) ? "not-installed" : { error: reason || "The helper stopped." });
      });
      port.postMessage({ type: "ping", id: 1 });
    });
  }

  async function refreshHelper({ retry = false, probe = false } = {}) {
    helperInfo = await workerHelper(retry ? "lc-tutor:helper-retry" : "lc-tutor:helper-status");
    const setup = nativeSetup();
    if (setup === "page-reload") {
      reloadPageForNative();
      return;
    }
    if (setup === "pending") saveResume();
    if (setup === "ready") {
      forgetResume();
      try {
        sessionStorage.removeItem(PAGE_RELOAD_FLAG);
      } catch {
        // ignore
      }
    }
    if (setup === "ready" && (probe || helperProbe === null) && helperInfo.state !== "running" && helperInfo.state !== "connecting") {
      helperProbe = await probeHelper();
    }
    if (helperInfo && !helperInfo.permission) helperProbe = null;
    // Running proves it is installed, for when it stops again.
    if (helperInfo && helperInfo.state === "running") helperProbe = "installed";
    drawHelper();
  }

  // ---- finishing the setup once the permission is granted ----
  //
  // Neither this page nor the worker can start the helper until they load
  // again after the grant. The worker reloads the extension once (which
  // closes this page and opens it again); when only this page is behind, it
  // reloads itself. Either way the form's unsaved choice is carried over
  // (SETTINGS_RESUME_KEY in shared/native-setup.js, applied in load()).
  const SETTINGS_RESUME_KEY = "settingsResume";
  const RESUME_MAX_AGE_MS = 10 * 60000;
  const PAGE_RELOAD_FLAG = "lc-native-page-reload";
  let pageStuck = false;

  // null (not granted, or no answer yet), "ready", "pending" (a reload is
  // coming), "page-reload" (only this page is behind: reload it now) or
  // "stuck" (a reload did not help: the browser must be restarted).
  function nativeSetup() {
    if (!helperInfo || !helperInfo.permission) return null;
    if (helperInfo.native === "stuck" || pageStuck) return "stuck";
    if (helperInfo.nativeApi === false) return "pending";
    if (pageHasNativeApi()) return "ready";
    let reloaded = false;
    try {
      reloaded = sessionStorage.getItem(PAGE_RELOAD_FLAG) === "1";
    } catch {
      reloaded = true;
    }
    if (reloaded) {
      pageStuck = true;
      return "stuck";
    }
    return "page-reload";
  }

  // The form's choice so far, kept for the page that opens after a reload.
  function resumeRecord() {
    return { at: Date.now(), provider: selected, runtime: selected ? runtimeOf(selected) : null, model: selected ? chosenModel(selected) : null };
  }

  function saveResume() {
    try {
      Promise.resolve(api.storage.local.set({ [SETTINGS_RESUME_KEY]: resumeRecord() })).catch(() => {});
    } catch {
      // the choice is simply not carried over
    }
  }

  function forgetResume() {
    try {
      Promise.resolve(api.storage.local.remove(SETTINGS_RESUME_KEY)).catch(() => {});
    } catch {
      // ignore
    }
  }

  async function reloadPageForNative() {
    try {
      sessionStorage.setItem(PAGE_RELOAD_FLAG, "1");
    } catch {
      // nativeSetup treats a missing flag store as already reloaded
    }
    try {
      await api.storage.local.set({ [SETTINGS_RESUME_KEY]: resumeRecord() });
    } catch {
      // reload anyway; only the choice is lost
    }
    location.reload();
  }

  // The choice carried over a reload, or null; removed once read.
  async function takeResume() {
    let record = null;
    try {
      const stored = await api.storage.local.get([SETTINGS_RESUME_KEY]);
      record = stored ? stored[SETTINGS_RESUME_KEY] : null;
    } catch {
      return null;
    }
    if (!record) return null;
    forgetResume();
    const age = Date.now() - (typeof record.at === "number" ? record.at : 0);
    if (!(age >= 0 && age <= RESUME_MAX_AGE_MS)) return null;
    return record;
  }

  // What to show: [light ("ok" | "warn" | "bad" | null), label]. A running
  // helper is red when it is too old for this extension (it will not work),
  // yellow when it works but a newer version is out, green otherwise.
  function helperSummary() {
    if (!helperInfo) return [null, "Checking"];
    if (!helperInfo.permission) return [null, "Not allowed yet"];
    const setup = nativeSetup();
    if (setup === "stuck") return ["bad", "Restart the browser"];
    if (setup !== "ready") return [null, "Finishing setup"];
    if (helperInfo.state === "running") {
      const host = helperInfo.host || {};
      if (host.error) return ["bad", "Error"];
      if (helperInfo.helperOld) return ["bad", "Update needed"];
      if (host.update && host.update.newer) return ["warn", "Update available"];
      if (host.relay && host.relay.state === "external") return ["ok", "Running (started by hand)"];
      return ["ok", "Running"];
    }
    if (helperInfo.state === "connecting") return [null, "Starting"];
    const notInstalled = helperInfo.state === "not-installed" || helperProbe === "not-installed";
    // Started from a terminal: the relay answers, so it runs, but the
    // browser has no registration to start it by itself.
    if (notInstalled && helper) return ["ok", "Running (started by hand)"];
    if (notInstalled) return ["bad", "Not installed"];
    if (helperProbe === "installed") return ["ok", "Installed"];
    if (helperProbe && helperProbe.error) return ["bad", "Error"];
    return [null, "Checking"];
  }

  function helperErrorText() {
    if (helperError) return helperError;
    if (!helperInfo || !helperInfo.permission) return null;
    if (helperInfo.state === "running" && helperInfo.host && helperInfo.host.error) return `The helper says: ${helperInfo.host.error}`;
    if (helperInfo.state === "error" && helperInfo.error) return `The helper stopped: ${helperInfo.error}`;
    if (helperProbe && helperProbe.error && helperInfo.state !== "running") return `The helper could not be reached: ${helperProbe.error}`;
    return null;
  }

  function commandRow(command, label) {
    const status = h("span", { class: "result", role: "status", "aria-live": "polite" });
    const copy = h("button", {
      type: "button",
      class: "btn",
      text: "Copy",
      "aria-label": `Copy the ${label} command`,
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(command);
          status.textContent = "Copied";
        } catch {
          status.textContent = "Select the command and copy it";
        }
      },
    });
    return h("div", { class: "helper-step" }, h("div", { class: "helper-command" }, h("code", { text: command }), copy), status);
  }

  // One of the update requests (check now, install, the automatic choice),
  // answered with the helper's state, which is drawn again.
  async function helperUpdateCall(type, extra = {}) {
    try {
      helperInfo = await api.runtime.sendMessage({ type, want: true, ...extra });
    } catch {
      // what is shown stays
    }
    drawHelper();
  }

  // "Check for updates" shows that it is working, then when it last checked: the helper answers a moment later
  // (it asks the package registry), so the page asks the worker again until that answer arrives.
  let updateChecking = 0; // when the press happened, while waiting for the answer
  let updateCheckedAt = 0; // when the last answer arrived
  let updateCheckFailed = false;
  async function checkForUpdates() {
    const started = Date.now();
    updateChecking = started;
    updateCheckFailed = false;
    drawHelper();
    try {
      helperInfo = await api.runtime.sendMessage({ type: "lc-tutor:helper-update-check", want: true });
    } catch {
      // asked again below
    }
    let answeredAt = 0;
    for (let waited = 0; waited < 20000 && !answeredAt; waited += 800) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      try {
        helperInfo = await api.runtime.sendMessage({ type: "lc-tutor:helper-status", want: true });
      } catch {
        // keep waiting
      }
      const at = helperInfo && helperInfo.host && helperInfo.host.update && helperInfo.host.update.checkedAt;
      if (at && at >= started) answeredAt = at;
    }
    updateChecking = 0;
    if (answeredAt) updateCheckedAt = answeredAt;
    else updateCheckFailed = true;
    drawHelper();
  }

  // The helper's version, and what to do about a newer one. The helper keeps
  // itself up to date when it is not in use (helper/update.js); this is where a
  // student sees that, updates right away, or turns it off.
  function updateBlock() {
    const host = helperInfo && helperInfo.host;
    if (!host || !host.version) return null;
    const box = h("div", { class: "helper-update" });
    if (helperInfo.helperOld) {
      box.append(
        h("p", { class: "hint", text: `Helper ${host.version} is too old (needs ${helperInfo.minHelperVersion}). Run this to update it:` }),
        commandRow(installCommand(), "update")
      );
      return box;
    }
    const update = host.update;
    if (!update) {
      box.appendChild(h("p", { class: "hint", text: `Version ${host.version}.` }));
      return box;
    }
    const result = helperInfo.updateResult;
    let line = update.newer ? `Version ${update.current}. ${update.latest} is available.` : `Version ${update.current}, up to date.`;
    if (updateChecking) line = "Checking for updates...";
    else if (helperInfo.updating) line = `Updating to ${update.latest}...`;
    else if (result && result.ok) line = `Updated to ${result.version || update.latest}.`;
    else if (result && !result.ok) line = `Could not update: ${result.error || "it failed"}.`;
    else if (updateCheckFailed) line = "Could not check for updates. Try again in a moment.";
    else if (updateCheckedAt) line += ` Checked ${new Date(updateCheckedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`;
    const actions = h("div", { class: "helper-buttons" });
    if (update.newer && !helperInfo.updating) {
      actions.appendChild(h("button", { type: "button", id: "helper-update", class: "btn", text: "Update now", onclick: () => helperUpdateCall("lc-tutor:helper-update") }));
    }
    actions.appendChild(h("button", { type: "button", id: "helper-update-check", class: "btn", text: updateChecking ? "Checking..." : "Check for updates", disabled: Boolean(helperInfo.updating || updateChecking), onclick: checkForUpdates }));
    const auto = toggle("helper-auto-update", "Update automatically", "", update.auto);
    auto.querySelector("input").addEventListener("change", (e) => helperUpdateCall("lc-tutor:helper-auto-update", { enabled: e.target.checked }));
    box.append(h("div", { class: "helper-row" }, h("p", { class: "hint", id: "helper-version-line", text: line }), actions), auto);
    return box;
  }

  // A local model needs nothing set up when it runs through the helper, but in
  // the browser Ollama refuses it until OLLAMA_ORIGINS trusts the extension.
  // So with a working helper installed the local model uses it, and without one
  // it runs in the browser; the student is not asked. Only evidence either way
  // changes it (an unknown state leaves the choice as it is).
  function followHelperForLocal() {
    if (!catalog || !catalog.local || runtimesOf("local").length < 2 || !helperInfo) return;
    const usable = helperInfo.permission && !helperInfo.helperOld && (helperInfo.state === "running" || helperProbe === "installed");
    // A helper that answers over the relay (one started from a terminal,
    // say) is not absent, whatever the browser knows of its install.
    const answering = Boolean(helper && !helperOffline);
    const absent = !answering && (!helperInfo.permission || helperInfo.state === "not-installed" || helperProbe === "not-installed");
    const next = usable ? "helper" : absent ? "extension" : null;
    if (!next || runtimeChoice.local === next) return;
    runtimeChoice.local = next;
    if (selected !== "local") return;
    render();
    clearResults();
    if (next === "helper" && !helper) loadHelper();
    // A saved local model moves to its new home with the next save.
    if (draftProfiles.some((p) => p.provider === "local")) saveSoon();
  }

  function drawHelper() {
    const card = $("helper-card");
    if (card.hidden) return;
    followHelperForLocal();
    const [light, label] = helperSummary();
    const state = $("helper-state");
    if (light === "ok") state.setAttribute("data-ok", "");
    else state.removeAttribute("data-ok");
    if (light === "bad" || light === "warn") state.setAttribute("data-state", light);
    else state.removeAttribute("data-state");
    $("helper-state-text").textContent = label;

    const body = $("helper-body");
    body.textContent = "";
    // A "still too old" note is stale once the helper is new enough.
    if (helperInfo && !helperInfo.helperOld && /^Still version/.test(helperCheckNote || "")) helperCheckNote = null;
    const setup = nativeSetup();
    if (setup === "pending" || setup === "page-reload") {
      body.appendChild(
        h("p", {
          class: "hint",
          text: "Finishing setup. This page reopens by itself.",
        })
      );
    } else if (setup === "stuck") {
      body.appendChild(
        h("p", {
          class: "hint",
          text: "Restart the browser, then come back here.",
        })
      );
    } else if (helperInfo && !helperInfo.permission) {
      body.appendChild(
        h(
          "div",
          { class: "helper-step" },
          h("p", { class: "hint", text: "Needs Node. Let the extension start the helper." }),
          h(
            "div",
            { class: "actions" },
            h("button", {
              type: "button",
              id: "helper-permission",
              class: "btn primary",
              text: "Allow",
              onclick: () => {
                helperError = null;
                // Straight from the click, before any await.
                let asked;
                try {
                  asked = Promise.resolve(api.permissions.request(NATIVE));
                } catch {
                  asked = Promise.resolve(false);
                }
                // Saved while the browser asks, so the reload that may follow
                // the grant (see nativeSetup) brings this choice back.
                saveResume();
                asked
                  .then(Boolean, () => false)
                  .then((granted) => {
                    if (!granted) helperError = "The browser did not allow it, so the extension can't start the helper. Press the button again and choose Allow.";
                    return refreshHelper({ probe: true });
                  });
              },
            })
          )
        )
      );
    } else if (helperInfo) {
      let hasUpdateRow = false;
      const installed = helperInfo.state === "running" || helperProbe === "installed";
      if (!installed) {
        const text = helper
          ? "The extension can't start it by itself yet. To let it, run this in a terminal, then press Check again:"
          : "Run this in a terminal, then press Check again:";
        body.appendChild(h("p", { class: "hint", text }));
        body.appendChild(commandRow(installCommand(), "install"));
      } else {
        const updates = updateBlock();
        hasUpdateRow = Boolean(updates) && !helperInfo.helperOld && Boolean(helperInfo.host && helperInfo.host.update);
        if (updates) body.appendChild(updates);
        else if (helperInfo.state !== "running") body.appendChild(h("p", { class: "hint", text: "Starts when you open a problem." }));
      }
      // "Check for updates" already re-reads a running helper; otherwise (not
      // running, too old to update itself) this is how to see if a command worked.
      if (!hasUpdateRow) {
        body.appendChild(
          h(
            "div",
            { class: "helper-row helper-check" },
            h("button", {
              type: "button",
              id: "helper-check",
              class: "btn",
              text: helperChecking ? "Checking..." : "Check again",
              disabled: helperChecking,
              onclick: checkHelperAgain,
            }),
            h("span", { class: "result", id: "helper-check-note", role: "status", "aria-live": "polite", text: helperChecking ? "Looking for the helper..." : helperCheckNote || "" })
          )
        );
      }
      if (installed) {
        body.appendChild(h("details", { class: "helper-uninstall" }, h("summary", { text: "Uninstall" }), commandRow(`npx ${HELPER_PACKAGE} uninstall`, "uninstall")));
      }
    }
    // Until the first answer, say so instead of showing an empty card.
    if (!helperInfo && !body.firstChild) body.appendChild(h("p", { class: "hint", text: "Looking for the helper..." }));
    const error = helperErrorText();
    $("helper-error").hidden = !error;
    $("helper-error").textContent = error || "";
  }

  // Asks the worker to look for the helper again, then waits (a few seconds)
  // for the tutor behind it, so a successful check unlocks the form at once
  // instead of at the next poll, and says what it found either way.
  async function checkHelperAgain() {
    if (helperChecking) return;
    helperError = null;
    helperCheckNote = null;
    helperChecking = true;
    drawHelper();
    const started = Date.now();
    try {
      await refreshHelper({ retry: true, probe: true });
      const deadline = started + 8000;
      while (helperInfo && helperInfo.permission && helperProbe !== "not-installed" && helperInfo.state !== "not-installed" && Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        const up = await rpc("get", {}, 2500);
        if (up.ok) {
          helper = up.result;
          helperOffline = null;
          // A too-old helper is being started again from the copy on disk;
          // wait for the new one rather than stop at the old one's answer.
          if (!helperInfo.helperOld) break;
        }
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, 700));
        // eslint-disable-next-line no-await-in-loop
        await refreshHelper({ probe: true });
      }
    } finally {
      // Long enough to be seen when the answer is instant.
      const left = 500 - (Date.now() - started);
      if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
      helperChecking = false;
      const version = helperInfo && helperInfo.host && helperInfo.host.version;
      if (helper && helperInfo && helperInfo.state === "running") {
        helperCheckNote = helperInfo.helperOld
          ? `Still version ${version}, which is too old. Update it with the command above, then Check again.`
          : `Running${version ? `, version ${version}` : ""}.`;
      }
      else if (helperInfo && (helperInfo.state === "not-installed" || helperProbe === "not-installed")) helperCheckNote = "Not installed yet.";
      else if (helperProbe === "installed" || (helperInfo && helperInfo.state === "running")) helperCheckNote = "Installed, not answering yet. Try again.";
      else helperCheckNote = "Could not reach the helper. See the message below.";
      drawHelper();
      render();
    }
  }

  // The Helper card is always there: it is where the helper is set up,
  // checked and updated, whichever model is selected.
  function renderHelper() {
    $("helper-card").hidden = false;
    drawHelper();
    // Asked every 5 s; the first time as soon as the page has loaded (load()),
    // not at the first tick, which left "Looking for the helper..." up.
    if (!helperTimer) helperTimer = setInterval(() => refreshHelper(), 5000);
  }

  // ---- state helpers -----------------------------------------------------------

  function runtimesOf(id) {
    return catalog[id].runtimes;
  }

  function runtimeOf(id) {
    const options = runtimesOf(id);
    const chosen = runtimeChoice[id];
    return options.includes(chosen) ? chosen : options[0];
  }

  // The values a provider's fields show: the extension's for the browser
  // runtime, the companion's for the helper (null while it is offline).
  function infoFor(id) {
    if (runtimeOf(id) === "extension") return ext.settings.providers[id];
    return helper ? helper.settings.providers[id] : null;
  }

  function helperLocked(field) {
    return Boolean(helper && helper.settings.locks[field]);
  }

  function isLocked(id, field) {
    if (runtimeOf(id) !== "helper") return false;
    return helperLocked(field) && helper.settings.provider === id;
  }

  function usable(id) {
    return runtimeOf(id) === "extension" || Boolean(helper);
  }

  function activeLabel(active) {
    if (!active) return "";
    return active.model ? `${active.label}, ${modelName(active.provider, active.model)}` : active.label;
  }

  // ---- rendering -----------------------------------------------------------------

  // `ok`: true (green), false (grey) or "warn" (amber: running, but the
  // student has something to do first).
  function setConnection(ok, text) {
    const el = $("connection");
    if (ok === true) el.setAttribute("data-ok", "");
    else el.removeAttribute("data-ok");
    if (ok === "warn") el.setAttribute("data-state", "warn");
    else el.removeAttribute("data-state");
    $("connection-text").textContent = text;
  }

  // Whether the helper's companion runs something the user chose: saved in
  // its own settings file or set by an environment variable. With neither it
  // runs its built-in default, which nobody chose: the form starts on it (a
  // tutor started from a terminal really runs it), but the header says it
  // is not saved.
  function helperChosen() {
    return Boolean(helper && (helper.settings.savedProvider || helper.settings.locks.provider));
  }

  // What the tutor runs on right now, from what is saved.
  // The light at the top of the Model card: whether the helper's CLI is signed in to the subscription whose
  // add row or default model is showing. Asked of the helper (never guessed), at most every 20 seconds.
  const signedIn = {}; // provider -> true | false | "old" (helper too old to ask) | null (could not be asked)
  const signInAskedAt = {};
  function lightProvider() {
    const open = addOpen || draftProfiles.length === 0;
    const id = open ? addProvider : selected;
    return id === "claude" || id === "chatgpt" ? id : null;
  }
  function renderSignInLight() {
    const light = $("signin-light");
    if (!light) return;
    const id = lightProvider();
    light.hidden = !id;
    if (!id) return;
    let state = "";
    let text = "";
    if (!helper) text = "Helper needed";
    else if (signedIn[id] === true) {
      state = "ok";
      text = "Signed in";
    } else if (signedIn[id] === false) {
      state = "warn";
      text = "Not signed in";
    } else if (signedIn[id] === "old") {
      // A helper from before the sign-in check (0.1.7) cannot answer it.
      state = "warn";
      text = "Update the helper";
    } else text = signedIn[id] === null ? "Sign-in unknown" : "Checking";
    if (state === "ok") light.setAttribute("data-ok", "");
    else light.removeAttribute("data-ok");
    if (state === "warn") light.setAttribute("data-state", "warn");
    else light.removeAttribute("data-state");
    $("signin-text").textContent = text;
    light.setAttribute("aria-label", `${catalog[id].label}: ${text}`);
    if (helper && Date.now() - (signInAskedAt[id] || 0) > 20000) {
      signInAskedAt[id] = Date.now();
      rpc("signIn", { provider: id }).then((res) => {
        signedIn[id] = res.ok ? res.result.signedIn : /unknown settings method/.test((res.error && res.error.message) || "") ? "old" : null;
        renderSignInLight();
      });
    }
  }

  // Named as the panel names it: the interviewer in Interviewer mode.
  function roleName() {
    return ext && ext.settings.mode === "interviewer" ? "Interviewer" : "Tutor";
  }

  function renderConnection() {
    const saved = ext.settings.provider;
    const role = roleName();
    if (saved && ext.settings.runtime === "extension") {
      setConnection(true, `${role} running in the browser: ${activeLabel(ext.active)}`);
    } else if (helper && !saved && !helperChosen()) {
      // The helper is up but nothing was ever chosen (what it would run is only its built-in default).
      setConnection("warn", "Helper working, no model saved");
    } else if (helper && (saved || helperChosen()) && helper.attention === "signin") {
      // Its subscription's CLI is not signed in, so every request fails.
      setConnection("warn", `Sign-in needed: ${activeLabel(helper.active)}`);
    } else if (helper && (saved || helperChosen())) {
      setConnection(true, `${role} running: ${activeLabel(helper.active)}`);
    } else if (saved) {
      setConnection(false, "Helper offline");
    } else {
      setConnection(false, "Helper not set up");
    }
  }

  // Each cause gets its own instruction, all pointing at the Helper section
  // (no terminal command to start the tutor is ever mentioned: setting up the
  // helper is the one way). `code` parts render as inline code.
  // "{provider}" is the chosen provider's name.
  const OFFLINE_COPY = {
    "relay-down": [
      "{provider} needs the helper app. Set it up in the Helper section below.",
    ],
    "companion-down": [
      "The helper isn't answering. Press Check again in the Helper section below.",
    ],
    "relay-old": [
      "The tutor running on this computer is from an older version without settings support. Close it, then press Check again in the Helper section below.",
    ],
  };

  function renderOffline() {
    const box = $("offline");
    const show = selected && runtimeOf(selected) === "helper" && !helper;
    box.hidden = !show;
    if (!show) return;
    box.textContent = "";
    const name = catalog[selected] ? catalog[selected].label : "This provider";
    const draw = (parent, parts) => {
      for (const part of parts) {
        if (typeof part === "string") parent.appendChild(document.createTextNode(part.replace("{provider}", name)));
        else if (part.code) parent.appendChild(h("code", { text: part.code }));
        else if (part.aside) draw(parent.appendChild(h("span", { class: "aside" })), part.aside);
      }
    };
    draw(box, OFFLINE_COPY[helperOffline] || OFFLINE_COPY["relay-down"]);
  }

  function lockNote(field) {
    const name = helper && helper.settings.locks[field];
    return name ? h("p", { class: "hint locked", text: `Set by ${name} in your environment. Remove it there to change it here.` }) : null;
  }

  function keyField(id, info) {
    const runtime = runtimeOf(id);
    const action = keyAction[`${runtime}:${id}`];
    const optional = !catalog[id].requires.includes("apiKey");
    const input = h("input", {
      type: "password",
      id: `${id}-apiKey`,
      autocomplete: "off",
      spellcheck: "false",
      disabled: !info,
      placeholder: { anthropic: "sk-ant-...", openai: "sk-...", gemini: "AIza...", grok: "xai-..." }[id] || "Optional",
    });
    const label = h("label", { for: `${id}-apiKey` }, "API key", optional ? h("span", { class: "opt", text: " (optional)" }) : null);
    const wrap = h("div", { class: "field" }, label);
    const setAction = (next) => {
      keyAction[`${runtime}:${id}`] = next;
      render();
    };
    if (info && info.hasKey && action !== "replace" && action !== "remove") {
      // The extension stores keys itself; the companion may also take one
      // from the environment.
      const source = runtime === "extension" || info.keySource === "saved" ? "A key is saved" : `Using ${info.keySource} from your environment`;
      const line = h("div", { class: "keyline" }, h("span", { text: source }));
      if (runtime === "extension" || info.keySource === "saved") {
        line.appendChild(h("button", { type: "button", class: "linkbtn", text: "Replace", onclick: () => { setAction("replace"); $(`${id}-apiKey`).focus(); } }));
        line.appendChild(h("button", { type: "button", class: "linkbtn", text: "Remove", onclick: () => { setAction("remove"); saveSoon(0); } }));
      }
      wrap.appendChild(line);
    } else if (action === "remove") {
      wrap.appendChild(h("div", { class: "keyline" }, h("span", { text: "Removing the key..." })));
    } else {
      wrap.appendChild(input);
    }
    return wrap;
  }

  // The local provider's model is picked from a dropdown of what the server
  // actually has (Ollama's /api/tags or /v1/models), not typed. Embedding and
  // reranker models are left out: they cannot chat.
  const foundModels = {};
  const typeModelByHand = {};
  const modelsNote = {};
  const NOT_CHAT = /embed|rerank/i;
  const OTHER = "__other__";

  // `flag` is the typeModelByHand key that remembers "Other" was picked
  // (the provider's card, or the Models card's add row).
  function modelSelect(id, value, attrs, flag = id) {
    const names = (foundModels[id] || []).filter((n) => !NOT_CHAT.test(n) || n === value);
    const select = h("select", { ...attrs, onchange: () => {
      if (select.value === OTHER) {
        // In place, so nothing typed in the other fields is lost.
        typeModelByHand[flag] = true;
        const box = h("input", { ...attrs, type: "text", value: "", placeholder: "Model name" });
        select.replaceWith(box);
        box.focus();
      }
    } });
    if (!names.length && !value) select.appendChild(h("option", { value: "", text: "No models found yet" }));
    if (value && !names.includes(value)) names.unshift(value);
    for (const name of names) select.appendChild(h("option", { value: name, text: name, selected: name === value }));
    select.appendChild(h("option", { value: OTHER, text: "Other (type a name)..." }));
    return select;
  }

  // The models each provider's dropdown offers (a value, its name). Each is
  // a family, not a version, and the newest of it is what runs: the Claude
  // ones are Claude Code's own aliases; the OpenAI ones are tiers (Sol, Luna,
  // whatever tiers exist) read from the live model list and resolved to the
  // newest model of the tier when used (shared/model-aliases.js). "Other"
  // types an exact model name. The Claude and ChatGPT subscriptions can also
  // leave the choice to their own default; the API key needs a model.
  // Every provider's models are named as the panel names them: the model's
  // name and version ("Opus 5.5", "Sol 6.2", "Flash 3.8", "Grok 4.7"), from
  // shared/profiles.js and shared/model-aliases.js. The exact id is what is
  // saved and sent.

  const CLAUDE_PRESETS = [["", "Default"], ...Object.entries(CLAUDE_LATEST).map(([alias, id]) => [alias, claudeApiName(id)])];
  // The Anthropic API takes an exact model name. These are what it offers by default; the first is the default
  // the worker uses, and "Other" types any other name.
  const ANTHROPIC_PRESETS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"].map((id) => [id, claudeApiName(id)]);
  // What Gemini and Grok offer by default (from their docs), shown until the key's own live list replaces them.
  const BUILT_IN_MODELS = {
    gemini: ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-4-argon", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview"],
    grok: ["grok-4.7", "grok-4.6", "grok-4.5", "grok-4.3"],
  };
  // FALLBACK_TIERS (shared/model-aliases.js) are only shown until a live
  // list is read (no key yet, no helper, offline).
  const liveTiers = {}; // provider -> the tiers its live model list has
  const liveIds = {}; // provider -> the model ids that list has (for the versions the tiers mean)
  const apiModels = {}; // provider -> the model names its API lists for the key typed in the add row
  const tiersAskedAt = {}; // provider -> when the list was last asked for

  // What a provider's model dropdown offers right now.
  function presetsFor(provider) {
    if (provider === "claude") return CLAUDE_PRESETS;
    if (provider === "anthropic") return ANTHROPIC_PRESETS;
    if (provider === "gemini" || provider === "grok") {
      const names = apiModels[provider] && apiModels[provider].length ? apiModels[provider] : BUILT_IN_MODELS[provider];
      return names.map((n) => [n, modelName(provider, n)]);
    }
    if (provider !== "chatgpt" && provider !== "openai") return null;
    // Both name their models the same way, so either's list tells the tiers.
    const tiers = liveTiers[provider] || liveTiers.chatgpt || liveTiers.openai || FALLBACK_TIERS;
    const ids = liveIds[provider] || liveIds.chatgpt || liveIds.openai || null;
    const list = tiers.map((tier) => [tier, openaiModelName(tier, ids)]);
    return provider === "chatgpt" ? [["", "Default"], ...list] : list;
  }

  // Reads the live model list for the add row's provider, at most once a
  // minute, and redraws the dropdown with the tiers it has. The ChatGPT
  // subscription's list is the Codex CLI's own catalog, asked of the helper;
  // an API key's is OpenAI's, asked of the worker with the saved key.
  async function loadTiers(provider, key = "") {
    const isApi = provider === "openai" || provider === "gemini" || provider === "grok";
    if (provider !== "chatgpt" && !isApi) return;
    // A key typed in the add row is asked about once (an API key's list is its own); the saved key's, once a minute.
    const askedKey = `${provider}:${key}`;
    if (Date.now() - (tiersAskedAt[askedKey] || 0) < 60000) return;
    tiersAskedAt[askedKey] = Date.now();
    if (provider === "gemini" || provider === "grok") {
      if (!key) return;
      const res = await worker("lc-tutor:settings-models", { provider, apiKey: key });
      const names = res.ok ? (res.result.models || []).filter((n) => typeof n === "string") : [];
      if (!names.length) return;
      apiModels[provider] = names;
      if (addEffective() === provider && (addOpen || draftProfiles.length === 0)) renderAddRow();
      return;
    }
    let ids = [];
    try {
      if (provider === "chatgpt") {
        const res = await rpc("models", { provider: "chatgpt" }, 25000);
        if (res.ok) ids = res.result.models || [];
      } else {
        const res = await worker("lc-tutor:settings-models", { provider: "openai", apiKey: key || undefined });
        if (res.ok) ids = res.result.models || [];
      }
    } catch {
      ids = [];
    }
    const tiers = tiersFrom(ids);
    if (!tiers.length) return;
    liveTiers[provider] = tiers;
    liveIds[provider] = ids;
    if (addOpen || draftProfiles.length === 0) renderAddRow();
  }

  // A dropdown of a provider's models, keeping a name typed earlier, with
  // "Other" to type one.
  function presetSelect(provider, value, attrs, flag) {
    const presets = presetsFor(provider);
    const select = h("select", { ...attrs, onchange: () => {
      if (select.value === OTHER) {
        typeModelByHand[flag] = true;
        const box = h("input", { ...attrs, type: "text", value: "", placeholder: "Model name" });
        select.replaceWith(box);
        box.focus();
      }
    } });
    const known = presets.some(([v]) => v === value);
    for (const [v, text] of presets) select.appendChild(h("option", { value: v, text, selected: v === value }));
    if (!known && value) select.appendChild(h("option", { value, text: value, selected: true }));
    select.appendChild(h("option", { value: OTHER, text: "Other (type a name)..." }));
    return select;
  }

  // On opening the page, fill the dropdown without asking for anything: only
  // when the browser already lets the extension reach the server.
  const autoFound = new Set();
  async function autoFindModels(id) {
    const key = `${id}:${runtimeOf(id)}`;
    if (id !== "local" || autoFound.has(key)) return;
    autoFound.add(key);
    const inBrowser = runtimeOf(id) === "extension";
    if (inBrowser) {
      const pattern = originPatternFor(id);
      let granted = false;
      try {
        granted = Boolean(await api.permissions.contains({ origins: [pattern] }));
      } catch {
        granted = false;
      }
      if (!granted) return;
    }
    await findModels(id, { quiet: true });
  }

  function fieldFor(id, field) {
    const info = infoFor(id);
    if (field === "apiKey") return keyField(id, info);
    const runtime = runtimeOf(id);
    const locked = isLocked(id, field);
    const required = catalog[id].requires.includes(field);
    const defaults = (runtime === "extension" ? ext.settings.defaults[id] : helper && helper.settings.defaults[id]) || {};
    const raw = info ? info[field] : null;
    const value = raw === null || raw === undefined ? "" : String(raw);
    const attrs = { id: `${id}-${field}`, autocomplete: "off", spellcheck: "false", disabled: locked || !info };
    const input =
      field === "contextTokens"
        ? h("input", { ...attrs, type: "number", min: "1024", max: "2000000", step: "1024", value })
        : h("input", { ...attrs, type: "text", value, placeholder: defaults[field] || "" });
    const label = h("label", { for: `${id}-${field}` }, FIELD_LABELS[field], required ? null : h("span", { class: "opt", text: " (optional)" }));
    const wrap = h("div", { class: "field" }, label, input);
    if (field === "baseUrl" && id === "local" && runtime === "extension") {
      wrap.appendChild(
        h(
          "p",
          { class: "hint" },
          "Allow this extension in Ollama, then restart it:",
          h("br"),
          h("code", { class: "nowrap", text: `OLLAMA_ORIGINS=${location.origin}` })
        )
      );
    }
    const note = locked ? lockNote(field) : null;
    if (note) wrap.appendChild(note);
    return wrap;
  }

  // The connection settings of the selected model's provider. Only that
  // provider is drawn: the others are reached by adding a model for them.
  function providerCard(id) {
    const spec = catalog[id];
    // A subscription's sign-in is shown by the light at the top of the Model card, not as text here.
    const modelLock = isLocked(id, "model") ? lockNote("model") : null;
    const fields = h("div", { class: "fields" }, ...spec.fields.filter((f) => f !== "model").map((f) => fieldFor(id, f)), modelLock);
    return h("div", { class: "provider", "data-selected": true }, fields);
  }

  function toggle(id, label, hint, checked, { locked = false, disabled = false } = {}) {
    const wrap = h(
      "div",
      { class: "toggle" },
      h("input", { type: "checkbox", id, checked, disabled: locked || disabled }),
      h("label", { for: id, text: label }),
      hint ? h("p", { class: "hint", text: hint }) : null
    );
    const note = locked ? lockNote(id) : null;
    if (note) wrap.appendChild(note);
    return wrap;
  }

  // How the Progress bars are filled: by difficulty (the default) or all green.
  // Kept in the browser's storage for the Progress view to read, not in the
  // tutor settings, so it is saved at once here.
  const BAR_STYLE_KEY = "progressBarStyle";
  let barByDifficulty = true;

  function renderBehavior() {
    const inBrowser = runtimeOf(selected) === "extension";
    const o = inBrowser ? ext.settings.options : helper ? helper.settings.options : { autoClearContext: true, vaultAutoSummary: false, localMaxHistoryTurns: 6 };
    const box = $("behavior");
    box.textContent = "";
    const barToggle = toggle("progressBarByDifficulty", "Color the progress bar by difficulty", "", barByDifficulty);
    barToggle.querySelector("input").addEventListener("change", (e) => {
      // Not a tutor setting: it must not set off the form's own save.
      e.stopPropagation();
      barByDifficulty = e.target.checked;
      api.storage.local.set({ [BAR_STYLE_KEY]: barByDifficulty ? "difficulty" : "green" });
    });
    box.appendChild(barToggle);
    box.appendChild(
      toggle("autoClearContext", "Clear context on new problem", "", o.autoClearContext, {
        locked: !inBrowser && helperLocked("autoClearContext"),
      })
    );
    // "Save Submit reviews to Obsidian" is left out of the page for now (a later update); the setting itself is untouched.
  }

  // Runs `draw`, which rebuilds part of the page, and puts the focus back on
  // the element with the same id (and a text field's selection), so a
  // keyboard user is not dropped to the top of the page: arrows in a radio
  // group check the next radio, whose change handler redraws the group.
  function keepingFocus(draw) {
    const was = document.activeElement;
    const id = was && was !== document.body ? was.id : "";
    let selection = null;
    try {
      if (id && typeof was.selectionStart === "number") selection = [was.selectionStart, was.selectionEnd, was.selectionDirection];
    } catch {
      selection = null;
    }
    draw();
    if (!id || (was.isConnected && document.activeElement === was)) return;
    const again = document.getElementById(id);
    if (!again || again.disabled) return;
    again.focus({ preventScroll: true });
    if (selection) {
      try {
        again.setSelectionRange(...selection);
      } catch {
        // not a text field
      }
    }
  }

  function render() {
    keepingFocus(drawAll);
  }

  // The provider whose card was drawn last, so what is typed in it (and not
  // saved yet) survives a redraw for the same provider, such as adding a model.
  let drawnProvider = null;

  // Which provider's card is drawn. Normally the selected model's. On a first run, with no model saved yet,
  // choosing a subscription provider (Claude or ChatGPT) in the add form shows just its sign-in hint, not the
  // local server's fields, which a subscription never needs.
  function cardProviderNow() {
    // An API key is typed in the add row, so on a first run no card shows until it is added.
    const addNeedsNothing = catalog[addProvider] && !catalog[addProvider].fields.some((f) => f !== "model");
    // Only on a true first run (nothing saved, in the browser or by the helper) does the card follow the add form.
    const firstRun = draftProfiles.length === 0 && !(ext && ext.settings.provider) && !helperChosen();
    if (firstRun && typeOfProvider(addProvider) === "api") return null;
    return firstRun && addNeedsNothing ? addProvider : selected;
  }

  // What the student typed into a group's fields and has not saved yet, to carry
  // over a redraw. Only a field whose value differs from the one it was drawn
  // with counts: carrying every field kept the placeholders of a draw made
  // before the helper answered, so Settings showed 6 exchanges for a saved 10
  // (or the default context window) and the next save wrote them back.
  function typedValues(group) {
    const typed = {};
    for (const el of group.querySelectorAll("input[id]")) {
      if (el.type === "radio" || el.type === "checkbox" || el.disabled) continue;
      if (el.value !== el.defaultValue) typed[el.id] = el.value;
    }
    return typed;
  }

  // The local server group in Advanced: there while a local model is saved, selected or being added.
  function renderLocalServer() {
    const fields = $("local-server-fields");
    if (!fields || !catalog || !catalog.local) return;
    const typed = typedValues(fields);
    fields.textContent = "";
    fields.appendChild(providerCard("local"));
    // How many exchanges a local model is sent each turn belongs with the server it runs on.
    const inBrowser = runtimeOf(selected) === "extension";
    const o = inBrowser ? ext.settings.options : helper ? helper.settings.options : { localMaxHistoryTurns: 6 };
    const locked = !inBrowser && helperLocked("localMaxHistoryTurns");
    const num = h(
      "div",
      { class: "toggle number" },
      h("label", { for: "localMaxHistoryTurns", text: "Exchanges a local model remembers (0 = all)" }),
      h("input", { type: "number", id: "localMaxHistoryTurns", min: "0", max: "100", value: String(o.localMaxHistoryTurns), disabled: locked })
    );
    const note = locked ? lockNote("localMaxHistoryTurns") : null;
    if (note) num.appendChild(note);
    fields.appendChild(num);
    for (const [elId, v] of Object.entries(typed)) {
      const el = $(elId);
      if (el && !el.disabled) el.value = v;
    }
  }

  function drawAll() {
    const fieldset = $("providers");
    const cardProvider = cardProviderNow();
    const typed = drawnProvider === cardProvider ? typedValues(fieldset) : {};
    for (const node of [...fieldset.children]) if (node.tagName !== "LEGEND") node.remove();
    // A local model's server settings are shared by every local model, so they are drawn in Advanced.
    if (catalog[cardProvider] && cardProvider !== "local") fieldset.appendChild(providerCard(cardProvider));
    drawnProvider = cardProvider;
    for (const [elId, v] of Object.entries(typed)) {
      const el = $(elId);
      if (el && el.type !== "radio" && el.type !== "checkbox" && !el.disabled) el.value = v;
    }
    renderBehavior();
    renderLocalServer();
    renderHelper();
    renderSignInLight();
    renderOffline();
    renderConnection();
    renderProfiles();
    // The local model's dropdown is only there while that model is selected.
    if (selected === "local" || addProvider === "local") autoFindModels("local");
    const can = usable(selected);
    // Nothing is saved to test while only a subscription provider's sign-in hint is showing.
    const nothingToTest = cardProvider !== selected;
    $("test").disabled = !can;
    $("test").closest(".actions").hidden = nothingToTest;
    if (can) $("form").removeAttribute("data-disabled");
    else $("form").setAttribute("data-disabled", "");
    // Says why the rest of the form is dimmed: it waits for the helper.
    $("wait-note").hidden = can;
    // A change made while waiting for the helper is saved once it runs.
    if (can && saveWaiting) {
      saveWaiting = false;
      saveSoon(0);
    }
    // Poll for the helper only while it is the one needed and not there.
    if (!can && !pollTimer) pollTimer = setInterval(loadHelper, 4000);
    if (can && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function clearResults() {
    for (const id of ["test-result", "save-result"]) {
      $(id).textContent = "";
      $(id).removeAttribute("data-kind");
    }
  }

  function showResult(id, kind, text) {
    const el = $(id);
    // A change saves by itself, so the save line does not announce saving or
    // a finished save; it only holds what needs the student (an error, a
    // missing key). data-saved still marks the outcome for the e2e tests.
    if (id === "save-result") {
      if (kind === "ok" || text === "Saving...") {
        el.dataset.saved = kind === "ok" ? "yes" : "pending";
        kind = "";
        text = "";
      } else delete el.dataset.saved;
    }
    // Backends word their errors as clauses ("the Claude API key was
    // refused ..."), so a message shown on its own starts with a capital.
    el.textContent = kind === "error" && text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
    if (kind) el.setAttribute("data-kind", kind);
    else el.removeAttribute("data-kind");
  }

  // ---- models in the Tutor tab (profiles) ---------------------------------------------
  //
  // The saved models the Tutor panel's switcher lists (shared/profiles.js).
  // This page keeps a draft of the list (add, rename, reorder, remove,
  // choose the default) and sends it with Save. The provider cards above
  // edit the default model: its provider, its model and the provider's
  // connection. The extension keeps the whole list; the helper's companion
  // keeps the ones that run through it, so the panel can switch it only to
  // one of those.

  const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
  const MAX_PROFILES = 30;
  let draftProfiles = []; // [{ id, provider, model, label }]
  let draftActive = null;
  const formModel = {}; // provider -> the model its card shows for the default
  let renaming = null; // the id being renamed
  let addProvider = "claude";
  let addKey = ""; // the key typed in the add row when its provider is "API key"

  // The provider the add row will create.
  const addEffective = () => addProvider;

  // The model of the selected list row (or the last one used for the
  // provider). The rows are where models are chosen, not the provider card.
  function chosenModel(provider) {
    const active = draftProfiles.find((p) => p.id === draftActive);
    if (active && active.provider === provider) return active.model || null;
    return formModel[provider] || null;
  }

  function newProfileId(provider) {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    const id = `${provider}-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    return PROFILE_ID_RE.test(id) ? id : `m-${Date.now().toString(36)}`;
  }

  function defaultModelOf(provider) {
    const defaults = ext && ext.settings.defaults[provider];
    return defaults && defaults.model ? defaults.model : null;
  }

  // A Claude alias is shown by its friendly name (the dropdown's), as the
  // Tutor tab's menu shows it (shared/profiles.js keeps the same names).
  function modelName(provider, model) {
    if (provider === "openai" || provider === "chatgpt") return openaiModelName(model, liveIds[provider] || liveIds.chatgpt || liveIds.openai || null);
    if (provider === "gemini") return geminiName(model);
    if (provider === "grok") return grokName(model);
    if (provider === "anthropic") return claudeApiName(model);
    if (provider === "claude") return claudeApiName(CLAUDE_LATEST[model] || model);
    return model;
  }

  function profileName(profile) {
    const model = profile.model ? modelName(profile.provider, profile.model) : null;
    const fallback = defaultModelOf(profile.provider);
    return profile.label || model || (fallback ? modelName(profile.provider, fallback) : null) || (catalog[profile.provider] ? catalog[profile.provider].label : profile.provider);
  }

  function profileMeta(profile) {
    const parts = [catalog[profile.provider] ? catalog[profile.provider].label : profile.provider];
    const model = profile.model || defaultModelOf(profile.provider);
    const shown = model ? modelName(profile.provider, model) : null;
    if (shown && shown !== profileName(profile)) parts.push(shown);
    return parts.join(" · ");
  }

  function loadDraft(view) {
    renaming = null;
    draftProfiles = (view.profiles || []).map((p) => ({ ...p }));
    draftActive = view.activeProfile || null;
    const active = draftProfiles.find((p) => p.id === draftActive);
    if (active) formModel[active.provider] = active.model;
  }

  function profilesNote(kind, text) {
    const note = $("profiles-note");
    note.textContent = text || "";
    if (kind) note.setAttribute("data-kind", kind);
    else note.removeAttribute("data-kind");
  }

  function chooseDefault(id) {
    const profile = draftProfiles.find((p) => p.id === id);
    if (!profile) return;
    draftActive = id;
    formModel[profile.provider] = profile.model;
    typeModelByHand[profile.provider] = false;
    if (selected !== profile.provider) {
      selected = profile.provider;
      clearResults();
      if (runtimeOf(profile.provider) === "helper" && !helper) loadHelper();
    }
    render();
    saveSoon();
  }

  function moveProfile(id, by) {
    const i = draftProfiles.findIndex((p) => p.id === id);
    const j = i + by;
    if (i < 0 || j < 0 || j >= draftProfiles.length) return;
    [draftProfiles[i], draftProfiles[j]] = [draftProfiles[j], draftProfiles[i]];
    saveSoon();
    renderProfiles();
    if ($(`profile-${id}-drag`)) $(`profile-${id}-drag`).focus();
  }

  // Dragging a row by its grip: the row follows the pointer while it is held,
  // the others make room, and the new order is kept (and saved) when it is
  // let go. Done with pointer events, not the browser's own drag and drop,
  // which depends on the system's drag session and does not work with every
  // kind of pointer. The grip also takes the arrow keys, so the order is never
  // mouse-only.
  function dragHandle(profile, name) {
    const handle = iconButton(
      `profile-${profile.id}-drag`,
      `Move ${name}. Drag it, or press the up and down arrow keys.`,
      ["M9 6h.01", "M15 6h.01", "M9 12h.01", "M15 12h.01", "M9 18h.01", "M15 18h.01"],
      () => {}
    );
    handle.classList.add("drag-handle");
    handle.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      moveProfile(profile.id, e.key === "ArrowUp" ? -1 : 1);
    });
    handle.addEventListener("pointerdown", (e) => startRowDrag(e, handle));
    return handle;
  }

  function startRowDrag(e, handle) {
    if (e.button !== 0) return;
    const list = $("profiles");
    const row = handle.closest(".profile");
    if (!row) return;
    e.preventDefault();
    const startY = e.clientY;
    const startTop = row.offsetTop;
    let moved = false;
    const onMove = (ev) => {
      if (!moved && Math.abs(ev.clientY - startY) < 3) return;
      if (!moved) row.classList.add("dragging");
      moved = true;
      // Where the row now belongs: before the first other row whose middle is
      // below the pointer.
      const after = [...list.querySelectorAll(".profile")].filter((r) => r !== row).find((r) => {
        const box = r.getBoundingClientRect();
        return ev.clientY < box.top + box.height / 2;
      });
      if (after) {
        if (row.nextElementSibling !== after) list.insertBefore(row, after);
      } else if (list.lastElementChild !== row) {
        list.appendChild(row);
      }
      // It is drawn under the pointer, whatever place it now has in the list.
      row.style.transform = `translateY(${ev.clientY - startY - (row.offsetTop - startTop)}px)`;
    };
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      row.classList.remove("dragging");
      row.style.transform = "";
      if (!moved) return;
      const order = [...list.querySelectorAll(".profile")].map((r) => r.dataset.id);
      const same = order.length === draftProfiles.length && order.every((id, i) => id === draftProfiles[i].id);
      if (same) return;
      draftProfiles = order.map((id) => draftProfiles.find((p) => p.id === id));
      saveSoon();
      renderProfiles();
      if ($(`profile-${row.dataset.id}-drag`)) $(`profile-${row.dataset.id}-drag`).focus();
    };
    // On the window, not the grip: moving the row in the list would end a
    // capture held by the grip.
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  // Focus goes to the row that took the removed one's place (or the one
  // before it when it was the last), or to the add row when none is left.
  function removeProfile(id) {
    const i = draftProfiles.findIndex((p) => p.id === id);
    if (i < 0) return;
    const [gone] = draftProfiles.splice(i, 1);
    saveSoon();
    profilesNote(null, `Removed ${profileName(gone)}.`);
    const next = draftProfiles[Math.min(i, draftProfiles.length - 1)];
    if (draftActive === id) {
      draftActive = null;
      if (next) chooseDefault(next.id);
      else renderProfiles();
    } else {
      renderProfiles();
    }
    const target = next ? $(`profile-${next.id}-radio`) : $("add-provider") || $("add-toggle");
    if (target) target.focus();
  }

  // `paths` are the icon's path data (Feather icons, MIT), drawn as strokes.
  function iconButton(id, label, paths, onclick, disabled = false) {
    const button = h("button", { type: "button", class: "iconbtn", id, "aria-label": label, title: label, disabled, onclick });
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    for (const [name, value] of Object.entries({ viewBox: "0 0 24 24", width: "16", height: "16", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) {
      svg.setAttribute(name, value);
    }
    for (const d of paths) {
      const path = document.createElementNS(NS, "path");
      path.setAttribute("d", d);
      svg.appendChild(path);
    }
    button.appendChild(svg);
    return button;
  }

  function profileRow(profile, index) {
    // A model added while the browser asks for access to its server (or
    // after it refused) is drawn as waiting, not as the saved default; the
    // saved default stays chosen until the new one is saved.
    const waiting = waitingAccess && pendingAdd && pendingAdd.id === waitingAccess ? waitingAccess : null;
    const pending = waiting === profile.id;
    const isDefault = waiting ? profile.id === (ext && ext.settings.activeProfile) : profile.id === draftActive;
    const name = profileName(profile);
    const radio = h("input", {
      type: "radio",
      name: "profile",
      id: `profile-${profile.id}-radio`,
      value: profile.id,
      checked: isDefault,
      disabled: pending,
      "aria-label": `Use ${name} by default`,
      onchange: () => chooseDefault(profile.id),
    });
    let text;
    if (renaming === profile.id) {
      const input = h("input", {
        type: "text",
        id: `profile-${profile.id}-label`,
        value: profile.label || "",
        placeholder: profile.model || defaultModelOf(profile.provider) || "Name",
        maxlength: "60",
        "aria-label": `Name for ${name}`,
        // Leaving the field keeps what was typed, as Enter does. Only this row
        // is redrawn, so a button pressed in another row still gets its click.
        // A window losing focus leaves the field focused and changes nothing.
        onblur: (e) => {
          if (renaming !== profile.id || document.activeElement === input) return;
          const to = e.relatedTarget;
          commitRename(input);
          saveSoon();
          const row = input.closest(".profile");
          if (!row || !row.isConnected) return;
          const fresh = profileRow(profile, draftProfiles.indexOf(profile));
          row.replaceWith(fresh);
          if (!to || fresh.contains(to) || row.contains(to)) $(`profile-${profile.id}-rename`).focus();
        },
        onkeydown: (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            finishRename(profile.id, input.value);
          } else if (e.key === "Escape") {
            e.preventDefault();
            renaming = null;
            renderProfiles();
            $(`profile-${profile.id}-rename`).focus();
          }
        },
      });
      text = h("div", { class: "profile-text" }, input);
    } else {
      const meta = pending ? `${profileMeta(profile)} \u00b7 Not saved yet` : profileMeta(profile);
      text = h("label", { class: "profile-text", for: radio.id }, h("span", { class: "profile-name", text: name }), h("span", { class: "profile-meta", text: meta }));
    }
    const actions = h("div", { class: "profile-actions" });
    if (renaming === profile.id) {
      actions.appendChild(h("button", { type: "button", class: "btn", id: `profile-${profile.id}-done`, text: "Done", onclick: () => finishRename(profile.id, $(`profile-${profile.id}-label`).value) }));
    } else {
      actions.append(
        iconButton(`profile-${profile.id}-rename`, `Rename ${name}`, ["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"], () => {
          commitRename();
          renaming = profile.id;
          renderProfiles();
          const input = $(`profile-${profile.id}-label`);
          input.focus();
          input.select();
        }),
        iconButton(`profile-${profile.id}-remove`, `Remove ${name}`, ["M18 6L6 18", "M6 6l12 12"], () => removeProfile(profile.id))
      );
    }
    // While renaming the grip cannot be used, but it keeps its place so the
    // radio and the field do not move.
    const grip = renaming === profile.id ? h("span", { class: "drag-spacer", "aria-hidden": "true" }) : dragHandle(profile, name);
    return h("div", { class: "profile", "data-default": isDefault, "data-pending": pending, "data-id": profile.id }, grip, radio, text, actions);
  }

  function finishRename(id, value) {
    const profile = draftProfiles.find((p) => p.id === id);
    renaming = null;
    if (profile) profile.label = value.trim().slice(0, 60) || null;
    saveSoon();
    renderProfiles();
    const again = $(`profile-${id}-rename`);
    if (again) again.focus();
  }

  // Keeps the name typed in an open rename field, if any, and closes it (the
  // caller redraws). Returns whether one was open. `field` is the field
  // itself when it may be out of the page already.
  function commitRename(field = null) {
    if (!renaming) return false;
    const id = renaming;
    renaming = null;
    const input = field || $(`profile-${id}-label`);
    const profile = draftProfiles.find((p) => p.id === id);
    if (input && profile) profile.label = input.value.trim().slice(0, 60) || null;
    return true;
  }

  // The add row: a provider, a model (the local provider's is the same
  // dropdown of the server's models as its card), an optional name.
  let addOpen = false; // the add row is behind a button, open on an empty list

  function renderAddRow(focusKey = false) {
    const row = $("add-profile");
    const keepModel = $("add-model") ? $("add-model").value : "";
    const keepLabel = $("add-label") ? $("add-label").value : "";
    row.textContent = "";
    const open = addOpen || draftProfiles.length === 0;
    row.setAttribute("data-open", String(open));
    if (!open) {
      row.appendChild(
        h("button", {
          type: "button",
          class: "btn",
          id: "add-toggle",
          text: "+ Add model",
          onclick: () => {
            addOpen = true;
            renderAddRow();
            $("add-provider").focus();
          },
        })
      );
      return;
    }
    // The tiers on offer come from the live model list; the dropdown redraws
    // when it arrives.
    const eff = addEffective();
    const addType = typeOfProvider(eff);
    // An API key's model list is asked for only once the key is whole (not just the start filled in).
    loadTiers(eff, addType === "api" && detectApiProvider(addKey) === eff ? addKey.trim() : "");
    const setProvider = (id, { fillKey = false } = {}) => {
      addProvider = id;
      typeModelByHand.add = false;
      // Choosing a local model always reads what its server has (there is no Refresh button).
      if (id === "local") findModels("local");
      // Picking an API provider fills in the start of its keys (unless the key typed already is its own); "-" clears a start.
      if (typeOfProvider(id) === "api") {
        const bareStart = Object.values(API_KEY_START).includes(addKey.trim());
        if (id === NO_PROVIDER) {
          if (bareStart) addKey = "";
        } else if (detectApiProvider(addKey) !== id && (bareStart || !addKey.trim() || fillKey)) addKey = API_KEY_START[id];
      }
      // With no model saved yet, the card below follows this choice: a local model that runs in the browser becomes
      // the selected provider, so its own fields show and what is typed there is saved as the first model (a
      // subscription only hides the local fields, and an API key is typed in this row, see cardProviderNow).
      if (draftProfiles.length === 0) {
        if (typeOfProvider(id) !== "api" && runtimeOf(id) === "extension") selected = id;
        render();
        if (fillKey && $("add-apikey")) {
          $("add-apikey").focus();
          $("add-apikey").setSelectionRange($("add-apikey").value.length, $("add-apikey").value.length);
        }
      } else renderAddRow(fillKey);
    };
    const typeSelect = h("select", { id: "add-type", onchange: () => setProvider(ADD_TYPES.find(([t]) => t === typeSelect.value)[2][0]) });
    for (const [value, text] of ADD_TYPES) typeSelect.appendChild(h("option", { value, text, selected: value === addType }));
    const [, , providerIds] = ADD_TYPES.find(([t]) => t === addType);
    const select = h("select", { id: "add-provider", disabled: addType === "local", onchange: () => setProvider(select.value, { fillKey: true }) });
    for (const id of providerIds) if (id === NO_PROVIDER || catalog[id]) select.appendChild(h("option", { value: id, text: ADD_PROVIDER_NAMES[id], selected: id === addProvider }));
    // An API key is pasted here. Its prefix names the provider, so pasting one switches the Provider to match;
    // a key with no known prefix leaves the choice as it was, and is never tried against another provider.
    let keyRow = null;
    if (addType === "api") {
      const shown = h("span", { class: "key-shown", "aria-hidden": "true", text: maskKey(addKey) });
      const keyInput = h("input", {
        type: "text",
        class: "key-input",
        id: "add-apikey",
        autocomplete: "off",
        spellcheck: "false",
        placeholder: "Paste your API key",
        value: addKey,
        oninput: () => {
          addKey = keyInput.value;
          shown.textContent = maskKey(addKey);
          const found = detectApiProvider(addKey);
          if (found && found !== addProvider) {
            addProvider = found;
            typeModelByHand.add = false;
            renderAddRow();
            const again = $("add-apikey");
            again.focus();
            again.setSelectionRange(again.value.length, again.value.length);
          } else if (found) loadTiers(eff, addKey.trim());
          renderSignInLight();
        },
      });
      keyRow = h("div", { class: "field wide" }, h("label", { for: "add-apikey", text: "API key" }), h("div", { class: "masked-key" }, keyInput, shown));
    }
    let model;
    if (eff === NO_PROVIDER) {
      // No provider yet, so no models to list.
      model = h("select", { id: "add-model", disabled: true }, h("option", { value: "", text: "-" }));
    } else if (addProvider === "local" && !typeModelByHand.add) {
      // "Other" in this dropdown types a name here, not in the card.
      model = modelSelect("local", keepModel && (foundModels.local || []).includes(keepModel) ? keepModel : "", { id: "add-model", autocomplete: "off", spellcheck: "false" }, "add");
    } else if (presetsFor(eff) && !typeModelByHand.add) {
      const presets = presetsFor(eff);
      model = presetSelect(eff, keepModel && presets.some(([v]) => v === keepModel) ? keepModel : "", { id: "add-model", autocomplete: "off", spellcheck: "false" }, "add");
    } else {
      const required = catalog[eff].requires.includes("model");
      model = h("input", {
        type: "text",
        id: "add-model",
        autocomplete: "off",
        spellcheck: "false",
        value: addProvider === "local" ? keepModel : "",
        placeholder: required ? "Model name" : defaultModelOf(eff) || "Default",
      });
    }
    const label = h("input", { type: "text", id: "add-label", autocomplete: "off", maxlength: "60", placeholder: "Optional", value: keepLabel });
    row.append(
      ...[
      h("div", { class: "field" }, h("label", { for: "add-type", text: "Type" }), typeSelect),
      h("div", { class: "field" }, h("label", { for: "add-provider", text: "Provider" }), select),
      h(
        "div",
        { class: "field" },
        h("label", { for: "add-model", text: "Model" }),
        model
      ),
      h("div", { class: "field" }, h("label", { for: "add-label" }, "Nickname", h("span", { class: "opt", text: " (optional)" })), label),
      keyRow,
      h(
        "div",
        { class: "add-actions" },
        h("button", { type: "button", class: "btn primary", id: "add-profile-button", text: "Add model", onclick: addProfile }),
        draftProfiles.length
          ? h("button", {
              type: "button",
              class: "btn",
              id: "add-cancel",
              text: "Cancel",
              onclick: () => {
                addOpen = false;
                profilesNote(null, "");
                renderAddRow();
                $("add-toggle").focus();
              },
            })
          : null
      )
      ].filter(Boolean)
    );
    if (addProvider === "local") row.appendChild(h("p", { class: "hint add-note", id: "local-models-note", text: modelsNote.local || "" }));
    renderSignInLight();
    // The local server settings follow the add row's type.
    // Picking a provider put the start of its key in the field: the cursor goes there, ready for the rest.
    if (focusKey && $("add-apikey")) {
      const input = $("add-apikey");
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }

  function addProfile() {
    const provider = $("add-provider").value;
    if (provider === NO_PROVIDER) {
      profilesNote("error", "Choose a provider first.");
      $("add-provider").focus();
      return;
    }
    const typedKey = typeOfProvider(provider) === "api" ? addKey.trim() : "";
    // Just the filled-in start of a key is not a key.
    if (typeOfProvider(provider) === "api" && typedKey.length <= (API_KEY_START[provider] || "").length) {
      profilesNote("error", `Paste your ${ADD_PROVIDER_NAMES[provider]} API key first.`);
      $("add-apikey").focus();
      return;
    }
    const raw = $("add-model").value.trim();
    const model = raw && raw !== OTHER ? raw : null;
    const label = $("add-label").value.trim().slice(0, 60) || null;
    if (!model && catalog[provider].requires.includes("model")) {
      profilesNote("error", `Choose a model for ${catalog[provider].label} first.`);
      $("add-model").focus();
      return;
    }
    if (draftProfiles.some((p) => p.provider === provider && (p.model || null) === model)) {
      profilesNote("error", "That model is already in the list.");
      return;
    }
    if (draftProfiles.length >= MAX_PROFILES) {
      profilesNote("error", `At most ${MAX_PROFILES} models can be saved.`);
      return;
    }
    const profile = { id: newProfileId(provider), provider, model, label };
    draftProfiles.push(profile);
    saveSoon();
    $("add-label").value = "";
    if ($("add-model").tagName === "INPUT") $("add-model").value = "";
    typeModelByHand.add = false;
    // The key goes where the provider's own card keeps it, and is saved with the model.
    if (typedKey) {
      addKey = "";
      keyAction[`${runtimeOf(provider)}:${provider}`] = "replace";
    }
    // The new model becomes the default, so its connection fields show below
    // the list. A provider that still needs its key waits for it (autoSave).
    addOpen = false;
    // Said once the save lands (settleAdd), not before: the browser may
    // still be asking whether the extension may reach the provider.
    pendingAdd = { id: profile.id, name: profileName(profile) };
    chooseDefault(profile.id);
    if (typedKey && $(`${provider}-apiKey`)) $(`${provider}-apiKey`).value = typedKey;
    profilesNote("", `Adding ${pendingAdd.name}...`);
    if ($("add-toggle")) $("add-toggle").focus();
  }

  // A model added in the list but not saved yet: { id, name } or null.
  let pendingAdd = null;
  // The id of that model while the browser has not allowed its server.
  let waitingAccess = null;

  // While the browser asks for access to a model being added, the session
  // remembers it: the prompt can outlive a reload or a closed tab, and an
  // Allow pressed then saves nothing, since the model was only on that page.
  // The next Settings page says so (dropAbandonedAdd).
  const ASKING_KEY = "settingsAddAsking";
  const session = () => (api.storage && api.storage.session) || null;
  function rememberAsking(name, pattern) {
    if (session()) Promise.resolve(session().set({ [ASKING_KEY]: { name, pattern } })).catch(() => {});
  }
  function forgetAsking() {
    if (session()) Promise.resolve(session().remove(ASKING_KEY)).catch(() => {});
  }
  async function dropAbandonedAdd() {
    if (!session()) return;
    let asked = null;
    try {
      asked = (await session().get(ASKING_KEY))[ASKING_KEY] || null;
    } catch {
      return;
    }
    if (!asked || typeof asked.name !== "string" || typeof asked.pattern !== "string") return;
    forgetAsking();
    if (pendingAdd) return;
    const host = asked.pattern.replace(/\/\*$/, "");
    profilesNote("error", `${asked.name} was not added: the page closed while the browser was asking for access to ${host}. Add it again.`);
    // The old prompt may still be open; an Allow there helps the next try.
    if (api.permissions && api.permissions.onAdded) {
      const allowed = (granted) => {
        if (!(granted.origins || []).includes(asked.pattern)) return;
        api.permissions.onAdded.removeListener(allowed);
        if ($("profiles-note").textContent.startsWith(`${asked.name} was not added`)) profilesNote("", `Access to ${host} is allowed now. Add ${asked.name} again to save it.`);
      };
      api.permissions.onAdded.addListener(allowed);
    }
  }

  // After a save: the added model is in, so say so. Otherwise the note is
  // left alone: it says something else, such as "Removed X." (a model
  // removed before its save already replaced its Adding note that way).
  function settleAdd() {
    const pending = pendingAdd;
    pendingAdd = null;
    waitingAccess = null;
    if (pending && draftProfiles.some((p) => p.id === pending.id)) profilesNote("ok", `Added ${pending.name}.`);
  }

  // A save that did not land leaves the added model only on this page.
  function addNotSaved() {
    if (pendingAdd) profilesNote("error", `${pendingAdd.name} is not saved yet.`);
  }

  function renderProfiles() {
    keepingFocus(() => {
      const list = $("profiles");
      list.textContent = "";
      draftProfiles.forEach((profile, i) => list.appendChild(profileRow(profile, i)));
      renderAddRow();
    });
  }

  // The list and default to save: the default is the selected row. When the
  // selected provider has no row yet (a first run, before anything is added),
  // an entry is made for it.
  function profilesForSave() {
    const provider = selected;
    const list = draftProfiles.map((p) => ({ ...p }));
    let active = list.find((p) => p.id === draftActive) || null;
    if (!active || active.provider !== provider) {
      const model = chosenModel(provider);
      active = list.find((p) => p.provider === provider && (p.model || null) === model) || null;
      if (!active) {
        active = { id: newProfileId(provider), provider, model, label: null };
        list.push(active);
      }
    }
    return { profiles: list.slice(0, MAX_PROFILES), activeProfile: active.id };
  }

  // The entries that run through the helper, for the companion's own list.
  function helperProfiles(list) {
    return list.filter((p) => runtimeOf(p.provider) === "helper");
  }

  // ---- reading the form back --------------------------------------------------------

  function collectFields(id) {
    const fields = {};
    const runtime = runtimeOf(id);
    for (const field of catalog[id].fields) {
      if (isLocked(id, field)) continue;
      if (field === "apiKey") {
        if (keyAction[`${runtime}:${id}`] === "remove") fields.apiKey = null;
        else {
          const input = $(`${id}-apiKey`);
          const typed = input ? input.value.trim() : "";
          if (typed) fields.apiKey = typed;
        }
        continue;
      }
      if (field === "model") {
        fields.model = chosenModel(id);
        continue;
      }
      const raw = $(`${id}-${field}`).value.trim();
      if (field === "contextTokens") fields[field] = raw === "" ? null : Number(raw);
      else fields[field] = raw === "" ? null : raw;
    }
    return fields;
  }

  function collectOptions(inBrowser) {
    const options = {};
    if (inBrowser || !helperLocked("autoClearContext")) options.autoClearContext = $("autoClearContext").checked;
    if (inBrowser || !helperLocked("localMaxHistoryTurns")) {
      const turns = $("localMaxHistoryTurns").value.trim();
      options.localMaxHistoryTurns = turns === "" ? null : Number(turns);
    }
    return options;
  }

  // The patch for the companion (helper runtime), in its own shape.
  function helperPatch(plan) {
    const id = selected;
    const patch = { provider: helperLocked("provider") ? undefined : id, providers: { ...(runtimeOf("local") === "helper" ? localServerFields() : {}), [id]: collectFields(id) }, options: collectOptions(false) };
    if (plan) {
      patch.profiles = helperProfiles(plan.profiles);
      if (patch.profiles.some((p) => p.id === plan.activeProfile) && !helperLocked("provider") && !helperLocked("model")) patch.activeProfile = plan.activeProfile;
    }
    return patch;
  }

  // The patch for the extension (browser runtime).
  // The local server's address, window and key as typed in Advanced, for a save made while another provider is
  // selected (the model is never touched: it is chosen in the list).
  function localServerFields() {
    if (selected === "local" || !$("local-baseUrl")) return {};
    const fields = collectFields("local");
    delete fields.model;
    return { local: fields };
  }

  function extensionPatch(plan) {
    const id = selected;
    const patch = { provider: id, runtime: "extension", providers: { ...localServerFields(), [id]: collectFields(id) }, options: collectOptions(true) };
    if (plan) Object.assign(patch, plan);
    return patch;
  }

  // Keeps the companion's list in step after a save in the browser runtime,
  // when a helper is there to tell (best effort: a helper that is not running
  // gets the list with the next save made through it).
  async function syncHelperProfiles(plan) {
    if (!helper) return;
    const res = await rpc("setProfiles", { profiles: helperProfiles(plan.profiles) });
    if (res.ok) helper = res.result;
  }

  // ---- actions ----------------------------------------------------------------------------

  let modelsSeq = 0;
  let modelsAsking = null; // the request for the local server's models that is in flight, if any
  async function findModels(id, { quiet = false } = {}) {
    if (id !== "local") return;
    const inBrowser = runtimeOf(id) === "extension";
    // Asked first, while this still counts as the click.
    const pattern = inBrowser ? originPatternFor(id) : null;
    const allowed = inBrowser && !quiet ? requestPermission(pattern, id) : Promise.resolve(true);
    // The Refresh button and its note are in the add row, which may be closed.
    const say = (text) => {
      modelsNote[id] = text;
      if ($(`${id}-models-note`)) $(`${id}-models-note`).textContent = text;
    };
    const busy = (on) => {
      if ($(`${id}-find`)) $(`${id}-find`).disabled = on;
    };
    busy(true);
    say("Looking");
    const baseInput = $(`${id}-baseUrl`);
    const keyInput = $(`${id}-apiKey`);
    const params = {
      provider: id,
      baseUrl: baseInput ? baseInput.value.trim() || undefined : undefined,
      apiKey: keyInput && keyInput.value.trim() ? keyInput.value.trim() : undefined,
    };
    if (!(await allowed)) {
      busy(false);
      say(deniedMessage(pattern));
      return;
    }
    // The same question already on its way (choosing Local and an edited address can both ask): one answer is enough.
    const asking = JSON.stringify(params);
    if (modelsAsking === asking) return;
    modelsAsking = asking;
    const mine = ++modelsSeq;
    let res;
    try {
      res = inBrowser ? await worker("lc-tutor:settings-models", params) : await rpcStarting("models", params, undefined, say);
    } finally {
      if (modelsAsking === asking) modelsAsking = null;
    }
    busy(false);
    // An older question answering after a newer one must not replace the newer list.
    if (mine !== modelsSeq) return;
    if (!res.ok) {
      say(res.error.message);
      return;
    }
    const names = res.result.models;
    foundModels[id] = names;
    // A list is its own answer: only a problem needs saying.
    say(names.length ? "" : res.result.message || "No models found.");
    // Only the add row lists the server's models, so only it is redrawn: a whole-page redraw arriving late could
    // swallow a click made meanwhile, and would disturb what is being typed.
    if (addOpen || draftProfiles.length === 0) renderAddRow();
  }

  async function runTest() {
    const inBrowser = runtimeOf(selected) === "extension";
    const pattern = inBrowser ? originPatternFor(selected) : null;
    const allowed = inBrowser ? requestPermission(pattern) : Promise.resolve(true);
    const button = $("test");
    button.disabled = true;
    showResult("test-result", "", "Testing...");
    const patch = inBrowser ? extensionPatch() : helperPatch();
    if (!(await allowed)) {
      button.disabled = false;
      showResult("test-result", "error", deniedMessage(pattern));
      return;
    }
    const res = inBrowser ? await worker("lc-tutor:settings-test", { patch }) : await rpcStarting("test", { patch }, 100000, (t) => showResult("test-result", "", t));
    button.disabled = false;
    if (!res.ok) {
      showResult("test-result", "error", res.error.message);
      return;
    }
    showResult("test-result", res.result.ok ? "ok" : "error", res.result.message);
    // A test of the running subscription sets or clears its "Sign-in
    // needed" (the companion keeps it), so the header follows.
    if (!inBrowser) refreshAttention();
  }

  // A validation message names the setting the way the code does
  // ("baseUrl must be a full URL ..."); the student reads it the way the
  // page labels it ("Server URL must be a full URL ..."), with long numbers
  // grouped (2,000,000).
  const ERROR_FIELD_LABELS = {
    ...FIELD_LABELS,
    localMaxHistoryTurns: "Exchanges a local model remembers",
    autoClearContext: "Clear context on new problem",
  };
  function readableError(error) {
    let text = String((error && error.message) || "Something went wrong.");
    const field = error && error.field;
    if (field && Object.prototype.hasOwnProperty.call(ERROR_FIELD_LABELS, field) && text.startsWith(`${field} `)) {
      text = `${ERROR_FIELD_LABELS[field]}${text.slice(field.length)}`;
    }
    text = text.replace(/\bbetween (\d+) and (\d+)\b/, (_, a, b) => `between ${Number(a).toLocaleString("en-US")} and ${Number(b).toLocaleString("en-US")}`);
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function failSave(error) {
    // Not saved, and the form keeps what was entered: fixing the field saves
    // again. Focus is not moved, since the student may be typing elsewhere.
    showResult("save-result", "error", `Not saved. ${readableError(error)}`);
    addNotSaved();
    const target = error.field === "model" ? $(`profile-${draftActive}-radio`) : error.field ? $(`${selected}-${error.field}`) : null;
    if (target) target.setAttribute("aria-invalid", "true");
    // A removal the helper refused leaves the key as it was.
    const runtime = runtimeOf(selected);
    if (keyAction[`${runtime}:${selected}`] === "remove") {
      delete keyAction[`${runtime}:${selected}`];
      const message = $("save-result").textContent;
      renderAfterSave();
      showResult("save-result", "error", message);
    }
  }

  // Settings save themselves: a change to a field saves when the field is
  // left (the browser's "change"), a choice, an add, a remove or a toggle
  // saves at once. Saves run one at a time, and one asked for during another
  // runs right after it, so the last word wins. Only the prompts have a
  // button of their own, since saving one starts a new conversation.
  let saveTimer = null;
  let saving = false;
  let saveAgain = false;

  function saveSoon(delay = 300) {
    clearTimeout(saveTimer);
    if (!catalog || !selected) return;
    $("save-result").dataset.saved = "pending";
    saveTimer = setTimeout(autoSave, delay);
  }

  async function autoSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (saving) {
      saveAgain = true;
      return;
    }
    // The last model was removed: nothing is chosen any more. (Saving the form would put the selected provider
    // back as a model.)
    if (draftProfiles.length === 0 && ((ext && ext.settings.provider) || (helper && helper.settings.profiles && helper.settings.profiles.length))) {
      saving = true;
      try {
        await clearModels();
      } finally {
        saving = false;
      }
      return;
    }
    // Waiting for the helper: the form is dimmed and changes are kept
    // in the draft until it runs (the page saves them then).
    if (!usable(selected)) {
      saveWaiting = true;
      return;
    }
    // A provider that needs a key is not saved until it has one, so adding
    // it or choosing where it runs shows what is missing, not an error.
    if (keyMissing(selected)) {
      showResult("save-result", "", `Enter the ${catalog[selected].label} to start using it.`);
      addNotSaved();
      return;
    }
    saving = true;
    try {
      await save();
    } finally {
      saving = false;
    }
    if (saveAgain) {
      saveAgain = false;
      saveSoon(0);
    }
  }

  // Removing the last model leaves nothing chosen, as on a first run. Saved keys and server settings are kept.
  async function clearModels() {
    showResult("save-result", "", "Saving...");
    const res = await worker("lc-tutor:settings-save", { patch: { provider: null, profiles: [], activeProfile: null } });
    if (!res.ok) {
      failSave(res.error);
      return;
    }
    ext = res.result;
    loadDraft(ext.settings);
    // The helper keeps its own copy of the list, which would bring the models back on the next visit.
    if (helper) {
      const emptied = await rpc("setProfiles", { profiles: [], clearChoice: true });
      if (emptied.ok) helper = emptied.result;
    }
    selected = helper && helperChosen() ? helper.settings.provider : "local";
    addOpen = false;
    // The note under the list keeps what was removed and says what that leaves.
    const removed = $("profiles-note").textContent.trim();
    clearResults();
    render();
    showResult("save-result", "ok", "");
    profilesNote(null, [removed, "No model is set up."].filter(Boolean).join(" "));
  }

  // The provider needs a key that is neither saved nor typed.
  function keyMissing(id) {
    if (!catalog[id].requires.includes("apiKey")) return false;
    const info = infoFor(id);
    const typed = $(`${id}-apiKey`);
    return !(info && info.hasKey) && !(typed && typed.value.trim());
  }

  // The page is going away with a change not yet saved: save it now.
  function flushSave() {
    if (saveTimer && usable(selected)) autoSave();
  }

  function showNotAllowed(pattern) {
    const host = pattern.replace(/\/\*$/, "");
    showResult("save-result", "error", `Not saved: the browser has not allowed the extension to reach ${host}. `);
    $("save-result").appendChild(h("button", { type: "button", class: "btn", id: "allow-save", text: "Allow and save", onclick: () => autoSave() }));
  }

  async function save() {
    // A name still being typed is part of what is saved.
    if (commitRename()) renderProfiles();
    const inBrowser = runtimeOf(selected) === "extension";
    const pattern = inBrowser ? originPatternFor(selected) : null;
    // Asked first. Right after the student's last click or key press the
    // browser may still show its prompt; with the access already granted it
    // never does.
    const allowed = inBrowser ? requestPermission(pattern) : Promise.resolve(true);
    showResult("save-result", "", "Saving...");
    let asking = inBrowser;
    if (inBrowser && pendingAdd) {
      // While the browser's prompt is open, say what it waits for. A pattern
      // the browser cannot use (an ftp:// address) throws right away rather
      // than rejecting; the save below reports it.
      const name = pendingAdd.name;
      new Promise((resolve) => resolve(api.permissions.contains({ origins: [pattern] }))).then(
        (has) => {
          if (!(asking && !has && pendingAdd && pendingAdd.name === name)) return;
          profilesNote("", `Adding ${name}... Allow ${pattern.replace(/\/\*$/, "")} in the browser's prompt to save it.`);
          rememberAsking(name, pattern);
          waitingAccess = pendingAdd.id;
          renderProfiles();
        },
        () => {}
      );
    }
    const plan = profilesForSave();
    if (inBrowser) {
      const patch = extensionPatch(plan);
      const granted = await allowed;
      asking = false;
      forgetAsking();
      if (granted && waitingAccess) {
        waitingAccess = null;
        renderProfiles();
      }
      if (!granted) {
        showNotAllowed(pattern);
        addNotSaved();
        return;
      }
      const res = await worker("lc-tutor:settings-save", { patch });
      if (!res.ok) {
        failSave(res.error);
        return;
      }
      forgetKeyActions("extension");
      ext = res.result;
      loadDraft(ext.settings);
      settleAdd();
      renderAfterSave();
      showResult("save-result", "ok", `Saved. The ${roleName().toLowerCase()} now runs in the browser with ${activeLabel(ext.active)}.`);
      syncHelperProfiles(plan);
      return;
    }
    const res = await rpcStarting("save", { patch: helperPatch(plan) }, undefined, (t) => showResult("save-result", "", t));
    if (!res.ok) {
      failSave(res.error);
      return;
    }
    helper = res.result;
    // The extension remembers that this provider runs through the helper, so
    // captures and the Tutor panel go to the relay.
    const provider = helper.settings.provider;
    const routed = await worker("lc-tutor:settings-save", { patch: { provider, runtime: "helper", ...(runtimeOf("local") === "extension" && Object.keys(localServerFields()).length ? { providers: localServerFields() } : {}), ...plan } });
    if (routed.ok) {
      ext = routed.result;
      loadDraft(ext.settings);
      settleAdd();
    } else addNotSaved();
    forgetKeyActions("helper");
    selected = provider;
    renderAfterSave();
    if (!routed.ok) {
      showResult("save-result", "error", `Saved in the helper, but the extension could not switch to it: ${routed.error.message}`);
      return;
    }
    showResult("save-result", "ok", `Saved. The ${roleName().toLowerCase()} now uses ${activeLabel(helper.active)}.`);
  }

  // Redraws from what was saved, but keeps what is being typed in another
  // field (a save from one field's "change" lands while the next is open).
  function renderAfterSave() {
    const active = document.activeElement;
    const typing = active && active.closest && active.closest("#providers, #behavior, #local-server") && active.id ? active : null;
    const keep = {};
    if (typing) {
      for (const el of document.querySelectorAll("#providers input[id], #providers select[id], #behavior input[id], #local-server input[id]")) {
        // A key that was saved is shown as saved; one being typed stays.
        if (/-apiKey$/.test(el.id) && el !== active) continue;
        keep[el.id] = el.type === "checkbox" ? el.checked : el.value;
      }
    }
    render();
    for (const [id, value] of Object.entries(keep)) {
      const el = $(id);
      if (!el || el.disabled) continue;
      if (el.type === "checkbox") el.checked = value;
      else if (el.tagName === "SELECT") {
        if ([...el.options].some((o) => o.value === value)) el.value = value;
      } else el.value = value;
    }
  }

  function forgetKeyActions(runtime) {
    for (const key of Object.keys(keyAction)) if (key.startsWith(`${runtime}:`)) delete keyAction[key];
  }

  // ---- prompts ------------------------------------------------------------------------
  //
  // The two prompts the Tutor panel's Tutor | Interviewer switch chooses
  // between. The extension keeps them (ext.settings.prompts: the text the
  // student wrote, or null for the default that ships with this version); the
  // helper keeps a copy for its own tutor, brought in step after every save
  // and whenever this page opens with the helper running.
  //
  // They have their own Save and Reset buttons, outside the form: a save
  // starts a new conversation, so it is never a side effect of saving the
  // model. The editor is drawn only when it has to be (on load, after a save,
  // on choosing the other prompt), never by render(), which runs on a timer
  // while the helper is waited for and would wipe what is being typed.

  const PROMPT_MODES = [
    ["tutor", "Tutor"],
    ["interviewer", "Interviewer"],
  ];
  let promptMode = "tutor"; // the prompt the editor shows
  const promptDrafts = {}; // mode -> the text in the editor

  const promptDefault = (mode) => ext.settings.promptDefaults[mode];
  const promptIsDefault = (mode) => !(ext.settings.prompts && ext.settings.prompts[mode]);
  const savedPrompt = (mode) => (promptIsDefault(mode) ? promptDefault(mode) : ext.settings.prompts[mode]);
  const promptLabel = (mode) => PROMPT_MODES.find(([id]) => id === mode)[1];

  function updatePromptMeta() {
    const mode = promptMode;
    const text = promptDrafts[mode].replace(/\r\n?/g, "\n");
    const max = ext.settings.promptMaxChars;
    const dirty = text.trim() !== savedPrompt(mode).trim();
    // Nothing is said about an unedited default prompt.
    const state = dirty ? "Unsaved changes" : promptIsDefault(mode) ? "" : "Edited prompt";
    $("prompt-state").textContent = state;
    const count = $("prompt-count");
    count.textContent = `${text.length.toLocaleString()} / ${max.toLocaleString()}`;
    count.classList.toggle("over", text.length > max);
    $("prompt-text").setAttribute("aria-invalid", String(text.length > max));
    $("prompt-save").disabled = !dirty || text.length > max;
    // Nothing to reset when the saved prompt is the default and the editor
    // already shows it.
    $("prompt-reset").disabled = promptIsDefault(mode) && text.trim() === promptDefault(mode).trim();
  }

  function renderPrompts() {
    const card = $("prompts-card");
    if (!ext || !ext.settings || !ext.settings.promptDefaults) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const mode = promptMode;
    if (promptDrafts[mode] === undefined) promptDrafts[mode] = savedPrompt(mode);
    // The same tab bar stays on the page across redraws, so the highlight can
    // slide from one option to the other instead of jumping.
    let tabs = document.querySelector("#prompts-body .prompt-tabs");
    if (!tabs) {
      tabs = h(
        "div",
        { class: "prompt-tabs", role: "group", "aria-label": "Prompt to edit" },
        h("span", { class: "prompt-thumb", "aria-hidden": "true" }),
        ...PROMPT_MODES.map(([id, label]) =>
          h("button", {
            type: "button",
            class: "prompt-tab",
            text: label,
            onclick: () => {
              if (promptMode === id) return;
              promptMode = id;
              renderPrompts();
            },
          })
        )
      );
    }
    tabs.style.setProperty("--i", String(Math.max(0, PROMPT_MODES.findIndex(([id]) => id === mode))));
    [...tabs.querySelectorAll(".prompt-tab")].forEach((tab, n) => tab.setAttribute("aria-pressed", String(PROMPT_MODES[n][0] === mode)));
    const area = h("textarea", { id: "prompt-text", class: "prompt-text", spellcheck: "false", "aria-label": `${promptLabel(mode)} prompt`, "aria-describedby": "prompt-meta" });
    area.value = promptDrafts[mode];
    area.addEventListener("input", () => {
      promptDrafts[mode] = area.value;
      showResult("prompt-result", "", "");
      updatePromptMeta();
    });
    const meta = h("div", { class: "prompt-meta", id: "prompt-meta" }, h("span", { id: "prompt-state" }), h("span", { id: "prompt-count" }));
    const actions = h(
      "div",
      { class: "actions" },
      h("button", { type: "button", id: "prompt-save", class: "btn primary", text: "Save prompt", onclick: () => savePrompt(mode, false) }),
      h("button", { type: "button", id: "prompt-reset", class: "btn", text: "Reset to default", onclick: () => askReset(mode, actions) }),
      h("p", { id: "prompt-result", class: "result", role: "status", "aria-live": "polite" })
    );
    $("prompts-body").replaceChildren(tabs, area, meta, actions);
    updatePromptMeta();
  }

  // Resetting throws the prompt's edits away, so it is asked once more, in
  // place of the buttons (never a browser dialog).
  function askReset(mode, actions) {
    const keep = () => {
      confirmBox.replaceWith(actions);
      $("prompt-reset").focus();
    };
    const confirmBox = h(
      "div",
      { class: "prompt-confirm", id: "prompt-confirm", role: "alertdialog", "aria-label": "Reset the prompt?" },
      h("p", { class: "hint", text: `Put the ${promptLabel(mode)} prompt back to the default? Your changes to it are lost.` }),
      h(
        "div",
        { class: "actions" },
        h("button", { type: "button", id: "prompt-reset-confirm", class: "btn", text: "Reset", onclick: () => {
          confirmBox.replaceWith(actions);
          savePrompt(mode, true);
        } }),
        h("button", { type: "button", id: "prompt-reset-cancel", class: "btn", text: "Keep my prompt", onclick: keep })
      )
    );
    actions.replaceWith(confirmBox);
    $("prompt-reset-cancel").focus();
  }

  // Saves one prompt (or, with `reset`, puts it back to the default) in the
  // extension, then in the helper's copy. A blank prompt, or one equal to the
  // default, is stored as "the default".
  async function savePrompt(mode, reset) {
    const typed = reset ? "" : promptDrafts[mode].replace(/\r\n?/g, "\n").trim();
    const value = !typed || typed === promptDefault(mode).trim() ? null : typed;
    $("prompt-save").disabled = true;
    $("prompt-reset").disabled = true;
    showResult("prompt-result", "", "Saving...");
    const res = await worker("lc-tutor:settings-save", { patch: { prompts: { [mode]: value } } });
    if (!res.ok) {
      updatePromptMeta();
      showResult("prompt-result", "error", res.error.message);
      return;
    }
    ext = res.result;
    promptDrafts[mode] = savedPrompt(mode);
    renderPrompts();
    const note = await mirrorPromptsToHelper((text) => showResult("prompt-result", "", text));
    const done = `${reset ? "Reset." : "Saved."}${note ? ` ${note}` : ""}`;
    showResult("prompt-result", "ok", done);
    // A plain "Saved." or "Reset." goes after a moment, as the GitHub card's
    // notes do; one that says what still needs doing stays.
    if (!note) {
      setTimeout(() => {
        const el = $("prompt-result");
        if (el && el.textContent === done) showResult("prompt-result", "", "");
      }, PROMPT_NOTE_MS);
    }
  }
  const PROMPT_NOTE_MS = 6000;

  // Gives the helper's tutor the same mode and prompts. Quiet when there is
  // no helper in use; otherwise returns a note when it could not be done. When
  // the tutor runs through the helper but it is not running (it only runs
  // while a LeetCode problem is open), it is started first, as Save does.
  async function mirrorPromptsToHelper(note) {
    if (!helper && ext.settings.runtime !== "helper") return "";
    const prompts = ext.settings.prompts || {};
    const patch = { mode: ext.settings.mode, prompts: { tutor: prompts.tutor || null, interviewer: prompts.interviewer || null } };
    const res = helper ? await rpc("save", { patch }) : await rpcStarting("save", { patch }, undefined, note);
    if (res.ok) {
      helper = res.result;
      return "";
    }
    return `The helper did not take it yet (${res.error.message}).`;
  }

  // A helper whose mode or prompts differ from the extension's (it was off
  // when they changed) is brought in step when this page opens.
  async function reconcileHelperPrompts() {
    if (!helper || !helper.settings || !ext || !ext.settings.prompts) return;
    const theirs = helper.settings.prompts || {};
    const mine = ext.settings.prompts;
    const same = PROMPT_MODES.every(([id]) => (theirs[id] || null) === (mine[id] || null)) && (helper.settings.mode || "tutor") === (ext.settings.mode || "tutor");
    if (!same) await mirrorPromptsToHelper();
  }

  // Keeps the mode chosen in the Tutor tab current while this page stays open
  // (it is mirrored to the helper); the editor itself is left alone.
  async function refreshPromptTags() {
    if (!ext || $("prompts-card").hidden) return;
    const res = await worker("lc-tutor:settings-get");
    if (!res.ok || !res.result.settings || res.result.settings.mode === ext.settings.mode) return;
    ext.settings.mode = res.result.settings.mode;
    renderConnection();
  }

  // ---- loading ------------------------------------------------------------------------

  // Only the header's "Sign-in needed" from the companion: a full loadHelper
  // would redraw the form and lose what was typed in it.
  async function refreshAttention() {
    if (!helper) return;
    const res = await rpc("get", {});
    if (!res.ok || !helper) return;
    helper.attention = res.result.attention || null;
    renderConnection();
  }

  async function loadHelper() {
    const res = await rpc("get", {});
    if (!res.ok) {
      if (helper === null) helperOffline = res.error.offline || "relay-down";
      if (catalog) render();
      return;
    }
    helper = res.result;
    helperOffline = null;
    render();
  }

  async function load() {
    await loadAll();
    // The helper's state, once the page knows whether the relay answers.
    refreshHelper();
    dropAbandonedAdd();
    renderPrompts();
    await reconcileHelperPrompts();
  }

  async function loadAll() {
    const res = await worker("lc-tutor:settings-get");
    if (!res.ok) {
      setConnection(false, "Extension error");
      showResult("save-result", "error", res.error.message);
      return;
    }
    ext = res.result;
    catalog = PROVIDERS;
    try {
      const stored = await api.storage.local.get(BAR_STYLE_KEY);
      barByDifficulty = stored[BAR_STYLE_KEY] !== "green";
    } catch {
      barByDifficulty = true;
    }
    loadDraft(ext.settings);
    for (const [id, runtime] of Object.entries(ext.settings.runtimes)) runtimeChoice[id] = runtime;
    selected = ext.settings.provider;
    const helperFirst = rpc("get", {});
    // The extension restarted to finish the helper's setup: the form shows
    // again what it showed before, and the choice is saved once it can be.
    const resume = await takeResume();
    if (resume && resume.provider && catalog[resume.provider]) {
      selected = resume.provider;
      if (resume.runtime && runtimesOf(selected).includes(resume.runtime)) runtimeChoice[selected] = resume.runtime;
      if (resume.model) formModel[selected] = resume.model;
      render();
      render();
      const res2 = await helperFirst;
      if (res2.ok) {
        helper = res2.result;
        helperOffline = null;
      } else {
        helperOffline = res2.error.offline || "relay-down";
      }
      render();
      // The choice made before the restart is saved now.
      saveSoon(0);
      return;
    }
    if (!selected) {
      // Nothing chosen yet: show what the helper runs, if one is running;
      // otherwise a local model, which needs nothing installed.
      const res2 = await helperFirst;
      if (res2.ok) {
        // An existing helper setup, from before the extension could run the
        // tutor itself (or a tutor started from a terminal): start from
        // exactly what it runs.
        helper = res2.result;
        selected = helper.settings.provider;
        if (runtimesOf(selected).includes("helper")) runtimeChoice[selected] = "helper";
        // Its saved models too, for the extension to keep from the next save.
        if (!draftProfiles.length) loadDraft(helper.settings);
      } else {
        helperOffline = res2.error.offline || "relay-down";
        selected = "local";
      }
      render();
      return;
    }
    render();
    const res2 = await helperFirst;
    if (res2.ok) {
      helper = res2.result;
      helperOffline = null;
    } else {
      helperOffline = res2.error.offline || "relay-down";
    }
    render();
  }

  // On a first run, the add form is where the model is chosen, and a key typed in the card below saves it as the
  // first model with that choice.
  for (const type of ["change", "input"]) {
    $("add-profile").addEventListener(type, (e) => {
      if (e.target.id !== "add-model" || draftProfiles.length !== 0) return;
      if (type === "change" && e.target.value === OTHER) return;
      const eff = addEffective();
      if (eff && eff !== NO_PROVIDER) formModel[eff] = e.target.value.trim() || null;
    });
  }
  // With no Refresh button, a changed server address or key reads the server's models again.
  $("local-server").addEventListener("change", (e) => {
    if (e.target && (e.target.id === "local-baseUrl" || e.target.id === "local-apiKey")) findModels("local");
  });
  // What the default model's card shows is what Save makes the default.
  $("providers").addEventListener("change", (e) => {
    const m = /^([a-z]+)-model$/.exec(e.target.id || "");
    if (m && e.target.value !== OTHER) formModel[m[1]] = e.target.value.trim() || null;
  });
  $("providers").addEventListener("input", (e) => {
    const m = /^([a-z]+)-model$/.exec(e.target.id || "");
    if (m && e.target.tagName === "INPUT") formModel[m[1]] = e.target.value.trim() || null;
  });
  // Coming back to this page (after signing in in a terminal, say): the
  // header asks the helper again rather than showing a stale state.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && catalog && selected && runtimeOf(selected) === "helper") refreshAttention();
    if (document.visibilityState === "visible") refreshPromptTags();
    // Back from signing in in a terminal: ask again at once.
    if (document.visibilityState === "visible") {
      for (const id of Object.keys(signInAskedAt)) signInAskedAt[id] = 0;
      renderSignInLight();
    }
  });
  // A field of the selected model's provider or an Advanced option saves when
  // it is left or chosen. (The add row, the Helper card and the prompts are
  // not saved this way.) The saved note goes as soon as something changes.
  $("form").addEventListener("change", (e) => {
    if (!(e.target instanceof Element) || !e.target.closest("#providers, #behavior, #local-server")) return;
    if ($("save-result").dataset.saved === "yes") showResult("save-result", "", "");
    saveSoon();
  });
  $("form").addEventListener("submit", (e) => e.preventDefault());
  // Leaving with a change waiting for its save: save it now.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushSave();
  });
  window.addEventListener("pagehide", flushSave);
  $("test").addEventListener("click", runTest);
  load();
})();
