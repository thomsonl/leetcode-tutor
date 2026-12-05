// extension/shared/company-icons.js - which bundled logo a company's tile shows.
//
// Three generated maps can each name a logo for the same company. The tile
// shows one, in this order: the icon LeetCode uses (company-icons/leetcode/),
// then the company's own site icon (company-icons/official/), then a Simple
// Icons glyph on the brand color (company-icons/<slug>.svg). A logo that a
// higher one covers is never shown, so scripts/build.mjs leaves it out of the
// package (shippedIconFiles). The maps themselves are generated: change their
// scripts, not them.

import { COMPANY_ICONS } from './company-icon-map.js';
import { OFFICIAL_ICONS } from './company-official-icons.js';
import { LEETCODE_ICONS } from './company-leetcode-icons.js';

const LEETCODE_SET = new Set(LEETCODE_ICONS);

// { kind: 'leetcode' | 'official' | 'simple', file, fit?, bg? } for the logo
// the tile shows, or null for a letter tile. `file` is relative to the
// extension's root.
export function iconFor(slug) {
  if (LEETCODE_SET.has(slug)) return { kind: 'leetcode', file: `company-icons/leetcode/${slug}.png` };
  if (Object.hasOwn(OFFICIAL_ICONS, slug)) return { kind: 'official', file: `company-icons/official/${slug}.png`, fit: OFFICIAL_ICONS[slug] };
  if (Object.hasOwn(COMPANY_ICONS, slug)) return { kind: 'simple', file: `company-icons/${slug}.svg`, bg: COMPANY_ICONS[slug] };
  return null;
}

// Every logo file a tile can show, relative to the extension's root.
export function shippedIconFiles() {
  const slugs = new Set([...LEETCODE_ICONS, ...Object.keys(OFFICIAL_ICONS), ...Object.keys(COMPANY_ICONS)]);
  return new Set([...slugs].map((slug) => iconFor(slug).file));
}
