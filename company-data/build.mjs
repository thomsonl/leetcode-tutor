#!/usr/bin/env node
// company-data/build.mjs - builds the daily snapshot of company problem lists.
//
// Reads a public company-list API (once a day, one request per company with
// data) and writes small static JSON files the extension fetches, so users
// never call that API themselves and the lists update without a release.
//
//   node company-data/build.mjs --out DIR [--timeframes all,six-months] [--delay 300] [--limit N] [--base URL]
//
// Output in DIR (schema 1, see extension/shared/company-data.js):
//   index.json        { schema, generatedAt, companies: [{ slug, name, count }] }
//   <slug>.json       { schema, slug, name, timeframes: { all: [[id, slug, title, "E|M|H", frequency], ...] } }
//
// Company files carry no timestamp, and index.json keeps its old generatedAt
// when nothing changed, so a run with no new data produces no diff and no commit.
// A run that fails too often writes nothing at all, never a partial snapshot.
//
// Be gentle with the source: it is one person's service. The default delay
// between requests is 300 ms.

import fs from 'node:fs';
import path from 'node:path';
import { mergeDuplicates } from './merge.mjs';

export const SCHEMA = 1;
const DIFF = { Easy: 'E', Medium: 'M', Hard: 'H' };
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;
const PROBLEM_URL = /^https:\/\/leetcode\.com\/problems\/([a-z0-9-]+)\/?$/;

export function parseArgs(argv) {
  const o = { out: null, timeframes: ['all'], delay: 300, limit: Infinity, base: 'https://leetbot.org/api' };
  // Each option is --name=value or --name value (the workflow uses the second).
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    let [k, v] = a.startsWith('--') ? a.slice(2).split('=') : [];
    if (!['out', 'timeframes', 'delay', 'limit', 'base'].includes(k)) throw new Error(`unknown option ${a}`);
    if (v === undefined && i + 1 < argv.length && !argv[i + 1].startsWith('--')) v = argv[++i];
    if (v === undefined) throw new Error(`--${k} needs a value`);
    if (k === 'out') o.out = v;
    else if (k === 'timeframes') o.timeframes = v.split(',').filter(Boolean);
    else if (k === 'delay') o.delay = Number(v);
    else if (k === 'limit') o.limit = Number(v);
    else if (k === 'base') o.base = v.replace(/\/$/, '');
  }
  if (!o.out) throw new Error('--out DIR is required');
  return o;
}

// One API problem as a compact row, or null when it is not a normal row.
export function toRow(p) {
  if (!p || !Number.isInteger(p.id) || p.id < 1) return null;
  const m = PROBLEM_URL.exec(String(p.url || ''));
  const diff = DIFF[p.difficulty];
  const freq = Number(p.frequency);
  if (!m || !diff || typeof p.title !== 'string' || !p.title || p.title.length > 200 || !(freq >= 0 && freq <= 100)) return null;
  return [p.id, m[1], p.title, diff, Math.round(freq * 10) / 10];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { 'User-Agent': 'myleet-company-data/1 (daily snapshot for the MyLeet extension)' } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const body = await res.json();
  if (!body || body.success !== true) throw new Error(`${url} did not succeed`);
  return body.data;
}

// Returns { index, files: Map(name -> object) } without touching the disk.
export async function build(opts, { fetchImpl = fetch, log = () => {}, previousIndex = null } = {}) {
  const list = await getJson(`${opts.base}/companies`, fetchImpl);
  const wanted = (list.companies || []).filter((c) => c && c.hasData && SLUG.test(c.slug)).slice(0, opts.limit);
  if (!wanted.length) throw new Error('the source lists no companies with data');
  const files = new Map();
  const companies = [];
  let failures = 0;
  for (const c of wanted) {
    try {
      const timeframes = {};
      for (const tf of opts.timeframes) {
        const data = await getJson(`${opts.base}/companies/${c.slug}/timeframes/${tf}/problems`, fetchImpl);
        const rows = (data.problems || []).map(toRow).filter(Boolean);
        if (rows.length) timeframes[tf] = rows;
        await sleep(opts.delay);
      }
      const first = Object.values(timeframes)[0];
      if (!first) continue;
      files.set(`${c.slug}.json`, { schema: SCHEMA, slug: c.slug, name: String(c.name).slice(0, 80), timeframes });
      companies.push({ slug: c.slug, name: String(c.name).slice(0, 80), count: (timeframes.all || first).length });
    } catch (err) {
      failures += 1;
      log(`skipped ${c.slug}: ${err.message}`);
    }
  }
  if (failures > wanted.length * 0.05) throw new Error(`${failures} of ${wanted.length} companies failed, writing nothing`);
  // One company the source lists twice becomes one entry (see merge.mjs).
  const { companies: unique, merged } = mergeDuplicates([...files.values()]);
  for (const [keep, folded] of merged) {
    log(`merged ${folded} into ${keep}`);
    files.delete(`${folded}.json`);
    files.set(`${keep}.json`, unique.find((c) => c.slug === keep));
  }
  companies.length = 0;
  for (const c of unique) companies.push({ slug: c.slug, name: c.name, count: (c.timeframes.all || Object.values(c.timeframes)[0]).length });
  companies.sort((a, b) => a.slug.localeCompare(b.slug));
  const body = { schema: SCHEMA, companies };
  files.set('index.json', { ...body, generatedAt: new Date().toISOString() });
  // Nothing changed since the last snapshot: keep its timestamp so git sees no diff.
  if (previousIndex && JSON.stringify({ ...previousIndex, generatedAt: undefined }) === JSON.stringify({ ...body, generatedAt: undefined })) {
    files.set('index.json', previousIndex);
  }
  return { files, failures };
}

export function writeFiles(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  const keep = new Set(files.keys());
  for (const name of fs.readdirSync(dir)) if (name.endsWith('.json') && !keep.has(name)) fs.rmSync(path.join(dir, name));
  for (const [name, obj] of files) fs.writeFileSync(path.join(dir, name), `${JSON.stringify(obj)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseArgs(process.argv.slice(2));
  let previousIndex = null;
  try {
    previousIndex = JSON.parse(fs.readFileSync(path.join(opts.out, 'index.json'), 'utf8'));
  } catch {
    // first run
  }
  const { files, failures } = await build(opts, { log: (m) => console.error(m), previousIndex });
  writeFiles(opts.out, files);
  console.log(`wrote ${files.size} files (${failures} skipped)`);
}
