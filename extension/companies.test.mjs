import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.chrome = { storage: { local: { get: async () => ({}) } }, runtime: {} };
const { sortProblems, visibleCompanies, filledTicks, initials, tileHue, displayName, FEATURED } = await import('./companies.js');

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

test('the grid starts with the featured companies that exist, in order, then the rest by problem count, and Meta under its own name', () => {
  const companies = [{ slug: 'amazon', name: 'Amazon', count: 5 }, { slug: 'facebook', name: 'Facebook', count: 5 }, { slug: 'zzz', name: 'Zzz', count: 1 }, { slug: 'google', name: 'Google', count: 9 }];
  const { list, more } = visibleCompanies(companies, '');
  // The featured ones in order, then the rest by problem count.
  assert.deepEqual(list.map((c) => c.slug), ['google', 'facebook', 'amazon', 'zzz']);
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
  assert.equal(tileHue('google'), tileHue('google'));
  assert.ok(tileHue('google') >= 0 && tileHue('google') < 360);
});
