#!/usr/bin/env node
// company-data/fetch-icons.mjs - finds each company's own icon on the open web
// for the Companies tab, at a size that is never enlarged.
//
//   node company-data/fetch-icons.mjs --companies=FILE --out=DIR --cache=FILE [--limit=N] [--only=a,b] [--concurrency=4]
//
// FILE is leetbot's /api/companies answer. For each company with problems:
//   1. its website comes from Wikidata (official website, P856), checked
//      against the page itself (the page title or site name must carry the
//      company's name, so a wrong match is dropped, never used);
//   2. the best icon the site offers is chosen: a vector icon, else the
//      largest of its linked, apple-touch and web-manifest icons;
//   3. the image must be roughly square and, if it is a bitmap, at least 112 px
//      on each side (twice the 56 px it is shown at), otherwise it is rejected.
//      Nothing is ever scaled up. Vectors are drawn at 256 px (not an
//      enlargement), bitmaps larger than 128 px are scaled down to 128.
// Polite by design: one request per second to Wikidata, a pause between
// requests to the same site, robots.txt honoured, a plain client name.
// Results are cached (resumable). Companies with no good icon are simply left
// out and keep their other logo or the letter tile.
//
// Writes DIR/<slug>.png, DIR/SOURCES.md and extension/shared/company-official-icons.js.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UA = 'MyLeetIconFetcher/1.0 (company icon lookup for a LeetCode study tool)';
const MIN_BITMAP = 112;
const MAX_BYTES = 2_000_000;
const here = path.dirname(fileURLToPath(import.meta.url));
const MAP_FILE = path.join(here, '..', 'extension', 'shared', 'company-official-icons.js');

// Sites that Wikidata does not give or gets wrong, for the companies shown first.
export const SITE_OVERRIDES = {
  google: 'https://www.google.com', facebook: 'https://about.meta.com', amazon: 'https://www.amazon.com', apple: 'https://www.apple.com',
  microsoft: 'https://www.microsoft.com', netflix: 'https://www.netflix.com', bloomberg: 'https://www.bloomberg.com', uber: 'https://www.uber.com',
  adobe: 'https://www.adobe.com', oracle: 'https://www.oracle.com', linkedin: 'https://www.linkedin.com', tiktok: 'https://www.tiktok.com',
  airbnb: 'https://www.airbnb.com', salesforce: 'https://www.salesforce.com', 'goldman-sachs': 'https://www.goldmansachs.com', nvidia: 'https://www.nvidia.com',
  stripe: 'https://stripe.com', databricks: 'https://www.databricks.com', tesla: 'https://www.tesla.com', snapchat: 'https://www.snapchat.com',
  pinterest: 'https://www.pinterest.com', doordash: 'https://www.doordash.com', paypal: 'https://www.paypal.com', atlassian: 'https://www.atlassian.com',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s).toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

// ---- politeness ------------------------------------------------------------

const nextAt = new Map();
async function pace(host, gapMs) {
  const now = Date.now();
  const at = Math.max(now, nextAt.get(host) || 0);
  nextAt.set(host, at + gapMs);
  if (at > now) await sleep(at - now);
}

