import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCompanyData, validateIndex, validateCompany, validateVersion, validateBundle,
  META_KEY, INDEX_KEY, LIST_PREFIX, OLD_CACHE_KEY,
} from './shared/company-data.js';

const index = { schema: 1, generatedAt: '2026-12-01T00:00:00Z', companies: [{ slug: 'google', name: 'Google', count: 2 }, { slug: '../x', name: 'Bad', count: 1 }] };
const google = { schema: 1, slug: 'google', name: 'Google', timeframes: { all: [[1, 'two-sum', 'Two Sum', 'E', 100], ['x', 'bad', 'Bad', 'E', 1], [2, 'a', 'A', 'Z', 1], [3, 'b', 'B', 'H', 200]] } };

const SHIPPED = '2026-12-01T00:00:00.000Z';
const NEWER = '2026-12-11T22:20:07.968Z';
const NEWEST = '2026-12-12T05:20:00.000Z';

// A snapshot as company-data/build.mjs writes companies.json.
function bundle(generatedAt, companies = { google: [[7, 'lru-cache', 'LRU Cache', 'M', 90]], meta: [[1, 'two-sum', 'Two Sum', 'E', 80]] }) {
  return {
    schema: 1,
    generatedAt,
    companies: Object.entries(companies).map(([slug, rows]) => ({ slug, name: slug === 'google' ? 'Google' : 'Meta', count: rows.length })),
    lists: Object.fromEntries(Object.entries(companies).map(([slug, rows]) => [slug, { timeframes: { all: rows } }])),
  };
}

// remote: the files on GitHub by name (an Error throws, undefined is a 404); shipped: the copy in the extension.
function setup({ remote = {}, shipped = { 'index.json': { ...index, generatedAt: SHIPPED }, 'google.json': google }, store = {}, failSet = false } = {}) {
  const calls = [];
  const writes = [];
  const fetch = async (url) => {
    calls.push(url);
    const files = url.startsWith('chrome-extension://') ? shipped : remote;
    const hit = files[url.split('/').pop()];
    if (hit === undefined) return { ok: false, status: 404, text: async () => '' };
    if (hit instanceof Error) throw hit;
    return { ok: true, status: 200, text: async () => (typeof hit === 'string' ? hit : JSON.stringify(hit)) };
  };
  const storage = {
    get: async (keys) => Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, JSON.parse(JSON.stringify(store[k]))])),
    set: async (o) => {
      if (failSet) throw new Error('QUOTA_BYTES quota exceeded');
      writes.push(Object.keys(o));
      Object.assign(store, JSON.parse(JSON.stringify(o)));
    },
    remove: async (keys) => {
      for (const k of keys) delete store[k];
    },
  };
  const data = createCompanyData({ fetch, storage, base: 'https://data.example', seedBase: 'chrome-extension://id/company-data-seed', now: () => 5000 });
  const remoteCalls = () => calls.filter((u) => u.startsWith('https://data.example')).map((u) => u.split('/').pop());
  return { data, calls, remoteCalls, store, writes };
}

test('validateIndex drops companies with an unsafe slug or no problems and rejects another schema', () => {
  assert.deepEqual(validateIndex({ ...index, companies: [...index.companies, { slug: 'empty', name: 'Empty', count: 0 }] }).companies.map((c) => c.slug), ['google']);
  assert.deepEqual(validateIndex(index).companies.map((c) => c.slug), ['google']);
  assert.equal(validateIndex({ ...index, schema: 2 }), null);
  assert.equal(validateIndex({ schema: 1, companies: [] }), null);
});

test('validateCompany keeps only well formed rows and checks the slug matches', () => {
  const c = validateCompany(google, 'google');
  assert.deepEqual(c.timeframes.all, [{ id: 1, slug: 'two-sum', title: 'Two Sum', difficulty: 'E', frequency: 100 }]);
  assert.equal(validateCompany(google, 'other'), null);
  assert.equal(validateCompany({ ...google, schema: 9 }, 'google'), null);
});

