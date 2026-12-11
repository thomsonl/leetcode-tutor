import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build, toRow, writeFiles, readPrevious, parseArgs } from './build.mjs';

const problem = (id, slug, difficulty = 'Easy', frequency = 50) => ({ id, url: `https://leetcode.com/problems/${slug}`, title: slug.toUpperCase(), difficulty, acceptance: 50, frequency });

function stubFetch(routes, { failFor = [] } = {}) {
  return async (url) => {
    const bad = failFor.find((f) => url.includes(f));
    if (bad) return { ok: false, status: 500, json: async () => ({}) };
    const key = Object.keys(routes).find((k) => url.endsWith(k));
    if (!key) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ success: true, data: routes[key] }) };
  };
}

const routes = {
  '/companies': { companies: [{ slug: 'google', name: 'Google', hasData: true }, { slug: 'nodata', name: 'No Data', hasData: false }, { slug: 'Bad Slug', name: 'Bad', hasData: true }, { slug: 'acme', name: 'Acme', hasData: true }] },
  '/companies/google/timeframes/all/problems': { problems: [problem(1, 'two-sum', 'Easy', 100), problem(2, 'add-two-numbers', 'Medium', 77.25)] },
  '/companies/acme/timeframes/all/problems': { problems: [problem(3, 'x', 'Hard', 10)] },
};
const opts = { base: 'http://x/api', timeframes: ['all'], delay: 0, limit: Infinity };

test('toRow keeps good rows compact and rejects bad ones', () => {
  assert.deepEqual(toRow(problem(1, 'two-sum', 'Easy', 99.96)), [1, 'two-sum', 'TWO-SUM', 'E', 100]);
  assert.equal(toRow({ ...problem(1, 'a'), url: 'https://evil.example/problems/a' }), null);
  assert.equal(toRow({ ...problem(1, 'a'), difficulty: 'Wild' }), null);
  assert.equal(toRow({ ...problem(1, 'a'), frequency: 101 }), null);
  assert.equal(toRow({ ...problem(0, 'a') }), null);
});

test('build writes an index, one file per company with data, version.json and companies.json, skipping bad slugs', async () => {
  const { files, failures } = await build(opts, { fetchImpl: stubFetch(routes) });
  assert.equal(failures, 0);
  assert.deepEqual([...files.keys()].sort(), ['acme.json', 'companies.json', 'google.json', 'index.json', 'version.json']);
  assert.deepEqual(files.get('google.json').timeframes.all[1], [2, 'add-two-numbers', 'ADD-TWO-NUMBERS', 'M', 77.3]);
  assert.deepEqual(files.get('index.json').companies.map((c) => [c.slug, c.count]), [['acme', 1], ['google', 2]]);
  const bundle = files.get('companies.json');
  const { generatedAt } = files.get('version.json');
  assert.ok(Number.isFinite(Date.parse(generatedAt)));
  assert.equal(bundle.generatedAt, generatedAt);
  assert.equal(files.get('index.json').generatedAt, generatedAt);
  assert.deepEqual(bundle.companies, files.get('index.json').companies);
  assert.deepEqual(bundle.lists.google, { timeframes: files.get('google.json').timeframes });
});

test('the extension accepts what the build writes', async () => {
  const { validateBundle, validateVersion, validateIndex } = await import('../extension/shared/company-data.js');
  const { files } = await build(opts, { fetchImpl: stubFetch(routes) });
  assert.ok(validateVersion(files.get('version.json')));
  assert.ok(validateIndex(files.get('index.json')));
  assert.deepEqual(Object.keys(validateBundle(files.get('companies.json')).lists), ['acme', 'google']);
});

test('build keeps the old date when nothing changed, and moves it when only a list changed', async () => {
  const first = await build(opts, { fetchImpl: stubFetch(routes) });
  const previousBundle = { ...first.files.get('companies.json'), generatedAt: '2020-01-01T00:00:00.000Z' };
  const second = await build(opts, { fetchImpl: stubFetch(routes), previousBundle });
  for (const name of ['companies.json', 'version.json', 'index.json']) assert.equal(second.files.get(name).generatedAt, '2020-01-01T00:00:00.000Z', name);
  // Same companies and counts, one frequency different: the index alone would not show it.
  const changed = { ...routes, '/companies/acme/timeframes/all/problems': { problems: [problem(3, 'x', 'Hard', 11)] } };
  const third = await build(opts, { fetchImpl: stubFetch(changed), previousBundle });
  assert.notEqual(third.files.get('version.json').generatedAt, '2020-01-01T00:00:00.000Z');
});

test('build refuses to write anything when too many companies fail', async () => {
  await assert.rejects(build(opts, { fetchImpl: stubFetch(routes, { failFor: ['/companies/google/'] }) }), /failed, writing nothing/);
});

test('build fails when the source lists nothing', async () => {
  await assert.rejects(build(opts, { fetchImpl: stubFetch({ '/companies': { companies: [] } }) }), /no companies/);
});

