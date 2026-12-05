// company-data/merge.mjs - puts one company that the source lists twice back into one entry,
// and spells the names the source gets wrong (lower case, odd capitals, a typo) the way the companies
// do (COMPANY_NAMES).
//
// The source sometimes has the same company under two names ("AT&T" and "At T", "Bill.com" and
// "Billcom"). Showing both is confusing, so the snapshot keeps one entry with the problems of both.
//
// Two companies are the same when:
//   - their names are the same once punctuation and case are ignored (automatic), or
//   - they are listed in SAME_COMPANY below (names that differ in more than punctuation).
// Companies that only share a start ("Attentive" and "Attentive AI", "Snap" and "Snapdeal") are
// different companies and stay apart.
//
//   node company-data/merge.mjs DIR    merges a snapshot folder in place (index.json and <slug>.json)

import fs from 'node:fs';
import path from 'node:path';

// [the slug to keep, [slugs folded into it]]
export const SAME_COMPANY = [
  ['palantir', ['palantir-technologies']],
  ['kla', ['kla-tencor']],
  ['aqr-capital-management', ['aqr-capital-management-llc']],
];

// The source writes some companies' names in lower case ("tcs", "carwale"), with odd capitals
// ("Hubspot", "ZScaler") or misspelled ("Dassault Sysètmes"). Their own spelling, by slug (the slug
// stays as the source has it, since addresses and updates use it). Brands that write themselves in
// lower case (6sense, athenahealth, blinkit, nference, observe.ai) or with an inner capital (eBay,
// eLitmus, epiFi, myKaarma) are left as they are.
export const COMPANY_NAMES = {
  'analytics-quotient': 'Analytics Quotient',
  blackstone: 'Blackstone',
  carwale: 'CarWale',
  chalo: 'Chalo',
  ciena: 'Ciena',
  cvent: 'Cvent',
  dailyhunt: 'Dailyhunt',
  'dassault-sysetmes': 'Dassault Systèmes',
  'dp-world': 'DP World',
  dxc: 'DXC Technology',
  exl: 'EXL',
  fivetran: 'Fivetran',
  fourkites: 'FourKites',
  freshworks: 'Freshworks',
  fynd: 'Fynd',
  gainsight: 'Gainsight',
  github: 'GitHub',
  glassdoor: 'Glassdoor',
  glovo: 'Glovo',
  heb: 'H-E-B',
  hubspot: 'HubSpot',
  instabase: 'Instabase',
  keeptruckin: 'KeepTruckin',
  mcdonalds: "McDonald's",
  microstrategy: 'MicroStrategy',
  mindtree: 'Mindtree',
  moengage: 'MoEngage',
  netsuite: 'NetSuite',
  nextjump: 'Next Jump',
  opentext: 'OpenText',
  oyo: 'OYO',
  park: 'Park+',
  peak6: 'PEAK6',
  'persistent-systems': 'Persistent Systems',
  pwc: 'PwC',
  qburst: 'QBurst',
  razorpay: 'Razorpay',
  redbus: 'redBus',
  'reliance-retails': 'Reliance Retail',
  scaler: 'Scaler',
  smartnews: 'SmartNews',
  'software-ag': 'Software AG',
  spinny: 'Spinny',
  't-mobile': 'T-Mobile',
  tcs: 'TCS',
  thoughtspot: 'ThoughtSpot',
  tokopedia: 'Tokopedia',
  upstox: 'Upstox',
  zscaler: 'Zscaler',
};
const named = (c) => (COMPANY_NAMES[c.slug] && c.name !== COMPANY_NAMES[c.slug] ? { ...c, name: COMPANY_NAMES[c.slug] } : c);

const norm = (name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, '');

function rowsOf(company) {
  return (company.timeframes.all || Object.values(company.timeframes)[0] || []).length;
}

// Rows of both, one per problem (the higher frequency wins), most asked first.
function mergeRows(a, b) {
  const byId = new Map();
  for (const row of [...a, ...b]) {
    const have = byId.get(row[0]);
    if (!have || row[4] > have[4]) byId.set(row[0], row);
  }
  return [...byId.values()].sort((x, y) => y[4] - x[4] || x[0] - y[0]);
}

// companies: [{ slug, name, timeframes }]. Returns { companies, merged: [[keptSlug, foldedSlug], ...] }.
export function mergeDuplicates(companies) {
  const bySlug = new Map(companies.map((c) => [c.slug, c]));
  // slug -> the slug it folds into
  const into = new Map();
  for (const [keep, dupes] of SAME_COMPANY) {
    if (!bySlug.has(keep)) continue;
    for (const d of dupes) if (bySlug.has(d)) into.set(d, keep);
  }
  const groups = new Map();
  for (const c of companies) {
    if (into.has(c.slug)) continue;
    const key = norm(c.name);
    if (key.length >= 3) groups.set(key, [...(groups.get(key) || []), c]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // The one with most problems stays (its name is the better known); on a tie the name that keeps its
    // punctuation ("Bill.com", not "Billcom"), then the shorter slug.
    const marks = (c) => (c.name.match(/[^a-zA-Z0-9 ]/g) || []).length;
    const [keep, ...rest] = [...group].sort((a, b) => rowsOf(b) - rowsOf(a) || marks(b) - marks(a) || a.slug.length - b.slug.length || a.slug.localeCompare(b.slug));
    for (const d of rest) into.set(d.slug, keep.slug);
  }
  const result = [];
  const merged = [];
  for (const c of companies) {
    if (into.has(c.slug)) continue;
    const folded = companies.filter((d) => into.get(d.slug) === c.slug);
    if (!folded.length) {
      result.push(named(c));
      continue;
    }
    const timeframes = { ...c.timeframes };
    for (const d of folded) {
      for (const [tf, rows] of Object.entries(d.timeframes)) timeframes[tf] = mergeRows(timeframes[tf] || [], rows);
      merged.push([c.slug, d.slug]);
    }
    result.push(named({ ...c, timeframes }));
  }
  return { companies: result, merged };
}

// A snapshot folder, merged in place.
export function mergeSnapshotDir(dir) {
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  const companies = index.companies.map((c) => JSON.parse(fs.readFileSync(path.join(dir, `${c.slug}.json`), 'utf8')));
  const { companies: next, merged } = mergeDuplicates(companies);
  const keep = new Set(next.map((c) => c.slug));
  for (const c of index.companies) if (!keep.has(c.slug)) fs.rmSync(path.join(dir, `${c.slug}.json`));
  for (const c of next) fs.writeFileSync(path.join(dir, `${c.slug}.json`), `${JSON.stringify(c)}\n`);
  const counts = next.map((c) => ({ slug: c.slug, name: c.name, count: rowsOf(c) })).sort((a, b) => a.slug.localeCompare(b.slug));
  fs.writeFileSync(path.join(dir, 'index.json'), `${JSON.stringify({ ...index, companies: counts })}\n`);
  return merged;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: node company-data/merge.mjs DIR');
  for (const [keep, folded] of mergeSnapshotDir(dir)) console.log(`${folded} -> ${keep}`);
}