test('validateVersion and validateBundle need the schema and a real date, and the bundle keeps only companies whose list checks out', () => {
  assert.deepEqual(validateVersion({ schema: 1, generatedAt: NEWER }), { generatedAt: NEWER });
  assert.equal(validateVersion({ schema: 1, generatedAt: 'yesterday' }), null);
  assert.equal(validateVersion({ schema: 2, generatedAt: NEWER }), null);
  const raw = bundle(NEWER);
  raw.companies.push({ slug: 'nolist', name: 'No List', count: 3 }, { slug: 'badrows', name: 'Bad Rows', count: 1 });
  raw.lists.badrows = { timeframes: { all: [['x']] } };
  // A list for a company the index does not name is ignored.
  raw.lists.ghost = { timeframes: { all: [[1, 'a', 'A', 'E', 1]] } };
  const set = validateBundle(raw);
  assert.deepEqual(set.index.companies.map((c) => c.slug), ['google', 'meta']);
  assert.deepEqual(Object.keys(set.lists), ['google', 'meta']);
  assert.equal(set.index.generatedAt, NEWER);
  // Kept compact, as a company file.
  assert.deepEqual(set.lists.google, { schema: 1, slug: 'google', name: 'Google', timeframes: { all: [[7, 'lru-cache', 'LRU Cache', 'M', 90]] } });
  assert.equal(validateBundle({ ...bundle(NEWER), generatedAt: 'soon' }), null);
  assert.equal(validateBundle({ ...bundle(NEWER), lists: {} }), null);
});

test('before any check the lists come from the copy shipped with the extension, with no request to GitHub', async () => {
  const { data, remoteCalls } = setup();
  const list = await data.companies();
  assert.equal(list.ok, true);
  assert.equal(list.generatedAt, SHIPPED);
  assert.deepEqual(list.data.companies.map((c) => c.slug), ['google']);
  assert.equal((await data.company('google')).data.timeframes.all[0].slug, 'two-sum');
  assert.deepEqual(remoteCalls(), []);
});

test('same date on GitHub: only version.json is fetched and nothing is saved', async () => {
  const { data, remoteCalls, writes } = setup({ remote: { 'version.json': { schema: 1, generatedAt: SHIPPED }, 'companies.json': bundle(SHIPPED) } });
  assert.deepEqual(await data.checkForUpdate(), { ok: true, updated: false, generatedAt: SHIPPED });
  assert.deepEqual(remoteCalls(), ['version.json']);
  assert.deepEqual(writes, []);
});

test('an older date on GitHub than the local copy downloads nothing either', async () => {
  const { data, remoteCalls } = setup({ remote: { 'version.json': { schema: 1, generatedAt: '2026-11-01T00:00:00Z' }, 'companies.json': bundle('2026-11-01T00:00:00Z') } });
  assert.equal((await data.checkForUpdate()).updated, false);
  assert.deepEqual(remoteCalls(), ['version.json']);
});

test('a newer date downloads companies.json once, saves it in one write, and it becomes the local copy and date', async () => {
  const remote = { 'version.json': { schema: 1, generatedAt: NEWER }, 'companies.json': bundle(NEWER) };
  const { data, remoteCalls, store, writes } = setup({ remote, store: { [OLD_CACHE_KEY]: { index: null, companies: {} } } });
  assert.deepEqual(await data.checkForUpdate(), { ok: true, updated: true, generatedAt: NEWER });
  assert.deepEqual(remoteCalls(), ['version.json', 'companies.json']);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].sort(), [INDEX_KEY, `${LIST_PREFIX}google`, `${LIST_PREFIX}meta`, META_KEY].sort());
  assert.deepEqual(store[META_KEY], { generatedAt: NEWER, count: 2, at: 5000 });
  assert.equal(OLD_CACHE_KEY in store, false, 'the old per-company cache is removed');
  // The tab now reads the downloaded lists, not the shipped ones.
  const list = await data.companies();
  assert.equal(list.generatedAt, NEWER);
  assert.deepEqual(list.data.companies.map((c) => c.slug), ['google', 'meta']);
  assert.equal((await data.company('google')).data.timeframes.all[0].slug, 'lru-cache');
  assert.equal((await data.company('meta')).data.name, 'Meta');
  // The date is saved, so the next open fetches only version.json again.
  assert.equal((await data.checkForUpdate()).updated, false);
  assert.deepEqual(remoteCalls(), ['version.json', 'companies.json', 'version.json']);
});

