// extension/shared/company-data.js - company problem lists, kept fresh without
// an extension update.
//
// A GitHub Action builds a daily snapshot (company-data/build.mjs) of static
// JSON files. This module fetches one file when it is needed, checks its shape
// and caches it in storage.local for a day. Data only: nothing fetched here is
// ever run, and anything that does not look exactly right is dropped.
//
// Pure JavaScript with no Node API (extension/shared.test.js checks that).
//
// createCompanyData({ fetch, storage, base, now, ttlMs, log })
//   fetch:   the platform fetch
//   storage: { get(keys), set(items) } (storage.local)
//   base:    where the snapshot is served, no trailing slash
//   seedBase: where the copy shipped inside the extension is (optional); used when the daily snapshot cannot be
//            fetched and nothing is cached, so the lists work before the first daily build and offline
//   now:     () => ms since the epoch
//
// Results are { ok: true, data, stale, fetchedAt } or { ok: false, error }.
// A failed fetch falls back to the last good copy and says stale: true.

// Where the daily snapshot is served (a branch of the project's public repo).
export const COMPANY_DATA_BASE = 'https://raw.githubusercontent.com/thomsonl/leetcode-tutor/company-data';
export const SCHEMA = 1;
export const CACHE_KEY = 'companyDataCache';
export const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CACHED_COMPANIES = 20;
const MAX_BYTES = 2 * 1024 * 1024;
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;
const DIFF = new Set(['E', 'M', 'H']);
const SLUG_OF_PROBLEM = /^[a-z0-9-]+$/;

const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

export function validateIndex(raw) {
  if (!raw || raw.schema !== SCHEMA || !Array.isArray(raw.companies)) return null;
  const companies = [];
  for (const c of raw.companies) {
    if (c && SLUG.test(c.slug) && text(c.name, 80) && Number.isInteger(c.count) && c.count >= 1) companies.push({ slug: c.slug, name: c.name, count: c.count });
  }
  return companies.length ? { schema: SCHEMA, generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : null, companies } : null;
}

export function validateCompany(raw, slug) {
  if (!raw || raw.schema !== SCHEMA || raw.slug !== slug || !text(raw.name, 80) || !raw.timeframes || typeof raw.timeframes !== 'object') return null;
  const timeframes = {};
  for (const [tf, rows] of Object.entries(raw.timeframes)) {
    if (!SLUG.test(tf) || !Array.isArray(rows)) continue;
    const clean = [];
    for (const r of rows) {
      if (!Array.isArray(r) || !Number.isInteger(r[0]) || r[0] < 1 || !SLUG_OF_PROBLEM.test(String(r[1])) || !text(r[2], 200) || !DIFF.has(r[3])) continue;
      const freq = Number(r[4]);
      if (freq >= 0 && freq <= 100) clean.push({ id: r[0], slug: r[1], title: r[2], difficulty: r[3], frequency: freq });
    }
    if (clean.length) timeframes[tf] = clean;
  }
  return Object.keys(timeframes).length ? { schema: SCHEMA, slug, name: raw.name, timeframes } : null;
}

export function createCompanyData({ fetch, storage, base, seedBase = null, now = Date.now, ttlMs = DAY_MS, log = () => {} }) {
  async function readCache() {
    try {
      const stored = await storage.get([CACHE_KEY]);
      const c = stored && stored[CACHE_KEY];
      return c && typeof c === 'object' ? { index: c.index || null, companies: c.companies && typeof c.companies === 'object' ? c.companies : {} } : { index: null, companies: {} };
    } catch {
      return { index: null, companies: {} };
    }
  }

  async function download(url, validate) {
    const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    const body = await res.text();
    if (body.length > MAX_BYTES) throw new Error('too large');
    const data = validate(JSON.parse(body));
    if (!data) throw new Error('not the expected shape');
    return data;
  }

  // entry: the cached { at, data } or undefined; fetchNew: () => data.
  // A result straight from the copy shipped with the extension (never cached: it is already local).
  async function fromSeed(file, validate) {
    if (!seedBase) return null;
    try {
      return { ok: true, data: await download(`${seedBase}/${file}`, validate), stale: false, fetchedAt: null, bundled: true };
    } catch (err) {
      log(`company data (bundled copy): ${err.message}`);
      return null;
    }
  }

  async function fresh(entry, fetchNew, save, seed) {
    const t = now();
    if (entry && t - entry.at < ttlMs) return { ok: true, data: entry.data, stale: false, fetchedAt: entry.at };
    try {
      const data = await fetchNew();
      await save({ at: t, data });
      return { ok: true, data, stale: false, fetchedAt: t };
    } catch (err) {
      log(`company data: ${err.message}`);
      if (entry) return { ok: true, data: entry.data, stale: true, fetchedAt: entry.at };
      const bundled = seed ? await seed() : null;
      if (bundled) return bundled;
      return { ok: false, error: `Could not load company lists: ${err.message}` };
    }
  }

  // Saves one change to the cache. Each save reads the cache again and they
  // run one at a time, so downloads that land together never write back an
  // older copy over each other's entries.
  let saving = Promise.resolve();
  function updateCache(change) {
    // One failed save is that caller's error, never every later one's.
    saving = saving.catch(() => {}).then(async () => {
      const cache = await readCache();
      change(cache);
      await storage.set({ [CACHE_KEY]: cache });
    });
    return saving;
  }

  return {
    async companies() {
      const cache = await readCache();
      return fresh(cache.index, () => download(`${base}/index.json`, validateIndex), (entry) => updateCache((c) => {
        c.index = entry;
      }), () => fromSeed('index.json', validateIndex));
    },
    async company(slug) {
      if (!SLUG.test(String(slug))) return { ok: false, error: 'Unknown company.' };
      const cache = await readCache();
      return fresh(cache.companies[slug], () => download(`${base}/${slug}.json`, (raw) => validateCompany(raw, slug)), (entry) => updateCache((c) => {
        c.companies[slug] = entry;
        // Keep the newest few only, so the cache stays small.
        const keep = Object.entries(c.companies).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CACHED_COMPANIES);
        c.companies = Object.fromEntries(keep);
      }), () => fromSeed(`${slug}.json`, (raw) => validateCompany(raw, slug)));
    },
  };
}
