// MyLeet - the Settings tab's GitHub card (a module, loaded after settings.js).
//
// Connect signs in with GitHub's device flow: the worker asks GitHub for a
// short code, this card shows it, the student enters it on github.com, and
// the card asks the worker every few seconds whether it went through. The
// token stays in the worker (shared/github-sync.js); this page only ever
// hears whether one exists and whose account it is.
//
// Connected with a repo chosen means every judged submission the student
// chose (Accepted or All) is committed; Disconnect is the off switch. The
// card's corner says what happened last ("Last committed: Two Sum",
// "Commit failed") and, under it, how many solved problems are not on GitHub
// yet, or a Sync all run's progress.
//
// GitHub access (github.com and api.github.com) is an optional host
// permission, asked for on the Connect click itself while it still counts as
// the student's own action.
//
// All text is inserted with textContent / createElement, never innerHTML.

import { KEY_DATA_COLLECTION, usesDataConsent } from "./shared/extension-settings.js";

function startGitHubCard() {
  const api = typeof browser !== "undefined" ? browser : chrome;
  const $ = (id) => document.getElementById(id);
  const body = $("github-body");
  const card = $("github-card");
  if (!body || !card) return;

  let state = null; // the worker's lc-tutor:github-state answer
  let repos = null; // [{ name, ok, private }] once listed, or null
  let connectError = "";
  let note = null; // { text, kind } a short message in the corner, until the next draw that clears it
  let pollTimer = null;
  let pollRun = 0;
  let busy = false;
  let combo = null; // { value, creating, choice, error } kept across redraws while the card stays connected
  let confirmPublic = false; // the "make it public?" question is showing

  const ask = async (message) => {
    try {
      return await api.runtime.sendMessage(message);
    } catch {
      return null;
    }
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label, { primary = false, danger = false, onClick } = {}) {
    const b = el("button", danger ? "btn danger" : primary ? "btn primary" : "btn", label);
    b.type = "button";
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }

  function outLink(label, href, className = "") {
    const a = el("a", className, label);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  }

  function gitHubMark() {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    for (const [k, v] of [["width", "16"], ["height", "16"], ["viewBox", "0 0 16 16"], ["fill", "currentColor"], ["aria-hidden", "true"]]) svg.setAttribute(k, v);
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z");
    svg.appendChild(path);
    return svg;
  }

  // The corner: a first line (plain text, coloured by kind) and a smaller
  // second line. `tall` keeps room for both so the card never changes size
  // between Connected, Syncing and Commit failed.
  function setCorner({ kind = "", line = "", link = null, sub = null, tall = false } = {}) {
    const status = $("github-state");
    const first = $("github-state-text");
    const second = $("github-state-sub");
    status.dataset.kind = kind;
    card.classList.toggle("gh-tall", tall);
    first.textContent = line;
    if (link) {
      first.append(" ");
      first.appendChild(outLink(link.text, link.href, "gh-corner-link"));
    }
    second.textContent = "";
    if (sub) second.append(...sub);
  }

  function segmented(label, tip, options, chosen, onPick) {
    const group = el("div", "prompt-tabs gh-seg");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", label);
    group.dataset.tip = tip;
    group.style.setProperty("--i", String(Math.max(0, options.findIndex(([value]) => value === chosen))));
    group.appendChild(el("span", "prompt-thumb"));
    for (const [value, text] of options) {
      const b = el("button", "prompt-tab", text);
      b.type = "button";
      b.setAttribute("aria-pressed", String(value === chosen));
      b.addEventListener("click", () => {
        if (b.getAttribute("aria-pressed") === "true") return;
        group.style.setProperty("--i", String(options.findIndex(([v]) => v === value)));
        for (const other of group.querySelectorAll(".prompt-tab")) other.setAttribute("aria-pressed", String(other === b));
        onPick(value);
      });
      group.appendChild(b);
    }
    return group;
  }

  // ---- drawing -----------------------------------------------------------

  function draw() {
    body.textContent = "";
    if (!state || state.ok !== true) {
      setCorner({ kind: "bad", line: "Unavailable" });
      body.appendChild(el("p", "hint", "MyLeet could not read its GitHub settings. Reload this page to try again."));
      return;
    }
    if (state.pending) return drawCode();
    if (state.connected) return drawConnected();
    combo = null;
    drawDisconnected();
  }

  function drawDisconnected() {
    setCorner(state.expired ? { kind: "bad", line: "Sign-in expired" } : {});
    body.appendChild(el("p", "hint", "Connect your GitHub account to auto-commit LeetCode submissions."));
    const connect = button("Connect GitHub", { onClick: startConnect });
    connect.classList.add("gh-connect");
    connect.prepend(gitHubMark());
    connect.disabled = busy || !state.configured;
    const row = el("div", "gh-row");
    row.appendChild(connect);
    body.appendChild(row);
    if (!state.configured) body.appendChild(el("p", "hint", "GitHub sync is not available in this build yet."));
    if (connectError) body.appendChild(el("p", "hint gh-error", connectError));
  }

  function drawCode() {
    setCorner({});
    body.appendChild(el("p", "hint gh-code-hint", "Enter this code on GitHub to connect:"));
    const codeRow = el("div", "gh-row");
    codeRow.appendChild(el("span", "gh-code", state.pending.userCode));
    const copy = button("Copy", {
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(state.pending.userCode);
          copy.textContent = "Copied";
        } catch {
          copy.textContent = "Select and copy it";
        }
      },
    });
    codeRow.appendChild(copy);
    body.appendChild(codeRow);
    const openRow = el("div", "gh-row");
    openRow.appendChild(button("Open GitHub", { primary: true, onClick: () => window.open(state.pending.verificationUri, "_blank", "noopener") }));
    openRow.appendChild(button("Cancel", { onClick: cancelConnect }));
    body.appendChild(openRow);
    const left = el("p", "hint gh-expires");
    body.appendChild(left);
    // Ticks on the whole second of the time left, so every second shows
    // once (a plain one-second interval drifts and skips or repeats one).
    const expires = Date.parse(state.pending.expiresAt);
    const tick = () => {
      if (!left.isConnected) return;
      const ms = Math.max(0, expires - Date.now());
      const whole = Math.ceil(ms / 1000);
      left.textContent = `The code expires in ${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}.`;
      if (ms > 0) setTimeout(tick, (ms % 1000) + 20);
    };
    tick();
    if (connectError) body.appendChild(el("p", "hint gh-error", connectError));
  }

  function drawCorner() {
    if (!state.repo) {
      // A note (a refused Create, say) still shows under the first line.
      const sub = note ? [el("span", note.kind === "bad" ? "gh-error" : "", note.text)] : null;
      if (state.want) setCorner({ kind: "warn", line: "Waiting for access", sub, tall: Boolean(sub) });
      else setCorner({ kind: "ok", line: "Connected", sub, tall: Boolean(sub) });
      return;
    }
    const last = state.lastCommit;
    const head = state.failed && !state.bulk
      ? { kind: "bad", line: "Commit failed" }
      : last
        ? { kind: "ok", line: "Last committed:", link: last.url ? { text: last.title.replace(/^\d+\.\s*/, ""), href: last.url } : null }
        : { kind: "ok", line: "Connected" };
    if (head.line === "Last committed:" && !head.link) head.line = `Last committed: ${last.title.replace(/^\d+\.\s*/, "")}`;
    let sub = null;
    if (state.bulk) {
      const bar = el("span", "gh-mini-bar");
      const fill = el("span");
      fill.style.width = `${state.bulk.total ? Math.round((state.bulk.done / state.bulk.total) * 100) : 0}%`;
      bar.appendChild(fill);
      sub = [bar, `Committing ${Math.min(state.bulk.done + 1, state.bulk.total)} of ${state.bulk.total}`];
    } else if (note) {
      const words = el("span", note.kind === "bad" ? "gh-error" : "", note.text);
      sub = [words];
    } else if (state.failed) {
      sub = [failureLine(state.failed)];
    } else if (state.unsynced > 0) {
      sub = [`${state.unsynced} unsynced`];
    }
    setCorner({ ...head, sub, tall: true });
  }

  // Why the last commit failed and when it is tried again, in one line
  // ("GitHub: Service Unavailable. Retrying at 7:05 PM.").
  function failureLine(failed) {
    const why = (failed.error || "").replace(/\.$/, "");
    const at = Date.parse(failed.retryAt || "");
    let when = "Retrying soon";
    if (Number.isFinite(at)) {
      when = at - Date.now() < 60_000 ? "Retrying in a minute" : `Retrying at ${new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    }
    const line = el("span", "gh-error", why ? `${why}. ${when}.` : `${when}.`);
    line.title = line.textContent;
    return line;
  }

  function drawConnected() {
    drawCorner();

    // Account
    const account = el("div", "gh-between");
    const who = el("div", "gh-account");
    if (state.avatarUrl) {
      const img = el("img", "gh-avatar");
      img.src = state.avatarUrl;
      img.alt = "";
      img.width = 28;
      img.height = 28;
      who.appendChild(img);
    } else who.appendChild(el("span", "gh-avatar"));
    const text = el("div", "gh-account-text");
    text.appendChild(el("span", "gh-login", state.login || "GitHub account"));
    if (state.login) text.appendChild(outLink(`github.com/${state.login}`, `https://github.com/${encodeURIComponent(state.login)}`));
    who.appendChild(text);
    account.appendChild(who);
    account.appendChild(button("Disconnect", { danger: true, onClick: disconnect }));
    body.appendChild(account);

    body.appendChild(repoPicker());

    if (!state.repo) return;
    const controls = el("div", "gh-controls");
    controls.appendChild(
      segmented("Repo visibility", "Make the repo private or public", [[true, "Private"], [false, "Public"]], state.private !== false, (isPrivate) => {
        if (isPrivate) {
          confirmPublic = false;
          act({ type: "lc-tutor:github-visibility", private: true }, "Could not change the repo's visibility.");
          return;
        }
        // Public shows every solution to anyone: asked once more, inline.
        confirmPublic = true;
        draw();
      })
    );
    controls.appendChild(
      segmented("What to commit", "Auto-commit only accepted submissions or all submissions", [["accepted", "Accepted"], ["all", "All"]], state.mode, (mode) =>
        act({ type: "lc-tutor:github-mode", mode }, "Could not save.")
      )
    );
    const sync = state.bulk
      ? button("Stop", { onClick: () => act({ type: "lc-tutor:github-sync-stop" }) })
      : button("Sync all now", { primary: true, onClick: syncAll });
    sync.classList.add("gh-sync");
    if (!state.bulk) sync.disabled = busy || !state.unsynced;
    controls.appendChild(sync);
    body.appendChild(controls);
    if (confirmPublic && state.private !== false) body.appendChild(publicQuestion());
  }

  // Making the repo public, asked once more before GitHub is told.
  function publicQuestion() {
    const box = el("div", "gh-confirm");
    box.setAttribute("role", "alertdialog");
    box.setAttribute("aria-label", "Make the repo public?");
    box.appendChild(el("p", "hint", `Anyone will be able to see ${state.repo} and every solution in it.`));
    const row = el("div", "gh-row");
    const yes = button("Make public", { danger: true, onClick: () => {
      confirmPublic = false;
      act({ type: "lc-tutor:github-visibility", private: false }, "Could not change the repo's visibility.");
    } });
    const no = button("Keep private", { onClick: () => {
      confirmPublic = false;
      draw();
    } });
    row.append(yes, no);
    box.appendChild(row);
    queueMicrotask(() => no.focus());
    return box;
  }

  // One field for every choice: the list's first option creates a new repo
  // (the field then holds its name), the rest are the student's repos. The
  // button next to it confirms: Use (an existing repo; one MyLeet cannot
  // reach yet opens GitHub to grant access) or Create.
  function repoPicker() {
    if (!combo) combo = { value: "", creating: false, choice: null, error: "" };
    // Nothing being picked: the field shows the repo in use (its current name after a rename).
    if (!combo.creating && !combo.choice) combo.value = state.repo || state.want || "";
    const field = el("div", "field");
    const label = el("label", "", "Repository");
    label.htmlFor = "github-repo";
    const row = el("div", "gh-combo-row");
    const box = el("div", "gh-combo");
    const input = el("input");
    input.id = "github-repo";
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = "Pick a repo or create a new one";
    input.value = combo.value;
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-controls", "github-repo-list");
    input.setAttribute("aria-autocomplete", "list");
    const caret = el("span", "gh-combo-caret", "▾");
    caret.setAttribute("aria-hidden", "true");
    const list = el("ul", "gh-combo-list");
    list.id = "github-repo-list";
    list.setAttribute("role", "listbox");
    list.hidden = true;
    box.append(input, caret, list);
    const go = button("Use", { primary: true, onClick: confirm });
    go.classList.add("gh-go");
    row.append(box, go);
    field.append(label, row);
    const fieldError = el("p", "hint gh-error gh-field-error", combo.error || "");
    fieldError.setAttribute("role", "alert");
    if (combo.error) field.appendChild(fieldError);

    let items = [];
    let active = 0;
    let filter = "";

    function setButton() {
      if (combo.creating) {
        go.textContent = "Create";
        go.disabled = busy || !/^[A-Za-z0-9._-]{1,100}$/.test(input.value.trim()) || input.value.trim().startsWith(".");
      } else {
        go.textContent = "Use";
        go.disabled = busy || !combo.choice || combo.choice.name === state.repo;
      }
    }
    function mark() {
      items.forEach((item, n) => item.li.setAttribute("aria-selected", String(n === active)));
      if (items[active]) input.setAttribute("aria-activedescendant", items[active].li.id);
    }
    function render() {
      list.textContent = "";
      items = [];
      const add = (node, act, className = "") => {
        const li = el("li", className);
        li.id = `github-repo-option-${items.length}`;
        li.setAttribute("role", "option");
        li.append(node);
        li.addEventListener("mousedown", (event) => {
          event.preventDefault();
          act();
        });
        items.push({ li, act });
        list.appendChild(li);
      };
      const typed = input.value.trim();
      add(combo.creating && typed ? `+ Create “${typed}”` : "+ Create a new repo", startCreate, "gh-new");
      const q = combo.creating ? "" : filter.toLowerCase();
      if (repos === null) {
        const li = el("li", "gh-combo-empty", "Loading your repos");
        list.appendChild(li);
      } else {
        for (const repo of repos.filter((r) => !q || r.name.toLowerCase().includes(q))) add(repo.name, () => pick(repo));
      }
      active = !combo.creating && q && items.length > 1 ? 1 : 0;
      mark();
    }
    function open() {
      if (list.hidden) filter = "";
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
      if (repos === null) loadRepos();
      render();
    }
    function close() {
      list.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }
    function pick(repo) {
      combo.creating = false;
      combo.choice = repo;
      combo.value = repo.name;
      input.value = repo.name;
      close();
      setButton();
    }
    function startCreate() {
      if (!combo.creating) {
        combo.creating = true;
        input.value = state.defaultRepoName || "myleet-submissions";
        combo.value = input.value;
      }
      combo.choice = null;
      close();
      setButton();
      input.focus();
      input.select();
    }
    async function confirm() {
      if (go.disabled) return;
      close();
      combo.error = "";
      busy = true;
      setButton();
      if (combo.creating) {
        const answer = await ask({ type: "lc-tutor:github-create", name: input.value.trim() });
        busy = false;
        if (answer && answer.ok) {
          combo = null;
          note = null;
        } else if (answer && answer.needsAccess) {
          window.open(answer.installUrl, "_blank", "noopener");
          note = { text: "Install the app, then press Create again", kind: "" };
        } else {
          // Shown under the field it is about; Create stays ready for another name.
          combo.error = (answer && answer.error) || "Could not create the repo.";
        }
      } else {
        const answer = await ask({ type: "lc-tutor:github-use", repo: combo.choice.name });
        busy = false;
        if (answer && answer.ok) {
          combo = null;
          note = null;
        } else if (answer && answer.needsAccess) {
          window.open(answer.installUrl, "_blank", "noopener");
          note = { text: "Give MyLeet access to this repo on GitHub", kind: "" };
        } else {
          note = { text: (answer && answer.error) || "Could not use that repo.", kind: "bad" };
        }
      }
      refresh();
    }

    input.addEventListener("click", () => {
      if (list.hidden) {
        open();
        input.select();
      }
    });
    input.addEventListener("focus", () => {
      open();
      input.select();
    });
    input.addEventListener("input", () => {
      combo.value = input.value;
      if (combo.error) {
        combo.error = "";
        fieldError.remove();
      }
      if (!combo.creating) {
        filter = input.value.trim();
        combo.choice = null;
      }
      setButton();
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
      render();
    });
    input.addEventListener("blur", () => setTimeout(close, 100));
    input.addEventListener("keydown", (event) => {
      if (list.hidden) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          open();
        } else if (event.key === "Enter") {
          event.preventDefault();
          confirm();
        }
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        active = Math.min(items.length - 1, active + 1);
        mark();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        active = Math.max(0, active - 1);
        mark();
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (items[active]) items[active].act();
      } else if (event.key === "Escape") {
        close();
      }
    });
    setButton();
    field.refreshList = () => {
      if (!list.hidden) render();
    };
    return field;
  }

  // ---- actions -----------------------------------------------------------

  async function refresh({ settle = false } = {}) {
    state = await ask({ type: "lc-tutor:github-state", refresh: settle });
    const list = body.querySelector(".gh-combo-list");
    const listOpen = Boolean(list && !list.hidden);
    // Redrawing under an open list would close it; the corner still updates.
    if (listOpen && state && state.connected && !state.pending) drawCorner();
    else draw();
    if (state && state.pending) schedulePoll(5);
  }

  async function loadRepos() {
    const answer = await ask({ type: "lc-tutor:github-repos" });
    repos = answer && answer.ok ? answer.repos : [];
    const field = body.querySelector(".field");
    if (field && field.refreshList) field.refreshList();
  }

  async function act(message, failure = "Could not reach GitHub.") {
    const answer = await ask(message);
    note = answer && answer.ok ? null : { text: (answer && answer.error) || failure, kind: "bad" };
    refresh();
  }

  async function syncAll() {
    busy = true;
    const answer = await ask({ type: "lc-tutor:github-sync-all" });
    busy = false;
    if (answer && answer.ok) note = null;
    else {
      const reason = answer && answer.reason;
      note = {
        kind: "bad",
        text:
          reason === "no-tab"
            ? "Open a LeetCode problem first"
            : reason === "signed-out"
              ? "Sign in to LeetCode first"
              : reason === "not-connected"
                ? "Connect GitHub and pick a repo first"
                : reason === "failed"
                  ? "LeetCode did not answer. Reload its tab"
                  : "Could not start. Reload this page",
      };
      setTimeout(() => {
        note = null;
        refresh();
      }, 6000);
    }
    refresh();
  }

  function startConnect() {
    connectError = "";
    busy = true;
    draw();
    // Asked first, while the click still counts as the student's own action.
    // On Firefox, consent to send the GitHub sign-in to GitHub
    // ("authenticationInfo", optional in the manifest) is asked in the same prompt.
    const consent = usesDataConsent(api.runtime) ? { data_collection: KEY_DATA_COLLECTION } : {};
    const asked = api.permissions.request({ origins: state.origins, ...consent });
    Promise.resolve(asked)
      .then(async (granted) => {
        if (!granted) {
          connectError = "MyLeet needs permission to reach GitHub to connect.";
          return;
        }
        const answer = await ask({ type: "lc-tutor:github-connect" });
        if (!answer || !answer.ok) connectError = (answer && answer.error) || "Could not reach GitHub.";
        else window.open(answer.verificationUri, "_blank", "noopener");
      })
      .catch(() => {
        connectError = "MyLeet needs permission to reach GitHub to connect.";
      })
      .finally(() => {
        busy = false;
        refresh();
      });
  }

  function schedulePoll(seconds) {
    clearTimeout(pollTimer);
    const run = ++pollRun;
    pollTimer = setTimeout(async () => {
      if (run !== pollRun) return;
      const answer = await ask({ type: "lc-tutor:github-poll" });
      if (run !== pollRun) return;
      if (answer && answer.ok && !answer.done) return schedulePoll(answer.interval || seconds);
      if (answer && !answer.ok) connectError = answer.error || "GitHub sign-in failed.";
      if (answer && answer.ok && answer.needsInstall) {
        // Not a click any more, so a tab rather than window.open (no popup blocker).
        if (api.tabs && api.tabs.create) api.tabs.create({ url: answer.installUrl });
        else window.open(answer.installUrl, "_blank", "noopener");
        note = { text: "Install the app on GitHub (All repositories)", kind: "" };
      }
      repos = null;
      refresh();
    }, seconds * 1000);
  }

  async function cancelConnect() {
    pollRun += 1;
    clearTimeout(pollTimer);
    await ask({ type: "lc-tutor:github-cancel" });
    refresh();
  }

  async function disconnect() {
    await ask({ type: "lc-tutor:github-disconnect" });
    repos = null;
    combo = null;
    note = null;
    confirmPublic = false;
    refresh();
  }

  // A commit, a Sync all step or a sign-in finishing elsewhere updates the card.
  if (api.storage && api.storage.onChanged) {
    const keys = ["githubSync", "githubAuth", "githubSynced", "githubQueue", "githubBulk", "solvedProblems"];
    api.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && keys.some((k) => changes[k]) && !busy) refresh();
    });
  }
  // Coming back from GitHub (access granted, repo renamed or made public):
  // the worker checks again.
  window.addEventListener("focus", () => {
    // Back from GitHub: an install hint has done its job.
    if (note && note.kind === "") note = null;
    refresh({ settle: true });
  });

  refresh({ settle: true });
}

startGitHubCard();