test('a later snapshot replaces the earlier download and removes companies it no longer has', async () => {
  const remote = { 'version.json': { schema: 1, generatedAt: NEWER }, 'companies.json': bundle(NEWER) };
  const { data, store } = setup({ remote });
  await data.checkForUpdate();
  remote['version.json'] = { schema: 1, generatedAt: NEWEST };
  remote['companies.json'] = bundle(NEWEST, { google: [[9, 'nine', 'Nine', 'H', 50]] });
  assert.equal((await data.checkForUpdate()).updated, true);
  assert.equal(`${LIST_PREFIX}meta` in store, false);
  assert.deepEqual((await data.companies()).data.companies.map((c) => c.slug), ['google']);
  assert.equal((await data.company('google')).data.timeframes.all[0].slug, 'nine');
});

test('when GitHub still serves an older companies.json than version.json says, nothing is saved', async () => {
  const { data, writes } = setup({ remote: { 'version.json': { schema: 1, generatedAt: NEWER }, 'companies.json': bundle('2026-11-01T00:00:00Z') } });
  assert.deepEqual(await data.checkForUpdate(), { ok: true, updated: false, generatedAt: SHIPPED });
  assert.deepEqual(writes, []);
});

test('offline, a bad file or a full storage keeps the local lists', async () => {
  for (const remote of [
    { 'version.json': new Error('offline') },
    {},
    { 'version.json': 'not json' },
    { 'version.json': { schema: 1, generatedAt: NEWER }, 'companies.json': new Error('offline') },
    { 'version.json': { schema: 1, generatedAt: NEWER }, 'companies.json': { schema: 1, generatedAt: NEWER, companies: [], lists: {} } },
  ]) {
    const s = setup({ remote });
    const res = await s.data.checkForUpdate();
    assert.equal(res.ok, false, JSON.stringify(remote));
    assert.equal(res.updated, false);
    assert.equal((await s.data.companies()).generatedAt, SHIPPED);
  }
  const full = setup({ remote: { 'version.json': { schema: 1, generatedAt: NEWER }, 'companies.json': bundle(NEWER) }, failSet: true });
  assert.equal((await full.data.checkForUpdate()).ok, false);
  assert.equal((await full.data.companies()).generatedAt, SHIPPED);
});

test('a download older than a newer shipped copy (after an extension update) is not used, and is removed at the next check', async () => {
  const store = {
    [META_KEY]: { generatedAt: '2026-11-20T00:00:00Z', count: 1, at: 1 },
    [INDEX_KEY]: { schema: 1, generatedAt: '2026-11-20T00:00:00Z', companies: [{ slug: 'old', name: 'Old', count: 1 }] },
    [`${LIST_PREFIX}old`]: { schema: 1, slug: 'old', name: 'Old', timeframes: { all: [[1, 'a', 'A', 'E', 1]] } },
  };
  const { data } = setup({ store, remote: { 'version.json': { schema: 1, generatedAt: SHIPPED } } });
  assert.equal((await data.companies()).generatedAt, SHIPPED);
  assert.equal((await data.checkForUpdate()).updated, false);
  assert.deepEqual(Object.keys(store), []);
});

test('a saved date whose index does not match it is ignored', async () => {
  const store = { [META_KEY]: { generatedAt: NEWEST, count: 2, at: 1 }, [INDEX_KEY]: { schema: 1, generatedAt: NEWER, companies: [{ slug: 'meta', name: 'Meta', count: 1 }] } };
  const { data } = setup({ store });
  assert.equal((await data.companies()).generatedAt, SHIPPED);
});

test('a company missing from the downloaded lists falls back to the shipped file', async () => {
  const remote = { 'version.json': { schema: 1, generatedAt: NEWER }, 'companies.json': bundle(NEWER) };
  const { data, store } = setup({ remote });
  await data.checkForUpdate();
  delete store[`${LIST_PREFIX}google`];
  assert.equal((await data.company('google')).data.timeframes.all[0].slug, 'two-sum');
});

test('checks that overlap share one request, and a slug that could escape the folder is refused', async () => {
  const { data, remoteCalls } = setup({ remote: { 'version.json': { schema: 1, generatedAt: NEWER }, 'companies.json': bundle(NEWER) } });
  const [a, b] = await Promise.all([data.checkForUpdate(), data.checkForUpdate()]);
  assert.equal(a, b);
  assert.deepEqual(remoteCalls(), ['version.json', 'companies.json']);
  assert.equal((await data.company('../etc')).ok, false);
});