test('readPrevious puts an older snapshot (no companies.json) back together, so an unchanged build keeps its date', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-'));
  const { files } = await build(opts, { fetchImpl: stubFetch(routes) });
  for (const name of ['companies.json', 'version.json']) files.delete(name);
  files.set('index.json', { ...files.get('index.json'), generatedAt: '2020-01-01T00:00:00.000Z' });
  writeFiles(dir, files);
  const previousBundle = readPrevious(dir);
  const again = await build(opts, { fetchImpl: stubFetch(routes), previousBundle });
  assert.equal(again.files.get('version.json').generatedAt, '2020-01-01T00:00:00.000Z');
  fs.rmSync(dir, { recursive: true });
  assert.equal(readPrevious(dir), null);
});

test('writeFiles removes files of companies that are gone and leaves other files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-'));
  fs.writeFileSync(path.join(dir, 'old.json'), '{}');
  fs.writeFileSync(path.join(dir, 'README.md'), 'keep');
  const { files } = await build(opts, { fetchImpl: stubFetch(routes) });
  writeFiles(dir, files);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['README.md', 'acme.json', 'companies.json', 'google.json', 'index.json', 'version.json']);
  fs.rmSync(dir, { recursive: true });
});

test('parseArgs needs --out and rejects unknown options', () => {
  assert.throws(() => parseArgs([]), /--out/);
  assert.throws(() => parseArgs(['--out=x', '--nope']), /unknown/);
  assert.deepEqual(parseArgs(['--out=x', '--timeframes=all,six-months']).timeframes, ['all', 'six-months']);
  // The workflow's own form (.github/workflows/company-data.yml), which the first run rejected.
  assert.equal(parseArgs(['--out', 'out']).out, 'out');
  assert.deepEqual(parseArgs(['--out', 'o', '--limit', '3']), { ...parseArgs(['--out=o', '--limit=3']) });
  assert.throws(() => parseArgs(['--out']), /needs a value/);
});

import { mergeDuplicates } from './merge.mjs';

const co = (slug, name, ids, tf = 'all') => ({ slug, name, timeframes: { [tf]: ids.map(([id, f]) => [id, `p${id}`, `P${id}`, 'E', f]) } });

test('mergeDuplicates folds a company listed twice under names that differ only in punctuation', () => {
  const { companies, merged } = mergeDuplicates([co('at-t', 'At T', [[1, 10], [2, 20]]), co('att', 'AT&T', [[2, 50], [3, 30], [4, 5], [5, 5], [6, 5], [7, 5]]), co('google', 'Google', [[1, 99]])]);
  assert.deepEqual(companies.map((c) => c.slug).sort(), ['att', 'google']);
  assert.deepEqual(merged, [['att', 'at-t']]);
  const att = companies.find((c) => c.slug === 'att');
  assert.equal(att.name, 'AT&T', 'the better known name stays');
  assert.equal(att.timeframes.all.length, 7, 'the problems of both, once each');
  assert.equal(att.timeframes.all.find((r) => r[0] === 2)[4], 50, 'the higher frequency wins');
});

test('mergeDuplicates keeps the name with its punctuation when both have the same number of problems', () => {
  const { companies } = mergeDuplicates([co('billcom', 'Billcom', [[1, 1]]), co('bill-com', 'Bill.com', [[1, 1]])]);
  assert.equal(companies.length, 1);
  assert.equal(companies[0].name, 'Bill.com');
});

test('mergeDuplicates folds the listed aliases and leaves companies that only share a start apart', () => {
  const { companies, merged } = mergeDuplicates([
    co('palantir', 'Palantir', [[1, 1], [2, 2]]),
    co('palantir-technologies', 'Palantir Technologies', [[2, 5], [3, 3]]),
    co('attentive', 'Attentive', [[1, 1]]),
    co('attentive-ai', 'Attentive AI', [[2, 1]]),
    co('snap', 'Snap', [[1, 1]]),
    co('snapdeal', 'Snapdeal', [[1, 1]]),
  ]);
  assert.deepEqual(merged, [['palantir', 'palantir-technologies']]);
  assert.deepEqual(companies.map((c) => c.slug).sort(), ['attentive', 'attentive-ai', 'palantir', 'snap', 'snapdeal']);
  assert.equal(companies.find((c) => c.slug === 'palantir').timeframes.all.length, 3);
});

test('mergeDuplicates spells the names the source writes in lower case the way the companies do', () => {
  const { companies } = mergeDuplicates([co('tcs', 'tcs', [[1, 1]]), co('carwale', 'carwale', [[1, 1]]), co('athenahealth', 'athenahealth', [[1, 1]]), co('google', 'Google', [[1, 1]])]);
  assert.deepEqual(companies.map((c) => c.name), ['TCS', 'CarWale', 'athenahealth', 'Google']);
});

test('mergeDuplicates fixes names the source misspells or capitalizes oddly, keeping their slugs', () => {
  const { companies } = mergeDuplicates([co('dassault-sysetmes', 'Dassault Sysètmes', [[1, 1]]), co('pwc', 'Pwc', [[1, 1]]), co('heb', 'Heb', [[1, 1]]), co('exl', 'Exl', [[1, 1]]), co('dxc', 'Dxc', [[1, 1]])]);
  assert.deepEqual(companies.map((c) => [c.slug, c.name]), [['dassault-sysetmes', 'Dassault Systèmes'], ['pwc', 'PwC'], ['heb', 'H-E-B'], ['exl', 'EXL'], ['dxc', 'DXC Technology']]);
});
