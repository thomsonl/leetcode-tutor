// MyLeet - the Settings tab's GitHub card (a classic script, like settings.js).
//
// Connect signs in with GitHub's device flow: the worker asks GitHub for a
// short code, this card shows it, the student enters it on github.com, and
// the card asks the worker every few seconds whether it went through. The
// token stays in the worker (shared/github-sync.js); this page only ever
// hears whether one exists and whose account it is.
//
// GitHub access (github.com and api.github.com) is an optional host
// permission, asked for on the Connect click itself while it still counts as
// the student's own action.
//
// All text is inserted with textContent / createElement, never innerHTML.

(() => {
  const api = typeof browser !== "undefined" ? browser : chrome;
  const $ = (id) => document.getElementById(id);
  const body = $("github-body");
  if (!body) return;

  let state = null; // the worker's lc-tutor:github-state answer
  let repos = null; // [{ name, private, defaultBranch }] once listed, or null
  let reposError = "";
  let connectError = "";
  let pollTimer = null;
  let pollRun = 0;
  let busy = false;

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

  function button(label, { primary = false, link = false, onClick } = {}) {
    const b = el("button", link ? "linkbtn" : primary ? "btn primary" : "btn", label);
    b.type = "button";
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }

  function outLink(label, href) {
    const a = el("a", "", label);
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

  function setLight(kind, label) {
    const light = $("github-state");
    if (kind === "ok") light.setAttribute("data-ok", "");
    else light.removeAttribute("data-ok");
    if (kind === "warn" || kind === "bad") light.setAttribute("data-state", kind);
    else light.removeAttribute("data-state");
    $("github-state-text").textContent = label;
  }

  function ago(iso) {
    const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    if (seconds < 60) return "just now";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
    const days = Math.round(hours / 24);
    return `${days} day${days === 1 ? "" : "s"} ago`;
  }

  const accessUrl = () => `https://github.com/apps/${encodeURIComponent(state.appSlug)}/installations/select_target`;

  // ---- drawing -----------------------------------------------------------

  function draw() {
    body.textContent = "";
    if (!state || state.ok !== true) {
      setLight("bad", "Unavailable");
      body.appendChild(el("p", "hint", "MyLeet could not read its GitHub settings. Reload this page to try again."));
      return;
    }
    if (state.pending) return drawCode();
    if (state.connected) return drawConnected();
    drawDisconnected();
  }

  function drawDisconnected() {
    setLight(state.expired ? "bad" : "", state.expired ? "Sign-in expired" : "Not connected");
    body.appendChild(el("p", "hint", "Save every accepted solution to your own GitHub repo: one folder per problem with your code and a short README."));
    const row = el("div", "gh-row");
    const connect = button("Connect GitHub", { onClick: startConnect });
    connect.classList.add("gh-connect");
    connect.prepend(gitHubMark());
    connect.disabled = busy || !state.configured;
    row.appendChild(connect);
    body.appendChild(row);
    if (!state.configured) body.appendChild(el("p", "hint", "GitHub sync is not available in this build yet."));
    if (connectError) body.appendChild(el("p", "hint gh-error", connectError));
  }

  function drawCode() {
    setLight("warn", "Waiting for GitHub");
    body.appendChild(el("p", "hint", "Enter this code on GitHub to connect MyLeet."));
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
    const open = button(`Open ${state.pending.verificationUri.replace(/^https:\/\//, "")}`, {
      primary: true,
      onClick: () => window.open(state.pending.verificationUri, "_blank", "noopener"),
    });
    openRow.appendChild(open);
    openRow.appendChild(button("Cancel", { link: true, onClick: cancelConnect }));
    body.appendChild(openRow);
    const wait = el("p", "hint");
    wait.appendChild(el("span", "gh-spin"));
    const left = el("span");
    wait.appendChild(left);
    body.appendChild(wait);
    const tick = () => {
      const ms = Date.parse(state.pending.expiresAt) - Date.now();
      const m = Math.max(0, Math.floor(ms / 60000));
      const s = Math.max(0, Math.floor((ms % 60000) / 1000));
      left.textContent = `Waiting for you to approve. The code expires in ${m}:${String(s).padStart(2, "0")}.`;
    };
    tick();
    const clock = setInterval(() => (left.isConnected ? tick() : clearInterval(clock)), 1000);
    if (connectError) body.appendChild(el("p", "hint gh-error", connectError));
  }

  function drawConnected() {
    const last = state.lastUpload;
    if (last && !last.ok && state.enabled) setLight("bad", "Upload failed");
    else setLight("ok", "Connected");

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
    account.appendChild(button("Disconnect", { onClick: disconnect }));
    body.appendChild(account);

    // Repo and branch
    const where = el("div", "gh-where");
    const repoField = el("div", "field");
    const repoLabel = el("label", "", "Repository");
    repoLabel.htmlFor = "github-repo";
    const select = el("select");
    select.id = "github-repo";
    const names = new Set((repos || []).map((r) => r.name));
    if (state.repo) names.add(state.repo);
    if (!state.repo) {
      const none = el("option", "", repos ? (repos.length ? "Choose a repo" : "No repos yet") : "Loading repos");
      none.value = "";
      select.appendChild(none);
    }
    for (const name of [...names]) {
      const option = el("option", "", name);
      option.value = name;
      select.appendChild(option);
    }
    select.value = state.repo || "";
    select.addEventListener("change", () => save({ repo: select.value, enabled: select.value ? state.enabled || !state.repo : false }));
    repoField.append(repoLabel, select);
    const branchField = el("div", "field");
    const branchLabel = el("label", "", "Branch ");
    branchLabel.appendChild(el("span", "opt", "(optional)"));
    branchLabel.htmlFor = "github-branch";
    const branch = el("input");
    branch.type = "text";
    branch.id = "github-branch";
    branch.spellcheck = false;
    branch.autocomplete = "off";
    const chosen = (repos || []).find((r) => r.name === state.repo);
    branch.placeholder = chosen ? chosen.defaultBranch : "main";
    branch.value = state.branch;
    branch.addEventListener("change", () => save({ branch: branch.value.trim() }));
    // The card sits inside the model form: Enter saves the branch instead of submitting it.
    branch.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        branch.blur();
      }
    });
    branchField.append(branchLabel, branch);
    where.append(repoField, branchField);
    body.appendChild(where);

    const help = el("p", "hint");
    help.append(
      reposError ? el("span", "gh-error", `${reposError} `) : "",
      "Repo not listed? ",
      outLink("Give MyLeet access on GitHub", accessUrl()),
      " or ",
      outLink("create a new repo", "https://github.com/new?name=leetcode&description=My%20LeetCode%20solutions"),
      ", then ",
    );
    help.appendChild(button("refresh the list", { link: true, onClick: () => loadRepos(true) }));
    help.append(".");
    body.appendChild(help);

    // Automatic uploads
    const toggle = el("div", "toggle");
    const box = el("input");
    box.type = "checkbox";
    box.id = "github-enabled";
    box.checked = state.enabled;
    box.disabled = !state.repo;
    box.addEventListener("change", () => save({ enabled: box.checked }));
    const label = el("label", "", "Upload accepted solutions automatically");
    label.htmlFor = "github-enabled";
    toggle.append(box, label, el("p", "hint", state.repo ? "Your code, runtime and memory. Tutor chats are never uploaded." : "Choose a repo first."));
    body.appendChild(toggle);

    // Last upload
    if (last) {
      const row = el("div", "gh-last");
      const words = el("span");
      if (last.ok) {
        words.append(last.unchanged ? "Already up to date: " : "Last upload: ", el("b", "", last.title), `, ${ago(last.at)}`);
        row.appendChild(words);
        if (last.url) row.appendChild(outLink("View commit", last.url));
      } else {
        row.dataset.kind = "error";
        words.append("Could not save ", el("b", "", last.title), `: ${last.error || "GitHub did not accept it."}`);
        row.appendChild(words);
        if (/cannot see|access/i.test(last.error)) row.appendChild(outLink("Give access", accessUrl()));
      }
      body.appendChild(row);
    }
  }

  // ---- actions -----------------------------------------------------------

  async function refresh() {
    state = await ask({ type: "lc-tutor:github-state" });
    draw();
    if (state && state.pending) schedulePoll(5);
    if (state && state.connected && !repos) loadRepos(false);
  }

  async function loadRepos(force) {
    if (force) repos = null;
    reposError = "";
    const answer = await ask({ type: "lc-tutor:github-repos" });
    if (answer && answer.ok) repos = answer.repos;
    else {
      repos = [];
      reposError = (answer && answer.error) || "Could not list your repos.";
    }
    draw();
  }

  async function save(change) {
    const answer = await ask({ type: "lc-tutor:github-set", ...change });
    if (!answer || !answer.ok) reposError = (answer && answer.error) || "Could not save.";
    await refresh();
  }

  function startConnect() {
    connectError = "";
    busy = true;
    draw();
    // Asked first, while the click still counts as the student's own action.
    const asked = api.permissions.request({ origins: state.origins });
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
    refresh();
  }

  // An upload finishing while the page is open updates the last-upload line.
  if (api.storage && api.storage.onChanged) {
    api.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && (changes.githubSync || changes.githubAuth) && !busy) refresh();
    });
  }

  refresh();
})();
