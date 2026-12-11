// extension/shared/company-data.js - company problem lists, kept fresh without
// an extension update.
//
// A GitHub Action builds a daily snapshot (company-data/build.mjs): one file
// per company, an index, version.json (just the snapshot's date) and
// companies.json (every list in one file). The extension ships a copy of the
// snapshot (company-data-seed/) and reads lists only from local data: that
// copy, or the last snapshot it downloaded, whichever is newer.
//
// checkForUpdate() (the Companies tab calls it each time it opens) fetches
// only version.json and compares its date with the local one. Same date (or
// older): nothing else is fetched. Newer: companies.json is downloaded, checked
// and saved to storage.local in one write, and its date becomes the local
// date, so it is not fetched again. The snapshot keeps its date when nothing
// in it changed, so a day without changes downloads nothing.
//
// Data only: nothing fetched here is ever run, and anything that does not look
// exactly right is dropped. Pure JavaScript with no Node API
// (extension/shared.test.js checks that).
//
// createCompanyData({ fetch, storage, base, seedBase, now, log })
//   fetch:    the platform fetch
//   storage:  { get(keys), set(items), remove(keys) } (storage.local)
//   base:     where the snapshot is served, no trailing slash
//   seedBase: where the copy shipped inside the extension is
//   now:      () => ms since the epoch
//
// companies() and company(slug) answer { ok: true, data } or { ok: false, error };
// checkForUpdate() answers { ok, updated, generatedAt?, error? } and never throws.

// Where the daily snapshot is served (a branch of the project's public repo).
export const COMPANY_DATA_BASE = 'https://raw.githubusercontent.com/thomsonl/leetcode-tutor/company-data';
export const SCHEMA = 1;
export const VERSION_FILE = 'version.json';
export const BUNDLE_FILE = 'companies.json';
// storage.local: the downloaded snapshot's date, its index, and one key per company list.
export const META_KEY = 'companyDataVersion';
export const INDEX_KEY = 'companyDataIndex';
export const LIST_PREFIX = 'companyData:';
// The per-company daily cache this replaced; removed after the first download.
export const OLD_CACHE_KEY = 'companyDataCache';
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_VERSION_BYTES = 4096;
// storage.local holds 10 MB in Chrome without unlimitedStorage; the snapshot is about 1.8 MB.
const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;
const DIFF = new Set(['E', 'M', 'H']);
const SLUG_OF_PROBLEM = /^[a-z0-9-]+$/;

const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
// A snapshot date: an ISO time string.
const validDate = (v) => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));
// Whether date a is later than date b (a missing or bad b counts as earlier than anything).
const newer = (a, b) => !validDate(b) || Date.parse(a) > Date.parse(b);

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

export function validateVersion(raw) {
  return raw && raw.schema === SCHEMA && validDate(raw.generatedAt) ? { generatedAt: raw.generatedAt } : null;
}

// companies.json: { schema, generatedAt, companies: [index entries], lists: { slug: { timeframes } } }.
// Answers { generatedAt, index, lists } with only the companies whose list checks out. Each list stays
// in the compact form of a company file (half the size of the checked rows); it is checked again when read.
export function validateBundle(raw) {
  if (!raw || raw.schema !== SCHEMA || !validDate(raw.generatedAt) || !raw.lists || typeof raw.lists !== 'object') return null;
  const index = validateIndex({ schema: SCHEMA, companies: raw.companies });
  if (!index) return null;
  const companies = [];
  const lists = {};
  for (const c of index.companies) {
    const entry = Object.prototype.hasOwnProperty.call(raw.lists, c.slug) ? raw.lists[c.slug] : null;
    const file = entry && { schema: SCHEMA, slug: c.slug, name: c.name, timeframes: entry.timeframes };
    if (file && validateCompany(file, c.slug)) {
      lists[c.slug] = file;
      companies.push(c);
    }
  }
  if (!companies.length) return null;
  return { generatedAt: raw.generatedAt, index: { schema: SCHEMA, generatedAt: raw.generatedAt, companies }, lists };
}