async function request(url, { gap = 1500, max = MAX_BYTES, accept = '*/*' } = {}) {
  const u = new URL(url);
  await pace(u.host, gap);
  let res;
  for (let attempt = 0; ; attempt += 1) {
    res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    // Asked to slow down: wait as long as the site says (or a while), then try again, a few times.
    if ((res.status === 429 || res.status === 503) && attempt < 3) {
      const wait = Math.min(60, Number(res.headers.get('retry-after')) || 10 * (attempt + 1));
      nextAt.set(u.host, Date.now() + wait * 1000);
      await sleep(wait * 1000);
      continue;
    }
    break;
  }
  if (!res.ok) throw new Error(`${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > max) throw new Error('too large');
  return { buf, type: String(res.headers.get('content-type') || ''), url: res.url };
}

const robotsCache = new Map();
// robots.txt rules for "*": { allow: [...], disallow: [...] } as patterns.
async function robotsFor(origin) {
  if (!robotsCache.has(origin)) {
    robotsCache.set(origin, (async () => {
      const rules = { allow: [], disallow: [] };
      try {
        const r = await request(`${origin}/robots.txt`, { gap: 500, max: 200_000 });
        let applies = false;
        let seenAgent = false;
        for (const raw of r.buf.toString('utf8').split(/\r?\n/)) {
          const line = raw.replace(/#.*/, '').trim();
          if (!line) continue;
          const [k, ...rest] = line.split(':');
          const v = rest.join(':').trim();
          if (/^user-agent$/i.test(k)) {
            if (!seenAgent) applies = false;
            seenAgent = true;
            if (v === '*') applies = true;
          } else {
            seenAgent = false;
            if (applies && /^disallow$/i.test(k) && v) rules.disallow.push(v);
            if (applies && /^allow$/i.test(k) && v) rules.allow.push(v);
          }
        }
      } catch {
        // no robots.txt (or unreachable): nothing is disallowed
      }
      return rules;
    })());
  }
  return robotsCache.get(origin);
}

// A robots pattern: "*" matches anything, a trailing "$" ends the address.
function patternToRegExp(pattern) {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern).split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

async function allowedByRobots(url) {
  const u = new URL(url);
  const rules = await robotsFor(u.origin);
  const target = u.pathname + u.search;
  // The longest matching rule wins; an allow beats a disallow of the same length.
  const longest = (list) => list.filter((p) => patternToRegExp(p).test(target)).reduce((n, p) => Math.max(n, p.length), -1);
  return longest(rules.allow) >= longest(rules.disallow);
}

// ---- Wikidata --------------------------------------------------------------

async function wikidata(params) {
  const q = new URLSearchParams({ format: 'json', origin: '*', ...params });
  const r = await request(`https://www.wikidata.org/w/api.php?${q}`, { gap: 1500, accept: 'application/json' });
  return JSON.parse(r.buf.toString('utf8'));
}

async function websitesFor(name) {
  const found = await wikidata({ action: 'wbsearchentities', search: name, language: 'en', type: 'item', limit: '5' });
  const ids = (found.search || []).map((e) => e.id);
  if (!ids.length) return [];
  const ents = await wikidata({ action: 'wbgetentities', ids: ids.join('|'), props: 'claims|labels', languages: 'en' });
  const out = [];
  for (const id of ids) {
    const claims = ents.entities?.[id]?.claims || {};
    for (const c of claims.P856 || []) {
      const v = c.mainsnak?.datavalue?.value;
      if (typeof v === 'string' && /^https?:\/\//.test(v)) out.push({ site: v, label: ents.entities[id].labels?.en?.value || '' });
    }
  }
  return out;
}

// ---- pages and icons -------------------------------------------------------

// The page is the right company when its title or site name carries the company's name.
export function pageMatches(html, name, host) {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || '';
  const site = (/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)/i.exec(html) || [])[1] || '';
  const hay = norm(`${title} ${site}`);
  const n = norm(name).replace(/(inc|corp|corporation|ltd|llc|limited|company|co|technologies|technology|group|holdings)$/, '') || norm(name);
  const first = norm(name.split(/[\s,.-]+/)[0]);
  const label = norm(host.replace(/^www\./, '').split('.')[0]);
  return (n.length >= 3 && hay.includes(n)) || (first.length >= 4 && hay.includes(first)) || (n.length >= 3 && (label === n || label === first));
}

function sizeOf(attr) {
  const m = /(\d+)x(\d+)/i.exec(attr || '');
  return m ? Number(m[1]) : 0;
}

// Icon addresses worth trying, best first: vectors, then big bitmaps.
export function iconCandidates(html, base, manifestIcons = []) {
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const items = [];
  for (const l of links) {
    const rel = (/rel=["']([^"']+)["']/i.exec(l) || [])[1] || '';
    const href = (/href=["']([^"']+)["']/i.exec(l) || [])[1];
    if (!href || !/icon/i.test(rel)) continue;
    let url;
    try {
      url = new URL(href, base).href;
    } catch {
      continue;
    }
    const type = (/type=["']([^"']+)["']/i.exec(l) || [])[1] || '';
    const isSvg = /svg/i.test(type) || /\.svg(\?|$)/i.test(url);
    items.push({ url, size: isSvg ? 10000 : sizeOf((/sizes=["']([^"']+)["']/i.exec(l) || [])[1]) || (/apple-touch/i.test(rel) ? 180 : 0), svg: isSvg });
  }
  for (const m of manifestIcons) items.push(m);
  items.push({ url: new URL('/favicon.ico', base).href, size: 1, svg: false });
  const seen = new Set();
  return items.sort((a, b) => b.size - a.size).filter((i) => (seen.has(i.url) ? false : seen.add(i.url)));
}

async function manifestIcons(html, base) {
  const href = (/<link[^>]+rel=["']manifest["'][^>]*href=["']([^"']+)["']/i.exec(html) || [])[1];
  if (!href) return [];
  try {
    const url = new URL(href, base).href;
    if (!(await allowedByRobots(url))) return [];
    const r = await request(url, { max: 300_000, accept: 'application/json' });
    const j = JSON.parse(r.buf.toString('utf8'));
    return (j.icons || []).map((i) => ({ url: new URL(i.src, url).href, size: sizeOf(i.sizes) || 0, svg: /svg/i.test(i.type || '') || /\.svg(\?|$)/i.test(i.src) })).filter((i) => i.url);
  } catch {
    return [];
  }
}

function kindOf(buf) {
  const head = buf.subarray(0, 16);
  if (head[0] === 0x89 && head[1] === 0x50) return 'png';
  if (head[0] === 0xff && head[1] === 0xd8) return 'jpg';
  if (head[0] === 0 && head[1] === 0 && head[2] === 1 && head[3] === 0) return 'ico';
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (/<svg[\s>]/i.test(buf.subarray(0, 2000).toString('utf8'))) return 'svg';
  return null;
}

// identify takes no limits; the rest runs with small ones so a hostile image cannot use much memory.
const magick = (args) => execFileSync('magick', args[0] === 'identify' ? args : ['-limit', 'memory', '256MiB', '-limit', 'map', '256MiB', ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000 }).toString();

// Turns the downloaded bytes into a PNG at `out`, or says why not.
function convertIcon(buf, out, tmp) {
  const kind = kindOf(buf);
  if (!kind) return { ok: false, why: 'not an image' };
  const src = path.join(tmp, `src.${kind}`);
  fs.writeFileSync(src, buf);
  let input = src;
  if (kind === 'svg') {
    const text = buf.toString('utf8');
    if (/<script|foreignObject|<image|xlink:href=["']https?:/i.test(text)) return { ok: false, why: 'svg with scripts or links' };
    const png = path.join(tmp, 'svg.png');
    try {
      execFileSync('rsvg-convert', ['-w', '256', '-h', '256', '--keep-aspect-ratio', '-o', png, src], { stdio: 'ignore', timeout: 20000 });
    } catch {
      return { ok: false, why: 'svg would not draw' };
    }
    input = png;
  } else if (kind === 'ico') {
    const frames = magick(['identify', '-format', '%w %h\n', src]).trim().split('\n').map((l) => l.split(' ').map(Number));
    const best = frames.reduce((b, f, i) => (f[0] * f[1] > frames[b][0] * frames[b][1] ? i : b), 0);
    input = `${src}[${best}]`;
  } else {
    input = `${src}[0]`;
  }
  magick([input, '-background', 'none', '-alpha', 'set', out]);
  const box = magick([out, '-alpha', 'extract', '-threshold', '1%', '-format', '%@', 'info:']).trim();
  if (/^\d+x\d+\+\d+\+\d+$/.test(box)) magick([out, '-crop', box, '+repage', out]);
  const [w, h, opaque] = magick(['identify', '-format', '%w %h %[opaque]', out]).trim().split(' ');
  const W = Number(w);
  const H = Number(h);
  if (kind !== 'svg' && Math.min(W, H) < MIN_BITMAP) return { ok: false, why: `only ${W}x${H}` };
  const ratio = W / H;
  if (ratio < 0.8 || ratio > 1.25) return { ok: false, why: `not square (${W}x${H})` };
  // Larger than 128 is scaled down, never up.
  magick([out, '-filter', 'Lanczos', '-resize', '128x128>', '-strip', out]);
  const [fw, fh] = magick(['identify', '-format', '%w %h', out]).trim().split(' ').map(Number);
  // A blank or single-colour image is not a logo.
  const colors = Number(magick([out, '-format', '%k', 'info:']));
  if (colors < 2) return { ok: false, why: 'blank' };
  return { ok: true, w: fw, h: fh, full: opaque === 'True', native: kind === 'svg' ? 'vector' : `${W}x${H}` };
}

// ---- one company -----------------------------------------------------------

async function fetchCompany(company, outDir, tmp) {
  const sites = [];
  if (SITE_OVERRIDES[company.slug]) sites.push({ site: SITE_OVERRIDES[company.slug], label: company.name });
  else {
    try {
      sites.push(...(await websitesFor(company.name)));
    } catch (err) {
      return { slug: company.slug, status: 'error', why: `wikidata: ${err.message}` };
    }
  }
  if (!sites.length) return { slug: company.slug, status: 'none', why: 'no website found' };
  const tried = new Set();
  for (const { site } of sites) {
    let origin;
    try {
      origin = new URL(site).origin;
    } catch {
      continue;
    }
    if (tried.has(origin)) continue;
    tried.add(origin);
    if (!(await allowedByRobots(origin + '/'))) continue;
    let html = '';
    let finalUrl = origin + '/';
    try {
      const r = await request(origin + '/', { accept: 'text/html', max: 1_500_000 });
      html = r.buf.toString('utf8');
      finalUrl = r.url;
    } catch {
      // A page that refuses us cannot be checked, so only a site we named ourselves is tried further.
      if (!SITE_OVERRIDES[company.slug]) continue;
    }
    const host = new URL(finalUrl).host;
    if (html && !SITE_OVERRIDES[company.slug] && !pageMatches(html, company.name, host)) continue;
    const candidates = iconCandidates(html, finalUrl, html ? await manifestIcons(html, finalUrl) : []);
    for (const extra of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) if (!html) candidates.splice(candidates.length - 1, 0, { url: new URL(extra, finalUrl).href, size: 180, svg: false });
    let lastWhy = 'no icon';
    for (const c of candidates.slice(0, 8)) {
      try {
        if (!(await allowedByRobots(c.url))) continue;
        const r = await request(c.url, { gap: 700 });
        const out = path.join(outDir, `${company.slug}.png`);
        const res = convertIcon(r.buf, out, tmp);
        if (res.ok) return { slug: company.slug, status: 'ok', source: r.url, page: finalUrl, ...res };
        lastWhy = res.why;
        fs.rmSync(out, { force: true });
      } catch (err) {
        lastWhy = err.message;
      }
    }
    return { slug: company.slug, status: 'none', why: `${host}: ${lastWhy}` };
  }
  return { slug: company.slug, status: 'none', why: 'no matching website' };
}

// ---- main ------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));
  if (!args.companies || !args.out || !args.cache) throw new Error('usage: --companies=FILE --out=DIR --cache=FILE');
  let companies = JSON.parse(fs.readFileSync(args.companies, 'utf8')).data.companies.filter((c) => c.hasData);
  if (args.only) companies = companies.filter((c) => args.only.split(',').includes(c.slug));
  if (args.limit) companies = companies.slice(0, Number(args.limit));
  fs.mkdirSync(args.out, { recursive: true });
  const cache = fs.existsSync(args.cache) ? JSON.parse(fs.readFileSync(args.cache, 'utf8')) : {};
  const todo = companies.filter((c) => !cache[c.slug] || (cache[c.slug].status === 'error'));
  const concurrency = Number(args.concurrency || 4);
  let done = 0;
  let index = 0;
  const worker = async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'icon-'));
    while (index < todo.length) {
      const company = todo[index++];
      let result;
      try {
        result = await fetchCompany(company, args.out, tmp);
      } catch (err) {
        result = { slug: company.slug, status: 'error', why: err.message };
      }
      cache[company.slug] = { name: company.name, ...result };
      done += 1;
      if (done % 10 === 0 || done === todo.length) {
        fs.writeFileSync(args.cache, JSON.stringify(cache, null, 1));
        const ok = Object.values(cache).filter((c) => c.status === 'ok').length;
        console.log(`${done}/${todo.length} done, ${ok} icons so far`);
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  fs.writeFileSync(args.cache, JSON.stringify(cache, null, 1));
  // Files and map for every company with an icon.
  const ok = Object.values(cache).filter((c) => c.status === 'ok').sort((a, b) => a.slug.localeCompare(b.slug));
  if (!args.only && !args.limit) for (const f of fs.readdirSync(args.out)) if (f.endsWith('.png') && !ok.some((c) => `${c.slug}.png` === f)) fs.rmSync(path.join(args.out, f));
  const map = Object.fromEntries(ok.map((c) => [c.slug, c.full ? 'full' : 'free']));
  if (!args.only && !args.limit) fs.writeFileSync(MAP_FILE, `// extension/shared/company-official-icons.js - GENERATED by company-data/fetch-icons.mjs, do not edit.
// Company slug -> how its icon (company-icons/official/<slug>.png) is shown:
// 'full' is an opaque square, 'free' keeps its own shape. These win over company-icon-map.js.
export const OFFICIAL_ICONS = ${JSON.stringify(map)};
`);
  if (!args.only && !args.limit) fs.writeFileSync(path.join(args.out, 'SOURCES.md'), `# Company icons

Each icon is the one the company's own website serves (its apple-touch, linked or web-manifest icon), found through the company's Wikidata website and checked against the page.
Vector icons are drawn at their natural size and bitmaps are never enlarged: the smallest accepted bitmap is ${MIN_BITMAP} px.
They are trademarks of their owners, shown only to name that company's problem list.
MyLeet is not affiliated with, endorsed by or sponsored by any of these companies.
Regenerate with \`node company-data/fetch-icons.mjs\`.

${ok.map((c) => `- ${c.slug}: ${c.source} (${c.native})`).join('\n')}
`);
  const failed = Object.values(cache).filter((c) => c.status !== 'ok').length;
  console.log(`finished: ${ok.length} icons, ${failed} companies without one`);
}
