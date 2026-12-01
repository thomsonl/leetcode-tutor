#!/usr/bin/env node
// extension/scripts/official-icons.mjs - fetches each listed company's own site
// icon for the Companies tab (the icon the company serves at its public
// address: an apple-touch-icon, a linked icon, or /favicon.ico).
//
//   node extension/scripts/official-icons.mjs
//
// The icons are used unmodified (only converted to PNG and scaled down to fit
// 128 px) to name the company's problem list; MyLeet is not affiliated with
// any of them. Where a site refuses the request the company is skipped and
// keeps its other logo or the letter tile: nothing is worked around.
// Writes extension/company-icons/official/<slug>.png, SOURCES.md and
// extension/shared/company-official-icons.js. Needs ImageMagick (magick).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '..', 'company-icons', 'official');
const MAP = path.join(here, '..', 'shared', 'company-official-icons.js');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0 Safari/537.36';

// slug (leetbot) -> the company's own site.
export const SITES = {
  google: 'https://www.google.com', facebook: 'https://about.meta.com', amazon: 'https://www.amazon.com', apple: 'https://www.apple.com',
  microsoft: 'https://www.microsoft.com', netflix: 'https://www.netflix.com', bloomberg: 'https://www.bloomberg.com', uber: 'https://www.uber.com',
  adobe: 'https://www.adobe.com', oracle: 'https://www.oracle.com', linkedin: 'https://www.linkedin.com', tiktok: 'https://www.tiktok.com',
  airbnb: 'https://www.airbnb.com', salesforce: 'https://www.salesforce.com', 'goldman-sachs': 'https://www.goldmansachs.com', nvidia: 'https://www.nvidia.com',
  stripe: 'https://stripe.com', databricks: 'https://www.databricks.com', tesla: 'https://www.tesla.com', snapchat: 'https://www.snapchat.com',
  pinterest: 'https://www.pinterest.com', doordash: 'https://www.doordash.com', paypal: 'https://www.paypal.com', atlassian: 'https://www.atlassian.com',
};

// Icons that are served too small to look sharp at the size they are shown, so the Simple Icons logo is used instead.
const SKIP = new Set(['nvidia']);

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,image/*,*/*' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`${res.status}`);
  return res;
}

// The best icon address for a site: its apple-touch-icon (largest), else any
// linked icon, else /favicon.ico.
export function iconCandidates(html, base) {
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const pick = (re) => links.filter((l) => re.test(l)).map((l) => /href=["']([^"']+)["']/i.exec(l)?.[1]).filter(Boolean).map((h) => new URL(h, base).href);
  return [...pick(/rel=["'][^"']*apple-touch-icon/i), ...pick(/rel=["'](?:shortcut )?icon["']/i), new URL('/favicon.ico', base).href];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchIcon(slug, site, tmp) {
  let html = '';
  try {
    html = await (await get(site)).text();
  } catch {
    // the page may refuse; the standard icon address is still tried
  }
  for (const url of iconCandidates(html, site)) {
    try {
      const res = await get(url);
      // ImageMagick needs the right extension to read an .ico, so name the file by what the server says it is.
      const type = String(res.headers.get('content-type') || '').toLowerCase();
      const ext = /icon|ico/.test(type) || /\.ico(\?|$)/i.test(url) ? 'ico' : /svg/.test(type) ? 'svg' : /webp/.test(type) ? 'webp' : /jpe?g/.test(type) ? 'jpg' : 'png';
      const file = path.join(tmp, `${slug}.${ext}`);
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      const out = path.join(OUT, `${slug}.png`);
      // The largest image in the file, scaled down to fit 128 px, never up.
      const frames = execFileSync('magick', ['identify', '-format', '%w %h\n', file]).toString().trim().split('\n').map((l) => l.split(' ').map(Number));
      const best = frames.reduce((b, f, i) => (f[0] * f[1] > frames[b][0] * frames[b][1] ? i : b), 0);
      execFileSync('magick', [`${file}[${best}]`, '-background', 'none', '-resize', '128x128>', out], { stdio: 'ignore' });
      const [w0] = execFileSync('magick', ['identify', '-format', '%w', out]).toString().split(' ');
      if (Number(w0) < 32) continue; // too small to show sharply
      // Cut away empty transparent margin so the icon's own shape fills its space.
      // (Only fully transparent margin: the box around the pixels that have any opacity.)
      const box = execFileSync('magick', [out, '-alpha', 'extract', '-threshold', '1%', '-format', '%@', 'info:']).toString().trim();
      if (/^\d+x\d+\+\d+\+\d+$/.test(box)) execFileSync('magick', [out, '-crop', box, '+repage', out], { stdio: 'ignore' });
      // Small icons are enlarged once, with a good filter, to the size they are shown at (112 px), so the browser does not have to stretch them.
      execFileSync('magick', [out, '-filter', 'Lanczos', '-resize', '112x112', out], { stdio: 'ignore' });
      const [w, h, opaque] = execFileSync('magick', ['identify', '-format', '%w %h %[opaque]', out]).toString().split(' ');
      return { url, w: Number(w), h: Number(h), opaque: opaque === 'True' };
    } catch {
      // try the next address
    }
  }
  return null;
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'official-icons-'));
const map = {};
const lines = [];
for (const [slug, site] of Object.entries(SITES)) {
  if (SKIP.has(slug)) {
    console.log(`skip ${slug} (low resolution)`);
    continue;
  }
  const got = await fetchIcon(slug, site, tmp);
  if (got) {
    // 'full': an opaque square; 'free': an icon with its own transparent shape.
    map[slug] = got.opaque ? 'full' : 'free';
    lines.push(`- ${slug}: ${got.url} (${got.w}x${got.h})`);
    console.log(`ok   ${slug} ${got.w}x${got.h} ${got.opaque ? 'full' : 'free'}`);
  } else {
    console.log(`skip ${slug}`);
  }
  await sleep(500);
}
fs.rmSync(tmp, { recursive: true, force: true });
fs.writeFileSync(path.join(OUT, 'SOURCES.md'), `# Official company icons

Each icon is the one the company's own site serves publicly, fetched on ${new Date().toISOString().slice(0, 10)} and converted to PNG without other changes.
They are trademarks of their owners, shown only to name that company's problem list.
MyLeet is not affiliated with, endorsed by or sponsored by any of these companies.
Regenerate with \`node extension/scripts/official-icons.mjs\`.

${lines.join('\n')}
`);
fs.writeFileSync(MAP, `// extension/shared/company-official-icons.js - GENERATED by scripts/official-icons.mjs, do not edit.
// Company slug -> how its official icon (company-icons/official/<slug>.png) is shown:
// 'full' is an opaque square (shown with softly rounded corners), 'free' keeps its own shape. These win over company-icon-map.js.
export const OFFICIAL_ICONS = ${JSON.stringify(map)};
`);
console.log(`${Object.keys(map).length} of ${Object.keys(SITES).length} icons`);
