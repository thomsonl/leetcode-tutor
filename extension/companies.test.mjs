import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.chrome = { storage: { local: { get: async () => ({}) } }, runtime: {} };
const { sortProblems, visibleCompanies, filledTicks, initials, tileHue, displayName, FEATURED, hasIcon } = await import('./companies.js');
const { LEETCODE_ICONS } = await import('./shared/company-leetcode-icons.js');
const { OFFICIAL_ICONS } = await import('./shared/company-official-icons.js');
const { COMPANY_ICONS } = await import('./shared/company-icon-map.js');
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));

const p = (id, difficulty, frequency) => ({ id, slug: `p${id}`, title: `P${id}`, difficulty, frequency });
const ids = (list) => list.map((x) => x.id);

test('frequency sort puts the most asked first, then the easier, then the lower number', () => {
  const list = [p(5, 'H', 50), p(3, 'M', 50), p(9, 'E', 50), p(2, 'E', 50), p(7, 'E', 90)];
  assert.deepEqual(ids(sortProblems(list, 'frequency', 'desc')), [7, 2, 9, 3, 5]);
});

test('frequency ascending flips only the primary order, ties stay easiest then lowest number', () => {
  const list = [p(5, 'H', 50), p(3, 'M', 50), p(9, 'E', 50), p(2, 'E', 50), p(7, 'E', 90)];
  assert.deepEqual(ids(sortProblems(list, 'frequency', 'asc')), [2, 9, 3, 5, 7]);
});

test('difficulty sort goes easy to hard, then most asked, then lower number', () => {
  const list = [p(5, 'H', 50), p(3, 'M', 50), p(9, 'E', 40), p(2, 'E', 40), p(7, 'E', 90), p(4, 'M', 80)];
  assert.deepEqual(ids(sortProblems(list, 'difficulty', 'asc')), [7, 2, 9, 4, 3, 5]);
});

test('difficulty descending puts hard first and keeps the tie breaks', () => {
  const list = [p(5, 'H', 50), p(3, 'M', 50), p(9, 'E', 40), p(2, 'E', 40), p(8, 'H', 70)];
  assert.deepEqual(ids(sortProblems(list, 'difficulty', 'desc')), [8, 5, 3, 2, 9]);
});

test('sorting does not change the list it was given', () => {
  const list = [p(2, 'E', 1), p(1, 'E', 9)];
  sortProblems(list, 'frequency', 'desc');
  assert.deepEqual(ids(list), [2, 1]);
});

test('the grid starts with the featured companies that exist and have a logo, in order, then the rest by problem count, and Meta under its own name', () => {
  const companies = [{ slug: 'amazon', name: 'Amazon', count: 5 }, { slug: 'facebook', name: 'Facebook', count: 5 }, { slug: 'zzz', name: 'Zzz', count: 1 }, { slug: 'google', name: 'Google', count: 9 }];
  const { list, more } = visibleCompanies(companies, '');
  // The featured ones in order; zzz has no logo, so the first view leaves it out.
  assert.deepEqual(list.map((c) => c.slug), ['google', 'facebook', 'amazon']);
  assert.equal(more, 0);
  assert.equal(displayName(companies[1]), 'Meta');
  assert.ok(FEATURED.indexOf('google') < FEATURED.indexOf('facebook'));
});

test('search matches any company, by shown name, real name or slug, best matches first', () => {
  const companies = [{ slug: 'facebook', name: 'Facebook', count: 5 }, { slug: 'metabase', name: 'Metabase', count: 2 }, { slug: 'a-meta', name: 'A Meta', count: 1 }];
  assert.deepEqual(visibleCompanies(companies, 'meta').list.map((c) => c.slug), ['facebook', 'metabase', 'a-meta']);
  assert.deepEqual(visibleCompanies(companies, 'face').list.map((c) => c.slug), ['facebook']);
  assert.deepEqual(visibleCompanies(companies, 'nothing').list, []);
});

test('a broad search is capped and says how many more match', () => {
  const companies = Array.from({ length: 80 }, (_, i) => ({ slug: `co-${i}`, name: `Co ${i}`, count: 1 }));
  const { list, more } = visibleCompanies(companies, 'co');
  assert.equal(list.length, 48);
  assert.equal(more, 32);
});

test('the first view lists only companies with a logo, but a search still finds the others', () => {
  const companies = [{ slug: 'google', name: 'Google', count: 3 }, { slug: 'no-logo-co', name: 'No Logo Co', count: 9 }];
  assert.equal(hasIcon('google'), true);
  assert.equal(hasIcon('no-logo-co'), false);
  assert.deepEqual(visibleCompanies(companies, '').list.map((c) => c.slug), ['google']);
  assert.deepEqual(visibleCompanies(companies, 'no logo').list.map((c) => c.slug), ['no-logo-co']);
});

test('every logo the maps promise is a real PNG or SVG file on disk', () => {
  const check = (dir, slugs, ext) => {
    for (const slug of slugs) {
      const file = path.join(here, 'company-icons', dir, `${slug}.${ext}`);
      assert.ok(fs.existsSync(file), `missing ${path.relative(here, file)}`);
      const head = fs.readFileSync(file).subarray(0, 8);
      assert.ok(ext === 'png' ? head[0] === 0x89 && head.toString('ascii', 1, 4) === 'PNG' : head.toString('utf8').includes('<'), `${slug} is not a valid ${ext}`);
    }
  };
  check('leetcode', LEETCODE_ICONS, 'png');
  check('official', Object.keys(OFFICIAL_ICONS), 'png');
  check('.', Object.keys(COMPANY_ICONS), 'svg');
});

test('a company with no problems is never listed, in the grid or in a search', () => {
  const companies = [{ slug: 'google', name: 'Google', count: 3 }, { slug: 'empty-co', name: 'Empty Co', count: 0 }];
  assert.deepEqual(visibleCompanies(companies, '').list.map((c) => c.slug), ['google']);
  assert.deepEqual(visibleCompanies(companies, 'empty').list, []);
});

test('ticks, initials and hues', () => {
  assert.equal(filledTicks(100), 10);
  assert.equal(filledTicks(0.4), 1);
  assert.equal(filledTicks(55), 6);
  assert.equal(initials('Goldman Sachs'), 'GS');
  assert.equal(initials('Google'), 'GO');
  assert.equal(initials('!!'), '?');
  // A leading acronym is the company's own short name, whatever follows it.
  assert.equal(initials('DXC Technology'), 'DXC');
  assert.equal(initials('IBM'), 'IBM');
  assert.equal(initials('TCS'), 'TCS');
  assert.equal(initials('SAP Labs'), 'SAP');
  assert.equal(initials('EY'), 'EY');
  assert.equal(initials('BNY Mellon'), 'BNY');
  // Mixed case, or too long for a tile, keeps the usual rule.
  assert.equal(initials('PwC'), 'PW');
  assert.equal(initials('JPMorgan Chase'), 'JC');
  assert.equal(initials('EPAM Systems'), 'ES');
  assert.equal(initials('A Company'), 'AC');
  assert.equal(tileHue('google'), tileHue('google'));
  assert.ok(tileHue('google') >= 0 && tileHue('google') < 360);
});