export function createCompanyData({ fetch, storage, base, seedBase = null, now = Date.now, log = () => {} }) {
  async function download(url, validate, { maxBytes = MAX_FILE_BYTES, timeoutMs = 8000 } = {}) {
    const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    const body = await res.text();
    if (body.length > maxBytes) throw new Error('too large');
    const data = validate(JSON.parse(body));
    if (!data) throw new Error('not the expected shape');
    return data;
  }

  // The index of the copy shipped with the extension, read once.
  let seedIndex = null;
  function shippedIndex() {
    if (!seedBase) return Promise.resolve(null);
    seedIndex ||= download(`${seedBase}/index.json`, validateIndex).catch((err) => {
      log(`company data (bundled copy): ${err.message}`);
      seedIndex = null;
      return null;
    });
    return seedIndex;
  }

  // The downloaded snapshot: { generatedAt, index } or null.
  async function downloadedIndex() {
    try {
      const got = await storage.get([META_KEY, INDEX_KEY]);
      const meta = got && got[META_KEY] && validateVersion({ ...got[META_KEY], schema: SCHEMA });
      const index = got && validateIndex(got[INDEX_KEY]);
      return meta && index && index.generatedAt === meta.generatedAt ? { generatedAt: meta.generatedAt, index } : null;
    } catch {
      return null;
    }
  }

  // The local data in use: the downloaded snapshot when it is newer than the shipped copy, else the shipped copy.
  async function active() {
    const [own, shipped] = await Promise.all([downloadedIndex(), shippedIndex()]);
    if (own && (!shipped || newer(own.generatedAt, shipped.generatedAt))) return { source: 'downloaded', generatedAt: own.generatedAt, index: own.index, own };
    if (shipped) return { source: 'bundled', generatedAt: shipped.generatedAt, index: shipped, own };
    return null;
  }

  async function removeKeys(keys) {
    try {
      await storage.remove(keys);
    } catch {
      // only space is lost
    }
  }

  async function update() {
    const local = await active();
    // A download no newer than the shipped copy (the extension was updated since) only takes space.
    if (local && local.source === 'bundled' && local.own) {
      await removeKeys([META_KEY, INDEX_KEY, ...local.own.index.companies.map((c) => LIST_PREFIX + c.slug)]);
    }
    let remote;
    try {
      remote = await download(`${base}/${VERSION_FILE}`, validateVersion, { maxBytes: MAX_VERSION_BYTES });
    } catch (err) {
      log(`company data: could not check for newer lists (${err.message})`);
      return { ok: false, updated: false, error: err.message };
    }
    if (local && !newer(remote.generatedAt, local.generatedAt)) return { ok: true, updated: false, generatedAt: local.generatedAt };
    let set;
    try {
      set = await download(`${base}/${BUNDLE_FILE}`, validateBundle, { maxBytes: MAX_BUNDLE_BYTES, timeoutMs: 60000 });
    } catch (err) {
      log(`company data: could not download the newer lists (${err.message})`);
      return { ok: false, updated: false, error: err.message };
    }
    // GitHub's cache may serve an older companies.json for a few minutes after version.json moved.
    if (local && !newer(set.generatedAt, local.generatedAt)) return { ok: true, updated: false, generatedAt: local.generatedAt };
    const previous = local && local.source === 'downloaded' ? local.own.index : null;
    const items = { [INDEX_KEY]: set.index, [META_KEY]: { generatedAt: set.generatedAt, count: set.index.companies.length, at: now() } };
    for (const [slug, file] of Object.entries(set.lists)) items[LIST_PREFIX + slug] = file;
    try {
      // One write, so the date is never saved without its lists.
      await storage.set(items);
    } catch (err) {
      log(`company data: could not save the newer lists (${err.message})`);
      return { ok: false, updated: false, error: err.message };
    }
    const gone = previous ? previous.companies.filter((c) => !(c.slug in set.lists)).map((c) => LIST_PREFIX + c.slug) : [];
    await removeKeys([...gone, OLD_CACHE_KEY]);
    return { ok: true, updated: true, generatedAt: set.generatedAt };
  }

  let checking = null;

  return {
    async companies() {
      const local = await active();
      return local ? { ok: true, data: local.index, generatedAt: local.generatedAt } : { ok: false, error: 'Could not load the company lists.' };
    },
    async company(slug) {
      if (!SLUG.test(String(slug))) return { ok: false, error: 'Unknown company.' };
      const local = await active();
      if (local && local.source === 'downloaded') {
        try {
          const got = await storage.get([LIST_PREFIX + slug]);
          const data = got && validateCompany(got[LIST_PREFIX + slug], slug);
          if (data) return { ok: true, data };
        } catch {
          // the shipped copy below
        }
      }
      if (seedBase) {
        try {
          return { ok: true, data: await download(`${seedBase}/${slug}.json`, (raw) => validateCompany(raw, slug)) };
        } catch (err) {
          log(`company data (bundled copy): ${err.message}`);
        }
      }
      return { ok: false, error: "Could not load this company's list." };
    },
    // One check at a time: a call while one runs gets the same answer.
    checkForUpdate() {
      checking ||= update().finally(() => {
        checking = null;
      });
      return checking;
    },
  };
}
