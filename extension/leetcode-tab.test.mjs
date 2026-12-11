import test from 'node:test';
import assert from 'node:assert/strict';
import { BACKGROUND_TAB_URL, HELD_IDLE_MS, READY_POLL_MS, READY_TIMEOUT_MS, createLeetCodeTabs } from './shared/leetcode-tab.js';

// A stand-in for the tabs API: `pages` maps a tab id to how its content script
// answers (a function of the message), or nothing for a tab without one.
function fakeTabs({ pages = {}, readyAfter = 0, createFails = false } = {}) {
  const tabs = new Map(Object.keys(pages).map((id) => [Number(id), { id: Number(id), active: false }]));
  const answers = new Map(Object.entries(pages).map(([id, fn]) => [Number(id), fn]));
  let nextId = 100;
  const api = {
    created: [],
    removed: [],
    sent: [],
    newPage: () => ({ ok: true, slugs: ['two-sum'] }),
    async query() {
      return [...tabs.values()];
    },
    async create(props) {
      if (createFails) throw new Error('no window');
      const tab = { id: nextId++, active: props.active === true, polls: 0 };
      api.created.push({ ...props, id: tab.id });
      tabs.set(tab.id, tab);
      answers.set(tab.id, (m) => (tab.polls++ < readyAfter ? undefined : api.newPage(m)));
      return { id: tab.id };
    },
    async sendMessage(id, message) {
      api.sent.push({ id, type: message.type });
      const fn = answers.get(id);
      const answer = fn ? fn(message) : undefined;
      if (answer === undefined) throw new Error('Could not establish connection. Receiving end does not exist.');
      return answer;
    },
    async get(id) {
      if (!tabs.has(id)) throw new Error('No tab with id');
      return tabs.get(id);
    },
    async remove(id) {
      api.removed.push(id);
      tabs.delete(id);
    },
    activate(id) {
      tabs.get(id).active = true;
    },
  };
  return api;
}

function setup(t, options) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tabs = fakeTabs(options);
  const lc = createLeetCodeTabs({ tabs, timers: { setTimeout, clearTimeout }, now: () => Date.now() });
  // Lets the fake clock run while `promise` waits on it.
  const settle = async (promise, step = READY_POLL_MS) => {
    let done = false;
    let value;
    promise.then((v) => {
      done = true;
      value = v;
    });
    for (let i = 0; i < 400 && !done; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      for (let k = 0; k < 20; k += 1) await Promise.resolve();
      if (!done) t.mock.timers.tick(step);
    }
    assert.ok(done, 'the call finished');
    return value;
  };
  return { tabs, lc, settle };
}

const SYNC = { type: 'lc-tutor:sync-fetch' };

test('an open problem tab is used, and nothing is opened', async (t) => {
  const { tabs, lc, settle } = setup(t, { pages: { 1: () => undefined, 2: () => ({ ok: true, slugs: ['a'] }) } });
  const answer = await settle(lc.run(SYNC));
  assert.deepEqual(answer, { ok: true, slugs: ['a'] });
  assert.equal(tabs.created.length, 0);
});

test('a signed-out open tab is reported, not worked around', async (t) => {
  const { tabs, lc, settle } = setup(t, { pages: { 1: () => ({ ok: false, reason: 'signed-out' }) } });
  assert.deepEqual(await settle(lc.run(SYNC)), { ok: false, reason: 'signed-out' });
  assert.equal(tabs.created.length, 0);
});

test('an open tab that answers badly is a failure, not a reason to open another', async (t) => {
  const { tabs, lc, settle } = setup(t, { pages: { 1: () => ({ ok: false }) } });
  assert.deepEqual(await settle(lc.run(SYNC)), { ok: false, reason: 'failed' });
  assert.equal(tabs.created.length, 0);
});

test('with no problem tab, one is opened in the background, waited for, used and closed', async (t) => {
  const { tabs, lc, settle } = setup(t, { pages: { 1: () => undefined }, readyAfter: 3 });
  const answer = await settle(lc.run(SYNC));
  assert.deepEqual(answer, { ok: true, slugs: ['two-sum'] });
  assert.deepEqual(tabs.created.map(({ url, active }) => ({ url, active })), [{ url: BACKGROUND_TAB_URL, active: false }]);
  assert.ok(tabs.sent.filter((s) => s.id === 100).length >= 4, 'asked again until the page answered');
  assert.deepEqual(tabs.removed, [100]);
  assert.equal(lc.isBackground(100), false);
});

test('a page that never answers is closed after the wait, and the answer is no-tab', async (t) => {
  const { tabs, lc, settle } = setup(t, { readyAfter: Infinity });
  assert.deepEqual(await settle(lc.run(SYNC), 1000), { ok: false, reason: 'no-tab' });
  assert.deepEqual(tabs.removed, [100]);
  assert.ok(tabs.sent.length >= READY_TIMEOUT_MS / 1000 - 1);
});

test('a tab that cannot be opened is no-tab', async (t) => {
  const { lc, settle } = setup(t, { createFails: true });
  assert.deepEqual(await settle(lc.run(SYNC)), { ok: false, reason: 'no-tab' });
});

test('signed out in the opened tab: it is closed and that is the answer', async (t) => {
  const { tabs, lc, settle } = setup(t);
  tabs.newPage = () => ({ ok: false, reason: 'signed-out' });
  assert.deepEqual(await settle(lc.run(SYNC)), { ok: false, reason: 'signed-out' });
  assert.deepEqual(tabs.removed, [100]);
});

test('a held tab stays while it works and closes when finished', async (t) => {
  const { tabs, lc, settle } = setup(t);
  tabs.newPage = () => ({ ok: true });
  assert.deepEqual(await settle(lc.run({ type: 'lc-tutor:github-bulk-start' }, { hold: true })), { ok: true });
  assert.equal(lc.isBackground(100), true);
  assert.deepEqual(tabs.removed, []);
  t.mock.timers.tick(HELD_IDLE_MS - 1000);
  lc.touch(100);
  t.mock.timers.tick(HELD_IDLE_MS - 1000);
  assert.deepEqual(tabs.removed, [], 'each touch starts the idle time again');
  await lc.finished(100);
  assert.deepEqual(tabs.removed, [100]);
});

test('a held tab that goes quiet is closed after the idle time', async (t) => {
  const { tabs, lc, settle } = setup(t);
  tabs.newPage = () => ({ ok: true });
  await settle(lc.run({ type: 'lc-tutor:github-bulk-start' }, { hold: true }));
  t.mock.timers.tick(HELD_IDLE_MS);
  for (let k = 0; k < 20; k += 1) await Promise.resolve();
  assert.deepEqual(tabs.removed, [100]);
});

test('a tab the student switched to is never closed', async (t) => {
  const { tabs, lc, settle } = setup(t);
  tabs.newPage = () => ({ ok: true });
  await settle(lc.run({ type: 'lc-tutor:github-bulk-start' }, { hold: true }));
  tabs.activate(100);
  await lc.finished(100);
  assert.deepEqual(tabs.removed, []);
  assert.equal(lc.isBackground(100), false, 'and it is no longer ours');
});

test('a forgotten tab (taken over, or closed) is left alone', async (t) => {
  const { tabs, lc, settle } = setup(t);
  tabs.newPage = () => ({ ok: true });
  await settle(lc.run({ type: 'lc-tutor:github-bulk-start' }, { hold: true }));
  lc.forget(100);
  t.mock.timers.tick(HELD_IDLE_MS);
  await lc.finished(100);
  assert.deepEqual(tabs.removed, []);
});
