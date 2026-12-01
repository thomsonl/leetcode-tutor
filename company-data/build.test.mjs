import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build, toRow, writeFiles, parseArgs } from './build.mjs';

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

test('build writes an index and one file per company with data, skipping bad slugs', async () => {
  const { files, failures } = await build(opts, { fetchImpl: stubFetch(routes) });
  assert.equal(failures, 0);
  assert.deepEqual([...files.keys()].sort(), ['acme.json', 'google.json', 'index.json']);
  assert.deepEqual(files.get('google.json').timeframes.all[1], [2, 'add-two-numbers', 'ADD-TWO-NUMBERS', 'M', 77.3]);
  assert.deepEqual(files.get('index.json').companies.map((c) => [c.slug, c.count]), [['acme', 1], ['google', 2]]);
  assert.equal(files.get('index.json').source, 'leetbot.org');
});

test('build keeps the old timestamp when nothing changed', async () => {
  const first = await build(opts, { fetchImpl: stubFetch(routes) });
  const previous = { ...first.files.get('index.json'), generatedAt: '2020-01-01T00:00:00.000Z' };
  const second = await build(opts, { fetchImpl: stubFetch(routes), previousIndex: previous });
  assert.equal(second.files.get('index.json').generatedAt, '2020-01-01T00:00:00.000Z');
});

test('build refuses to write anything when too many companies fail', async () => {
  await assert.rejects(build(opts, { fetchImpl: stubFetch(routes, { failFor: ['/companies/google/'] }) }), /failed, writing nothing/);
});

test('build fails when the source lists nothing', async () => {
  await assert.rejects(build(opts, { fetchImpl: stubFetch({ '/companies': { companies: [] } }) }), /no companies/);
});

test('writeFiles removes files of companies that are gone and leaves other files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-'));
  fs.writeFileSync(path.join(dir, 'old.json'), '{}');
  fs.writeFileSync(path.join(dir, 'README.md'), 'keep');
  const { files } = await build(opts, { fetchImpl: stubFetch(routes) });
  writeFiles(dir, files);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['README.md', 'acme.json', 'google.json', 'index.json']);
  fs.rmSync(dir, { recursive: true });
});

test('parseArgs needs --out and rejects unknown options', () => {
  assert.throws(() => parseArgs([]), /--out/);
  assert.throws(() => parseArgs(['--out=x', '--nope']), /unknown/);
  assert.deepEqual(parseArgs(['--out=x', '--timeframes=all,six-months']).timeframes, ['all', 'six-months']);
});
