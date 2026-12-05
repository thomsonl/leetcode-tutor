import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompanyData, validateIndex, validateCompany, CACHE_KEY, DAY_MS } from './shared/company-data.js';

const index = { schema: 1, generatedAt: '2026-12-01T00:00:00Z', companies: [{ slug: 'google', name: 'Google', count: 2 }, { slug: '../x', name: 'Bad', count: 1 }] };
const google = { schema: 1, slug: 'google', name: 'Google', timeframes: { all: [[1, 'two-sum', 'Two Sum', 'E', 100], ['x', 'bad', 'Bad', 'E', 1], [2, 'a', 'A', 'Z', 1], [3, 'b', 'B', 'H', 200]] } };

function setup({ routes = {}, now = { t: 1000 } } = {}) {
  const store = {};
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const hit = routes[url.split('/').pop()];
    if (hit === undefined) return { ok: false, status: 404, text: async () => '' };
    if (hit instanceof Error) throw hit;
    return { ok: true, status: 200, text: async () => (typeof hit === 'string' ? hit : JSON.stringify(hit)) };
  };
  const storage = { get: async () => ({ ...store }), set: async (o) => Object.assign(store, JSON.parse(JSON.stringify(o))) };
  const data = createCompanyData({ fetch, storage, base: 'https://data.example', now: () => now.t });
  return { data, calls, store, now };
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

test('a company is fetched once and then served from the cache for a day', async () => {
  const { data, calls, now } = setup({ routes: { 'google.json': google } });
  const a = await data.company('google');
  assert.equal(a.ok && a.stale, false);
  await data.company('google');
  assert.equal(calls.length, 1);
  now.t += DAY_MS + 1;
  await data.company('google');
  assert.equal(calls.length, 2);
});

test('a failed refresh falls back to the last good copy and says stale', async () => {
  const routes = { 'google.json': google };
  const { data, now } = setup({ routes });
  await data.company('google');
  routes['google.json'] = new Error('offline');
  now.t += DAY_MS + 1;
  const r = await data.company('google');
  assert.equal(r.ok, true);
  assert.equal(r.stale, true);
});

test('with no cache a failure is an error, and a bad shape is rejected', async () => {
  assert.equal((await setup({ routes: { 'google.json': new Error('offline') } }).data.company('google')).ok, false);
  assert.equal((await setup({ routes: { 'google.json': { schema: 1, slug: 'google' } } }).data.company('google')).ok, false);
  assert.equal((await setup({ routes: { 'google.json': 'not json' } }).data.company('google')).ok, false);
});

test('a slug that could escape the base address is refused without any request', async () => {
  const { data, calls } = setup();
  assert.equal((await data.company('../index')).ok, false);
  assert.equal((await data.company('a/b')).ok, false);
  assert.equal(calls.length, 0);
});

test('the cache keeps only the newest 20 companies', async () => {
  const routes = {};
  for (let i = 0; i < 25; i += 1) routes[`c${i}.json`] = { ...google, slug: `c${i}` };
  const { data, store, now } = setup({ routes });
  for (let i = 0; i < 25; i += 1) {
    now.t += 10;
    await data.company(`c${i}`);
  }
  assert.equal(Object.keys(store[CACHE_KEY].companies).length, 20);
  assert.ok(store[CACHE_KEY].companies.c24);
  assert.equal(store[CACHE_KEY].companies.c0, undefined);
});

test('the company list is cached too', async () => {
  const { data, calls } = setup({ routes: { 'index.json': index } });
  const r = await data.companies();
  assert.deepEqual(r.data.companies.map((c) => c.slug), ['google']);
  await data.companies();
  assert.equal(calls.length, 1);
});

test('with nothing cached and the snapshot unreachable, the copy shipped with the extension is used', async () => {
  const store = {};
  const fetch = async (url) => {
    if (url.startsWith('https://data.example/')) return { ok: false, status: 404, text: async () => '' };
    const file = url.split('/').pop();
    const body = file === 'index.json' ? index : file === 'google.json' ? google : null;
    return body ? { ok: true, status: 200, text: async () => JSON.stringify(body) } : { ok: false, status: 404, text: async () => '' };
  };
  const storage = { get: async () => ({ ...store }), set: async (o) => Object.assign(store, o) };
  const data = createCompanyData({ fetch, storage, base: 'https://data.example', seedBase: 'chrome-extension://id/company-data-seed' });
  const list = await data.companies();
  assert.equal(list.ok, true);
  assert.equal(list.bundled, true);
  assert.equal(list.stale, false);
  assert.deepEqual(list.data.companies.map((c) => c.slug), ['google']);
  const one = await data.company('google');
  assert.equal(one.ok && one.bundled, true);
  assert.equal(store[CACHE_KEY], undefined, 'the bundled copy is not cached');
  const missing = await data.company('nope');
  assert.equal(missing.ok, false, 'a company in neither place is still an error');
});

test('a cached copy beats the bundled one when the snapshot is unreachable', async () => {
  const { data } = setup({ routes: { 'index.json': index } });
  await data.companies();
  const store = {};
  const dead = createCompanyData({
    fetch: async () => ({ ok: false, status: 500, text: async () => '' }),
    storage: { get: async () => ({ [CACHE_KEY]: { index: { at: 1, data: validateIndex(index) }, companies: {} } }), set: async () => {} },
    base: 'https://data.example',
    seedBase: 'chrome-extension://id/company-data-seed',
    now: () => 1 + 2 * DAY_MS,
  });
  const r = await dead.companies();
  assert.equal(r.stale, true);
  assert.equal(r.bundled, undefined);
  void store;
});

test('downloads that land together each keep their entry in the cache', async () => {
  const { data, store } = setup({ routes: { 'index.json': index, 'google.json': google, 'meta.json': { ...google, slug: 'meta', name: 'Meta' } } });
  // Started together, each read the cache before any had saved: a save made
  // from that first read would drop the others' entries.
  await Promise.all([data.companies(), data.company('google'), data.company('meta')]);
  const cache = store[CACHE_KEY];
  assert.ok(cache.index, 'the company list is kept');
  assert.deepEqual(Object.keys(cache.companies).sort(), ['google', 'meta']);
});
