// Runs a job in a LeetCode problem tab for the background worker.
//
// Sync from LeetCode and GitHub's Sync all read LeetCode through a problem
// page itself (its own origin and the student's session), so they need one.
// An open problem tab is used when there is one. Otherwise one is opened in
// the background (not focused, at the end of the tab strip), used and closed
// again, so the student never has to open LeetCode first. A tab the student
// switched to is theirs from then on and is never closed.
//
// No permission is needed: tabs.create, tabs.sendMessage, tabs.get and
// tabs.remove all work without "tabs". Chrome has no hidden tabs, and
// Firefox's tabs.hide() needs a permission with its own install warning, so a
// background tab is as out of sight as it gets.
//
// Pure: the tabs API and the timers are passed in, so Node tests drive it.

export const BACKGROUND_TAB_URL = 'https://leetcode.com/problems/two-sum/description/';
// The page is LeetCode's whole app, which can take a while on a slow line.
export const READY_TIMEOUT_MS = 45_000;
export const READY_POLL_MS = 500;
// A held tab (Sync all goes on in it after it answers) that has not been
// heard from for this long is closed anyway.
export const HELD_IDLE_MS = 10 * 60_000;

export function createLeetCodeTabs({
  tabs,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) },
  now = () => Date.now(),
  url = BACKGROUND_TAB_URL,
} = {}) {
  // Tabs opened here and not yet closed or taken over: id -> idle timer.
  const opened = new Map();
  const wait = (ms) => new Promise((resolve) => timers.setTimeout(resolve, ms));

  async function sendTo(id, message) {
    try {
      return await tabs.sendMessage(id, message);
    } catch {
      // No content script there (not a problem page, or not loaded yet).
      return undefined;
    }
  }

  // Asks every tab until a LeetCode problem page answers ok or says it is
  // signed out. Tab addresses are hidden without the "tabs" permission, so
  // every tab is asked and only a problem page's content script answers.
  async function askOpenTabs(message) {
    const list = (await tabs.query({})).slice(0, 200);
    let reached = false;
    for (const tab of list) {
      // eslint-disable-next-line no-await-in-loop
      const answer = await sendTo(tab.id, message);
      if (answer) reached = true;
      if (answer && (answer.ok === true || answer.reason === 'signed-out')) return answer;
    }
    return { ok: false, reason: reached ? 'failed' : 'no-tab' };
  }

  function forget(id) {
    const timer = opened.get(id);
    if (timer) timers.clearTimeout(timer);
    opened.delete(id);
  }

  // Closes a tab opened here, unless the student is looking at it.
  async function close(id) {
    if (!opened.has(id)) return;
    forget(id);
    try {
      const tab = await tabs.get(id);
      if (!tab || tab.active) return;
      await tabs.remove(id);
    } catch {
      // already gone
    }
  }

  function hold(id) {
    if (!opened.has(id)) return;
    const timer = opened.get(id);
    if (timer) timers.clearTimeout(timer);
    opened.set(
      id,
      timers.setTimeout(() => {
        close(id);
      }, HELD_IDLE_MS)
    );
  }

  // Opens a problem tab in the background and sends it `message` until its
  // content script answers. Resolves to { id, answer }, or null when it could
  // not be opened or never answered (it is closed again then).
  async function open(message) {
    let tab;
    try {
      tab = await tabs.create({ url, active: false });
    } catch {
      return null;
    }
    if (!tab || typeof tab.id !== 'number') return null;
    const { id } = tab;
    opened.set(id, null);
    const deadline = now() + READY_TIMEOUT_MS;
    while (opened.has(id) && now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      const answer = await sendTo(id, message);
      if (answer) return { id, answer };
      // eslint-disable-next-line no-await-in-loop
      await wait(READY_POLL_MS);
    }
    await close(id);
    return null;
  }

  return {
    // Runs `message` in an open problem tab, or in one opened for it.
    // Resolves to the tab's answer, or { ok: false, reason: "no-tab" } when
    // no tab could be opened or reached, "failed" when one answered badly.
    // `hold`: the job goes on in the tab after it answers (Sync all), so a
    // tab opened for it stays until finished(id), or HELD_IDLE_MS without a
    // touch(id).
    async run(message, { hold: keep = false } = {}) {
      const existing = await askOpenTabs(message);
      if (existing.reason !== 'no-tab') return existing;
      const got = await open(message);
      if (!got) return { ok: false, reason: 'no-tab' };
      if (keep && got.answer.ok === true) hold(got.id);
      else await close(got.id);
      return got.answer;
    },

    // Whether `id` is a tab opened here that the student has not taken over.
    isBackground(id) {
      return opened.has(id);
    },

    // A held tab is still working: its idle time starts again.
    touch(id) {
      hold(id);
    },

    // A held tab's job is done: it is closed.
    finished(id) {
      return close(id);
    },

    // The student switched to the tab, or it closed: it is not ours to close
    // any more.
    forget,
  };
}
