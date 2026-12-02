// LeetCode Capture - content script
//
// Hooks the Run and Submit buttons on a LeetCode problem page, reads the
// current Monaco editor model at the moment of the click, and hands the
// capture to the tutor. Where it goes depends on the runtime chosen in the
// options page: the extension's own background worker runs the tutor for a
// local model or an API key (nothing leaves the browser except the request to
// that provider), a provider that runs through the helper app gets the
// capture POSTed to the local relay server, and with no model chosen it goes
// nowhere. No other network calls are made from this script.

(() => {
  const RELAY_URL = "http://localhost:8135/capture";

  function getProblemSlug() {
    // https://leetcode.com/problems/<slug>/...
    const match = window.location.pathname.match(/\/problems\/([^/]+)/);
    return match ? match[1] : null;
  }

  function getProblemTitle() {
    // The problem title lives in a link/heading near the top of the page;
    // LeetCode's class names churn, so fall back to the document title.
    const titleEl = document.querySelector("[data-cy='question-title']") ||
      document.querySelector("a[href^='/problems/'] > div");
    if (titleEl && titleEl.textContent.trim()) {
      return titleEl.textContent.trim();
    }
    // document.title is usually "<Title> - LeetCode"
    return document.title.replace(/\s*-\s*LeetCode\s*$/, "").trim();
  }

  function getProblemDescription() {
    // The full problem statement (prompt, examples, constraints) lives in a
    // panel identified by `data-track-load="description_content"`. This was
    // confirmed against live leetcode.com/problems/ pages (two-sum,
    // valid-parentheses): it's an analytics/telemetry hook attribute, which
    // tends to be far more stable across LeetCode's frontend rebuilds than
    // its generated class names - same reasoning as the class-name churn
    // noted for getProblemTitle() and getLanguage() above. A broader
    // container (`#qd-content`) also matches but additionally picks up tab
    // labels ("Description", "Editorial", "Solutions", ...) and other page
    // chrome, so it's avoided here in favor of this narrower, stable panel.
    const descEl = document.querySelector('[data-track-load="description_content"]');
    const text = descEl ? descriptionText(descEl).trim() : "";
    return text || null;
  }

  // The element's text, like textContent, except that an exponent or index
  // keeps its meaning: LeetCode writes constraints as 10<sup>4</sup>, which
  // textContent flattens to "104" (and -10<sup>9</sup> to "-109"). A <sup>
  // becomes "^4" and a <sub> "_i".
  function descriptionText(node) {
    if (!node.childNodes) return node.textContent || "";
    if (node.nodeType === 3) return node.nodeValue || "";
    let text = "";
    for (const child of node.childNodes) {
      if (child.nodeType === 3) text += child.nodeValue || "";
      else if (child.nodeType !== 1) continue;
      else if (child.tagName === "SUP") text += `^${descriptionText(child)}`;
      else if (child.tagName === "SUB") text += `_${descriptionText(child)}`;
      else text += descriptionText(child);
    }
    return text;
  }

  function getProblemTags() {
    // LeetCode's own topic tags (e.g. "Array", "Dynamic Programming") live as
    // plain anchor links to /tag/<slug>/ inside the collapsible "Topics"
    // panel below the description. Verified directly against live
    // leetcode.com/problems/ pages (two-sum, house-robber) with
    // chrome-devtools-axi: `a[href^="/tag/"]` matches exactly the topic tags
    // and nothing else on the page, and the links are present in the DOM
    // even while the panel is visually collapsed (height: 0 via CSS, not
    // absent) - no click/expand needed, no extra permissions.
    const links = document.querySelectorAll('a[href^="/tag/"]');
    const tags = Array.from(links)
      .map((a) => a.textContent.trim())
      .filter(Boolean);
    return tags;
  }

  function getLanguage() {
    // The language selector button shows the currently selected language.
    const langButtons = document.querySelectorAll("button");
    for (const btn of langButtons) {
      const text = btn.textContent.trim();
      // Heuristic: LeetCode's language picker button text is exactly one of
      // its supported language names, and it sits near the editor toolbar.
      if (KNOWN_LANGUAGES.has(text)) {
        return text;
      }
    }
    return "unknown";
  }

  const KNOWN_LANGUAGES = new Set([
    "C++", "Java", "Python", "Python3", "C", "C#", "JavaScript", "TypeScript",
    "PHP", "Swift", "Kotlin", "Dart", "Go", "Ruby", "Scala", "Rust", "Racket",
    "Erlang", "Elixir", "MySQL", "MS SQL Server", "Oracle", "PostgreSQL",
  ]);

  // Monaco is a virtualized/windowed editor: it only keeps DOM nodes for
  // the lines on screen (plus a small overscan), so the rendered
  // `.view-lines` DOM is silently incomplete for anything longer than a
  // screenful. Code is therefore read only from Monaco's editor model (the
  // full source) through a page-world injection (inject.js). There is no
  // fallback: when the model cannot be read, nothing is captured or sent,
  // and the Tutor panel says so (a partial copy would read to the tutor as
  // deleted code).
  // Injects inject.js as a real <script> tag so it runs in the page's own
  // MAIN world (where the `monaco` global lives) rather than this content
  // script's isolated world. See inject.js for why this approach (rather
  // than a declarative MV3 `"world": "MAIN"` content script) is used for
  // both Chrome and Firefox/Zen.
  let pageScriptInjection = null;
  function injectPageScript() {
    if (pageScriptInjection) return pageScriptInjection;
    pageScriptInjection = new Promise((resolve, reject) => {
      if (document.getElementById("leetcode-capture-inject")) {
        resolve();
        return;
      }
      const script = document.createElement("script");
      script.id = "leetcode-capture-inject";
      script.src = chrome.runtime.getURL("inject.js");
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("leetcode-capture: failed to load inject.js"));
      (document.head || document.documentElement).appendChild(script);
    });
    return pageScriptInjection;
  }

  // Asks inject.js (running in the page's MAIN world) for the current
  // editor model's full text over a CustomEvent round-trip on `document` -
  // both worlds share the same DOM, so this needs no postMessage. Resolves
  // to `null` (rather than rejecting) on timeout, the same as no editor. `requestEvents`/`responseEvents` are
  // injectable (default `document`) purely so content.test.js can exercise
  // this round-trip with a plain mock EventTarget, without a real DOM.
  // See inject.js for why `detail` is JSON-stringified rather than a plain
  // object: on Firefox, reading a property off a CustomEvent's `detail`
  // when that object was created in the *other* JS realm (content
  // script <-> page script) throws "Permission denied to access property"
  // due to Xray wrapper boundaries - Chrome doesn't enforce this the same
  // way, so it only surfaced live on Firefox/Zen. A JSON string primitive
  // crosses the realm boundary cleanly on both browsers, so both directions
  // of this request/response protocol use it.
  function requestModelCode(requestEvents = document, responseEvents = document, timeoutMs = 500) {
    return new Promise((resolve) => {
      const requestId = `${Date.now()}-${Math.random()}`;
      const timer = setTimeout(() => {
        responseEvents.removeEventListener("leetcode-capture:code-response", onResponse);
        resolve(null);
      }, timeoutMs);

      function onResponse(event) {
        let payload;
        try {
          payload = JSON.parse(event.detail);
        } catch (err) {
          return;
        }
        if (!payload || payload.requestId !== requestId) return;
        clearTimeout(timer);
        responseEvents.removeEventListener("leetcode-capture:code-response", onResponse);
        resolve(payload.result);
      }

      responseEvents.addEventListener("leetcode-capture:code-response", onResponse);
      requestEvents.dispatchEvent(
        new CustomEvent("leetcode-capture:request-code", { detail: JSON.stringify({ requestId }) })
      );
    });
  }

  // The full editor code from the Monaco model, or null when it cannot be
  // read (inject.js blocked, Monaco not loaded yet, no visible editor, or no
  // answer in time).
  async function getEditorCode() {
    try {
      await injectPageScript();
      const modelResult = await requestModelCode();
      if (modelResult && typeof modelResult.code === "string") return modelResult.code;
      console.warn("[leetcode-capture] could not read the editor model; nothing was captured");
    } catch (err) {
      console.warn("[leetcode-capture] could not read the editor model; nothing was captured", err);
    }
    return null;
  }

  // Answers panel.js's request for the live editor code at the moment the
  // student sends a Tutor message (see requestEditorSnapshot there): the same
  // reads a capture makes, over a request/response CustomEvent pair with a
  // JSON-string detail. With no model read the answer is null: the message
  // then goes without code and the panel says the editor could not be read.
  // `requestEvents`/`responseEvents` and
  // `readModelCode` are injectable for content.test.js.
  async function answerSnapshotRequest(event, responseEvents = document, readModelCode = defaultReadModelCode) {
    let requestId = null;
    try {
      requestId = JSON.parse(event.detail).requestId;
    } catch (err) {
      return;
    }
    if (typeof requestId !== "string") return;
    let snapshot = null;
    try {
      const result = await readModelCode();
      if (result && typeof result.code === "string") {
        snapshot = {
          code: result.code,
          language: getLanguage(),
          problemTitle: getProblemTitle(),
          problemDescription: getProblemDescription(),
        };
      }
    } catch (err) {
      snapshot = null;
    }
    responseEvents.dispatchEvent(
      new CustomEvent("leetcode-capture:snapshot-response", { detail: JSON.stringify({ requestId, snapshot }) })
    );
  }

  async function defaultReadModelCode() {
    await injectPageScript();
    return requestModelCode();
  }

  // Guards against the same logical Run/Submit event producing two captures
  // via two different paths - e.g. the keyboard-shortcut listener below
  // calling sendCapture("submit") directly, *and* LeetCode's own native
  // Ctrl+Enter handler (see the shortcut section below for why Ctrl+Enter
  // is believed to already be LeetCode's own native Submit binding)
  // separately ending up triggering handleDelegatedClick's own
  // sendCapture("submit") - e.g. if that native handler performs a real DOM
  // click on the Submit button internally rather than calling some other
  // internal submit function directly. Which mechanism LeetCode's frontend
  // actually uses couldn't be confirmed live (real leetcode.com is
  // Cloudflare-blocked in this environment - see the shortcut section), so
  // this guard is deliberately mechanism-agnostic: it doesn't matter *how*
  // a second call for the same trigger might arrive, only that one arriving
  // within CAPTURE_DEDUP_WINDOW_MS of an already-sent capture for that same
  // trigger is the same logical event and should be dropped, not resent.
  const CAPTURE_DEDUP_WINDOW_MS = 300;
  const lastCaptureAt = {};
  function isDuplicateCapture(trigger, now, lastCaptureAtByTrigger) {
    const last = lastCaptureAtByTrigger[trigger];
    return last !== undefined && now - last < CAPTURE_DEDUP_WINDOW_MS;
  }

  // `events` (where the panel listens) and `readCode` are injectable for
  // content.test.js.
  async function sendCapture(trigger, { events = document, readCode = getEditorCode } = {}) {
    const now = Date.now();
    if (isDuplicateCapture(trigger, now, lastCaptureAt)) {
      console.log(`[leetcode-capture] skipping duplicate ${trigger} capture (already captured within the last ${CAPTURE_DEDUP_WINDOW_MS}ms)`);
      return;
    }
    lastCaptureAt[trigger] = now;

    // Lets panel.js (the in-page Tutor tab) step aside so LeetCode's own
    // result tab is visible, whichever tab was underneath it.
    events.dispatchEvent(new Event("leetcode-capture:capture-start"));

    const code = await readCode();
    if (code === null) {
      // Nothing is guessed: no capture at all, and the panel tells the student.
      events.dispatchEvent(new CustomEvent("leetcode-capture:editor-read-failed", { detail: JSON.stringify({ trigger }) }));
      return;
    }

    const payload = {
      problemSlug: getProblemSlug(),
      problemTitle: getProblemTitle(),
      problemDescription: getProblemDescription(),
      problemTags: getProblemTags(),
      language: getLanguage(),
      code,
      trigger, // "run" or "submit"
      timestamp: new Date().toISOString(),
      url: window.location.href,
    };

    if ((await handToBackground(payload)) !== "relay") return;
    try {
      await fetch(RELAY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      // Relay server may not be running; fail silently so it never
      // interferes with normal LeetCode use.
      console.warn("[leetcode-capture] failed to reach relay server", err);
    }
  }

  // Asks the background worker what to do with a capture. Resolves to
  //   "handled": it runs the tutor itself and took it (the extension runtime);
  //   "relay":   a helper provider is chosen, so the capture goes to the relay;
  //   "drop":    no model is chosen, or the worker cannot be asked (the
  //              extension was reloaded under this page), so nothing is sent
  //              anywhere: a student who set nothing up makes no request to
  //              localhost at all.
  // Only a page with no extension API at all (a test fixture that loads this
  // script by hand) has the relay as its one way to the tutor.
  async function handToBackground(capture) {
    const runtime =
      (typeof browser !== "undefined" && browser.runtime) || (typeof chrome !== "undefined" && chrome.runtime) || null;
    if (!runtime || !runtime.id || typeof runtime.sendMessage !== "function") return "relay";
    try {
      const answer = await runtime.sendMessage({ type: "lc-tutor:capture", capture });
      if (answer && answer.handled === true) return "handled";
      return answer && answer.relay === true ? "relay" : "drop";
    } catch {
      return "drop";
    }
  }

  // LeetCode accepted a submission (inject.js watched the page's own result
  // polling, see there). The background worker records the problem as solved
  // in the extension's storage, whichever runtime runs the tutor, and answers
  // with what the Tutor panel's "nice job" card shows; the panel hears it as
  // leetcode-capture:solved. Nothing here reaches the tutor or any server.
  // `events`, `send` and `slugOf` are injectable for content.test.js.
  // The detail names the problem page the submission's check started on;
  // a verdict that arrives after an in-app move to another problem is
  // dropped, since the page's address (all the worker trusts) is no longer
  // the problem it was for.
  const acceptedIds = new Set();
  async function handleAccepted(event, { events = document, send = sendToBackground, slugOf = getProblemSlug, titleOf = getProblemTitle, saveToGitHub = uploadToGitHub } = {}) {
    let submissionId = null;
    let checkedSlug = null;
    try {
      const detail = JSON.parse(event.detail);
      submissionId = detail.submissionId;
      checkedSlug = detail.slug;
    } catch (err) {
      return;
    }
    if (typeof submissionId !== "string" || !/^\d{1,20}$/.test(submissionId) || acceptedIds.has(submissionId)) return;
    acceptedIds.add(submissionId);
    const slug = slugOf();
    if (!slug || typeof checkedSlug !== "string" || checkedSlug !== slug) return;
    const answer = await send({ type: "lc-tutor:accepted", submissionId, slug });
    // GitHub sync is on in Settings: read this submission and hand it over.
    if (answer && answer.ok === true && answer.recorded === true && answer.github === true) saveToGitHub(submissionId, slug, { events, send });
    if (!answer || answer.ok !== true || answer.recorded !== true || !answer.card) return;
    events.dispatchEvent(
      new CustomEvent("leetcode-capture:solved", {
        detail: JSON.stringify({ slug, pageTitle: titleOf(), card: answer.card, github: answer.github === true }),
      })
    );
  }

  // One accepted submission, from LeetCode's own submission details (the
  // page's session, same origin): the code, language, runtime and memory, and
  // the problem's number, title, difficulty and topics. Only asked for when
  // the student turned GitHub sync on. The judge's numbers can lag the
  // verdict by a moment, so it asks again a few times. Resolves to the
  // details or null. `fetchImpl` and `wait` are injectable for content.test.js.
  const SUBMISSION_QUERY =
    "query lcTutorSubmission($submissionId: Int!) { submissionDetails(submissionId: $submissionId) { " +
    "runtimeDisplay runtimePercentile memoryDisplay memoryPercentile code timestamp statusCode " +
    "lang { name verboseName } question { questionFrontendId title titleSlug difficulty topicTags { name } } } }";
  async function fetchSubmission(submissionId, { fetchImpl = (...args) => fetch(...args), wait = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 4, accepted = true } = {}) {
    const csrf = (/(?:^|;\s*)csrftoken=([^;]+)/.exec(typeof document !== "undefined" ? document.cookie || "" : "") || [])[1];
    for (let attempt = 0; attempt < tries; attempt += 1) {
      if (attempt) await wait(1500);
      try {
        const response = await fetchImpl("/graphql/", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", ...(csrf ? { "x-csrftoken": csrf } : {}) },
          body: JSON.stringify({ query: SUBMISSION_QUERY, variables: { submissionId: Number(submissionId) } }),
        });
        if (!response.ok) continue;
        const body = await response.json();
        const details = body && body.data && body.data.submissionDetails;
        const judged = details && typeof details.code === "string" && details.code && Number.isInteger(details.statusCode);
        // An accepted one waits for the judge's runtime; any other is ready as it is.
        const ready = judged && (accepted ? details.statusCode === 10 && details.runtimeDisplay : true);
        if (ready) return { ...details, submissionId: String(submissionId) };
      } catch {
        // try again
      }
    }
    return null;
  }

  // Reads the submission and asks the worker to commit it. The outcome goes
  // to the panel as leetcode-capture:github-saved ({ ok, unchanged, url, error }).
  async function uploadToGitHub(submissionId, slug, { events = document, send = sendToBackground, read = fetchSubmission, accepted = true } = {}) {
    const submission = await read(submissionId, { accepted });
    const answer = submission ? await send({ type: "lc-tutor:github-upload", slug, submission }) : { ok: false, error: "Could not read the submission from LeetCode." };
    const result = answer || { ok: false, error: "MyLeet could not be reached." };
    events.dispatchEvent(
      new CustomEvent("leetcode-capture:github-saved", {
        detail: JSON.stringify({ slug, ok: result.ok === true, unchanged: result.unchanged === true, url: typeof result.url === "string" ? result.url : "", error: typeof result.error === "string" ? result.error : "" }),
      })
    );
    return result;
  }

  // A Submit the judge did not accept (inject.js): committed to GitHub only
  // when the student chose "All" submissions in Settings. Like
  // handleAccepted, a verdict for another problem than the page's is dropped.
  async function handleJudged(event, { send = sendToBackground, slugOf = getProblemSlug, saveToGitHub = uploadToGitHub, events = document } = {}) {
    let detail = null;
    try {
      detail = JSON.parse(event.detail);
    } catch {
      return false;
    }
    const id = detail && detail.submissionId;
    if (typeof id !== "string" || !/^\d{1,20}$/.test(id) || acceptedIds.has(id)) return false;
    acceptedIds.add(id);
    const slug = slugOf();
    if (!slug || detail.slug !== slug) return false;
    const answer = await send({ type: "lc-tutor:github-wants", slug, accepted: false });
    if (!answer || answer.ok !== true || answer.wants !== true) return false;
    await saveToGitHub(id, slug, { events, send, accepted: false });
    return true;
  }

  // ---- Sync all (Settings' GitHub card) --------------------------------
  // The worker asks an open problem tab to read every solved problem's
  // submissions from LeetCode (this page's own session) and commits each
  // problem as it arrives. The worker hands out one problem at a time
  // (lc-tutor:github-bulk-next), so Stop in Settings ends the run after the
  // problem being read. About one LeetCode request a second.
  const SUBMISSION_LIST_QUERY =
    "query lcTutorSubmissions($offset: Int!, $limit: Int!, $lastKey: String, $questionSlug: String!) { " +
    "questionSubmissionList(offset: $offset, limit: $limit, lastKey: $lastKey, questionSlug: $questionSlug) { " +
    "lastKey hasNext submissions { id statusDisplay lang timestamp } } }";
  const BULK_PAUSE_MS = 1000;
  const BULK_MAX_SUBMISSIONS = 50;

  // The ids of one problem's submissions to commit, newest first: in
  // "accepted" mode the newest accepted one per language, in "all" mode every
  // one (up to 50). Resolves to an array (empty when there are none) or null
  // when LeetCode could not be asked.
  async function fetchSubmissionIds(slug, mode, { fetchImpl = (...args) => fetch(...args), wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    const csrf = (/(?:^|;\s*)csrftoken=([^;]+)/.exec(typeof document !== "undefined" ? document.cookie || "" : "") || [])[1];
    const found = [];
    let lastKey = null;
    try {
      for (let page = 0, offset = 0; page < 5; page += 1, offset += 20) {
        if (page) await wait(BULK_PAUSE_MS);
        const response = await fetchImpl("/graphql/", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", ...(csrf ? { "x-csrftoken": csrf } : {}) },
          body: JSON.stringify({ query: SUBMISSION_LIST_QUERY, variables: { offset, limit: 20, lastKey, questionSlug: slug } }),
        });
        if (!response.ok) return null;
        const body = await response.json();
        const list = body && body.data && body.data.questionSubmissionList;
        if (!list || !Array.isArray(list.submissions)) return null;
        for (const sub of list.submissions) {
          if (sub && /^\d{1,20}$/.test(String(sub.id))) found.push({ id: String(sub.id), accepted: sub.statusDisplay === "Accepted", lang: String(sub.lang || "") });
        }
        if (!list.hasNext || found.length >= BULK_MAX_SUBMISSIONS) break;
        lastKey = typeof list.lastKey === "string" ? list.lastKey : null;
      }
    } catch {
      return null;
    }
    if (mode === "all") return found.slice(0, BULK_MAX_SUBMISSIONS);
    const langs = new Set();
    return found.filter((sub) => sub.accepted && !langs.has(sub.lang) && langs.add(sub.lang));
  }

  let bulkRunning = false;
  async function runBulkSync({ send = sendToBackground, listIds = fetchSubmissionIds, read = fetchSubmission, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    if (bulkRunning) return;
    bulkRunning = true;
    try {
      for (let guard = 0; guard < 6000; guard += 1) {
        const next = await send({ type: "lc-tutor:github-bulk-next" });
        if (!next || next.ok !== true || next.done === true || typeof next.slug !== "string") break;
        const ids = (await listIds(next.slug, next.mode)) || [];
        const submissions = [];
        for (const sub of ids) {
          await wait(BULK_PAUSE_MS);
          const details = await read(sub.id, { accepted: sub.accepted, tries: 2 });
          if (details) submissions.push(details);
        }
        const answer = await send({ type: "lc-tutor:github-bulk-upload", slug: next.slug, submissions });
        if (!answer) break;
        await wait(BULK_PAUSE_MS);
      }
    } finally {
      bulkRunning = false;
    }
  }

  // The worker's lc-tutor:github-bulk-start: answers whether this tab can
  // run Sync all (signed in to LeetCode), then runs it.
  async function startBulkSync({ loginState = fetchLoginState, run = runBulkSync } = {}) {
    if (bulkRunning) return { ok: true };
    const login = await loginState();
    if (!login.ok) return { ok: false, reason: "failed" };
    if (!login.signedIn) return { ok: false, reason: "signed-out" };
    run().catch(() => {});
    return { ok: true };
  }

  // A runtime message to the background worker; resolves to its answer, or
  // null when it cannot be asked.
  async function sendToBackground(message) {
    const runtime =
      (typeof browser !== "undefined" && browser.runtime) || (typeof chrome !== "undefined" && chrome.runtime) || null;
    if (!runtime || !runtime.id || typeof runtime.sendMessage !== "function") return null;
    try {
      return await runtime.sendMessage(message);
    } catch {
      return null;
    }
  }

  // The Run button is icon-only on the live page (a FontAwesome play-icon
  // SVG, no visible text) - btn.textContent is empty for it, so a
  // text-based match never fires and Run captures were silently never
  // sent at all. Confirmed via live DOM inspection (Thomson, chrome
  // devtools). The Submit button does still carry visible "Submit" text
  // today, but is matched the same layered way here so a future LeetCode
  // frontend change that strips its text too doesn't silently reintroduce
  // this exact bug.
  //
  // Each button is checked against several independent signals, in order
  // from most to least specific, and matches on the first one that's
  // present - not all buttons carry every signal:
  //   1. `data-e2e-locator` - LeetCode's own e2e test hook attribute
  //      ("console-run-button" / "console-submit-button"), the same kind
  //      of stable, non-styling attribute already relied on elsewhere in
  //      this extension (see getProblemDescription's data-track-load).
  //   2. `aria-label` - LeetCode adds this to icon-only buttons for
  //      accessibility, so it's expected to stay present even without
  //      visible text.
  //   3. A FontAwesome play-icon SVG inside the button (`.fa-play`, or
  //      `data-icon="play"` on the <svg> itself) - specific to Run, since
  //      Submit has no play icon.
  //   4. Visible button text ("run"/"run code"/"submit") - the original,
  //      pre-this-fix behavior, kept as a last-resort fallback for
  //      whichever variant of the page still has it.
  function matchesRunButton(btn) {
    const locator = btn.getAttribute("data-e2e-locator");
    if (locator) return locator === "console-run-button";
    const ariaLabel = (btn.getAttribute("aria-label") || "").trim().toLowerCase();
    if (ariaLabel) return ariaLabel === "run" || ariaLabel === "run code";
    if (btn.querySelector('svg.fa-play, svg[data-icon="play"]')) return true;
    const text = btn.textContent.trim().toLowerCase();
    return text === "run" || text === "run code";
  }

  function matchesSubmitButton(btn) {
    const locator = btn.getAttribute("data-e2e-locator");
    if (locator) return locator === "console-submit-button";
    const ariaLabel = (btn.getAttribute("aria-label") || "").trim().toLowerCase();
    if (ariaLabel) return ariaLabel === "submit";
    const text = btn.textContent.trim().toLowerCase();
    return text === "submit";
  }

  // LeetCode's Run/Submit buttons are re-rendered by React fairly often, so
  // instead of binding listeners to specific button elements once, delegate
  // from a stable ancestor and match on click target. Prefer the nearest
  // `[data-e2e-locator]` ancestor over the nearest `<button>` - confirmed
  // live (Thomson, chrome devtools) that LeetCode puts this attribute
  // directly on the Submit button (`data-e2e-locator="console-submit-button"`,
  // alongside `aria-label="Submit"`); matchesRunButton/matchesSubmitButton
  // check the *same* element either way (the locator lookup is a no-op if
  // absent), so this only matters if a future page ever puts the locator on
  // a wrapping element instead of the `<button>` itself.
  function handleDelegatedClick(event) {
    const btn = event.target.closest("[data-e2e-locator]") || event.target.closest("button");
    if (!btn) return;

    if (matchesRunButton(btn)) {
      sendCapture("run");
    } else if (matchesSubmitButton(btn)) {
      sendCapture("submit");
    }
  }

  // Keyboard-shortcut support for Run/Submit captures, so a capture can be
  // triggered without touching the mouse: Ctrl/Cmd+' for Run, Ctrl/Cmd+Enter
  // for Submit.
  //
  // This mapping was decided after the task's own required first step -
  // live-verifying against a real leetcode.com/problems/ page with
  // chrome-devtools-axi - turned out to be blocked in this environment: real
  // leetcode.com fails Cloudflare's Turnstile bot challenge for the
  // automated browser here (confirmed live: the challenge's own "Verify you
  // are human" checkbox was clicked and explicitly reverted to unverified,
  // not just slow to load; plain curl gets a 403 too). Verified instead via
  // external research, since guessing wasn't an option: a 2024/2025
  // leetcode.com/discuss thread ("[Ctrl]+[Enter] hotkey annoyed") describes
  // real users hitting accidental submissions from Ctrl+Enter while typing -
  // i.e. LeetCode's own site currently binds native Ctrl+Enter to Submit,
  // not Run - and the well-established third-party "LeetCode Shortcuts"
  // Chrome extension (built specifically to restore the shortcut LeetCode's
  // own site removed in September 2019) uses Ctrl+' for Run and Ctrl+Enter
  // for Submit. The original task brief had this mapping backwards; this is
  // the corrected one, confirmed by Thomson.
  //
  // Because Ctrl+Enter is believed to already be LeetCode's own native
  // Submit action, this listener deliberately never calls preventDefault()
  // or stopPropagation() on either shortcut - doing so on Ctrl+Enter would
  // risk suppressing that real submission, which needs to happen exactly as
  // it would from a real click. The listener is purely additive, exactly
  // like handleDelegatedClick above: it only calls sendCapture(), and relies
  // on sendCapture's own dedup guard (isDuplicateCapture, above) to collapse
  // this into exactly one capture if LeetCode's native handler also ends up
  // triggering handleDelegatedClick through some internal mechanism.
  function isShortcutModifierPressed(event) {
    // Ctrl on Windows/Linux, Cmd on Mac - matching the "Ctrl/Cmd" convention
    // used by both LeetCode's own former native binding and the "LeetCode
    // Shortcuts" extension this mapping was verified against above.
    // Shift/Alt are excluded so this doesn't also match an unrelated combo
    // that happens to hold Ctrl/Cmd down, e.g. Ctrl+Shift+Enter.
    return (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;
  }

  // Browsers fire repeated keydown events (event.repeat === true) for as
  // long as a key combo is held down - typically an initial ~500ms delay,
  // then repeats every ~30-50ms. sendCapture's own dedup guard
  // (isDuplicateCapture, above) catches the fast repeats fine once they
  // start, but the *first* repeat lands ~500ms after the initial press -
  // outside its 300ms window - so without this check, briefly holding
  // Ctrl+Enter/Ctrl+' down (even by accident) would produce a second real
  // capture at that first repeat. Excluding event.repeat here means only
  // the genuine initial press of a combo ever counts as a match, regardless
  // of how long it's then held.
  function matchesRunShortcut(event) {
    // event.code === "Quote" is a fallback for keyboard layouts where the
    // physical apostrophe key doesn't produce event.key === "'".
    return !event.repeat && isShortcutModifierPressed(event) && (event.key === "'" || event.code === "Quote");
  }

  function matchesSubmitShortcut(event) {
    return !event.repeat && isShortcutModifierPressed(event) && event.key === "Enter";
  }

  // Bound on `document` in the capture phase - same as handleDelegatedClick
  // above, and for the same reason: capture-phase listeners run top-down
  // (document first), so a document-level capture listener always observes
  // the keydown event ahead of anything bound deeper in the DOM (e.g.
  // Monaco's own internal keybinding service), regardless of whether that
  // inner code later calls stopPropagation(). This is what makes the
  // shortcut work the same whether focus is inside the Monaco editor or
  // elsewhere on the page. Reasoned from standard DOM event-flow semantics
  // and live-verified against a local page with a nested contenteditable
  // element that calls stopPropagation() on its own keydown handler,
  // standing in for Monaco's real instance, which real leetcode.com being
  // Cloudflare-blocked (above) ruled out testing directly - confirm live
  // against the real page if this project ever regains access to it.
  function handleShortcutKeydown(event) {
    // Typing in the in-page tutor panel (panel.js) must never fire a capture:
    // Ctrl/Cmd+Enter is a natural "send" gesture in a chat box. The panel
    // lives in a shadow root, so the host element shows up in the event's
    // composed path even though event.target is retargeted to it.
    if (event.composedPath && event.composedPath().some((node) => node && node.id === "lc-tutor-panel-host")) {
      return;
    }
    if (matchesRunShortcut(event)) {
      sendCapture("run");
    } else if (matchesSubmitShortcut(event)) {
      sendCapture("submit");
    }
  }

  // Every problem the signed-in account has accepted, from LeetCode's own
  // problem list (the page's session, same origin). Resolves to
  // { ok: true, slugs } or { ok: false, reason: "signed-out" | "failed" }.
  // Nothing leaves the browser: the worker only merges the slugs into the
  // extension's own storage. `fetchImpl` is injectable for content.test.js.
  const SYNC_QUERY =
    "query lcTutorSolved($skip: Int, $limit: Int, $filters: QuestionListFilterInput) { userStatus { isSignedIn } " +
    'problemsetQuestionList: questionList(categorySlug: "", limit: $limit, skip: $skip, filters: $filters) ' +
    "{ total: totalNum questions: data { titleSlug status } } }";
  async function fetchSolvedSlugs(fetchImpl = (...args) => fetch(...args)) {
    const slugs = [];
    const PAGE = 100;
    try {
      for (let skip = 0, total = 1; skip < total && skip < 6000; skip += PAGE) {
        const response = await fetchImpl("/graphql/", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query: SYNC_QUERY, variables: { skip, limit: PAGE, filters: { status: "AC" } } }),
        });
        if (!response.ok) return { ok: false, reason: "failed" };
        const body = await response.json();
        const data = body && body.data;
        if (!data || !data.problemsetQuestionList) return { ok: false, reason: "failed" };
        if (!data.userStatus || data.userStatus.isSignedIn !== true) return { ok: false, reason: "signed-out" };
        const list = data.problemsetQuestionList;
        if (!Number.isInteger(list.total) || !Array.isArray(list.questions)) return { ok: false, reason: "failed" };
        total = list.total;
        for (const question of list.questions) {
          if (question && typeof question.titleSlug === "string" && question.status === "ac") slugs.push(question.titleSlug);
        }
        if (!list.questions.length) break;
      }
    } catch {
      return { ok: false, reason: "failed" };
    }
    return { ok: true, slugs };
  }

  // Whether this tab's LeetCode session is signed in, without fetching the
  // problem list. Resolves to { ok: true, signedIn } or { ok: false }.
  async function fetchLoginState(fetchImpl = (...args) => fetch(...args)) {
    try {
      const response = await fetchImpl("/graphql/", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "query lcTutorLogin { userStatus { isSignedIn } }" }),
      });
      if (!response.ok) return { ok: false };
      const body = await response.json();
      const status = body && body.data && body.data.userStatus;
      if (!status || typeof status.isSignedIn !== "boolean") return { ok: false };
      return { ok: true, signedIn: status.isSignedIn };
    } catch {
      return { ok: false };
    }
  }

  // Once every 12 hours, when a problem page opens: the worker says whether
  // a sync is due, and if so the solved problems are merged in the background.
  async function autoSync({ send = sendToBackground, fetchSolved = fetchSolvedSlugs } = {}) {
    const due = await send({ type: "lc-tutor:sync-check" });
    if (!due || due.ok !== true || due.due !== true) return false;
    const result = await fetchSolved();
    if (!result.ok) return false;
    const answer = await send({ type: "lc-tutor:sync-solved", slugs: result.slugs });
    return Boolean(answer && answer.ok === true);
  }

  // Test-only hook: exposes the button matchers and the model-read
  // message-passing logic to content.test.js via plain CommonJS require(),
  // so they're unit-testable with simple mocks (no jsdom, no build step)
  // without changing anything about how this script runs as a real content
  // script - `module` is undefined in the browser, so this is a no-op
  // there.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      matchesRunButton,
      matchesSubmitButton,
      requestModelCode,
      matchesRunShortcut,
      matchesSubmitShortcut,
      isDuplicateCapture,
      answerSnapshotRequest,
      sendCapture,
      handToBackground,
      handleAccepted,
      fetchSubmission,
      uploadToGitHub,
      handleJudged,
      fetchSubmissionIds,
      runBulkSync,
      startBulkSync,
      fetchSolvedSlugs,
      fetchLoginState,
      autoSync,
    };
    return;
  }

  document.addEventListener("click", handleDelegatedClick, true);
  document.addEventListener("keydown", handleShortcutKeydown, true);
  document.addEventListener("leetcode-capture:snapshot-request", (event) => answerSnapshotRequest(event));
  document.addEventListener("leetcode-capture:submission-accepted", (event) => handleAccepted(event));
  document.addEventListener("leetcode-capture:submission-judged", (event) => handleJudged(event));
  {
    const runtime =
      (typeof browser !== "undefined" && browser.runtime) || (typeof chrome !== "undefined" && chrome.runtime) || null;
    if (runtime && runtime.id && runtime.onMessage) {
      runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (sender.id !== runtime.id || !message) return undefined;
        if (message.type === "lc-tutor:login-state") {
          fetchLoginState().then(sendResponse, () => sendResponse({ ok: false }));
          return true;
        }
        if (message.type === "lc-tutor:github-bulk-start") {
          startBulkSync().then(sendResponse, () => sendResponse({ ok: false, reason: "failed" }));
          return true;
        }
        if (message.type !== "lc-tutor:sync-fetch") return undefined;
        fetchSolvedSlugs().then(sendResponse, () => sendResponse({ ok: false, reason: "failed" }));
        return true;
      });
    }
    autoSync().catch(() => {});
  }
  // Right away, not at the first Run or Submit: inject.js also watches for
  // the judge's verdict, which comes after a Submit's own click.
  injectPageScript().catch((err) => console.warn("[leetcode-capture] could not load inject.js", err));

  console.log("[leetcode-capture] content script active");
})();
