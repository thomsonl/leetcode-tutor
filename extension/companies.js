// The Companies tab of the options page: pick a company, then see the
// problems it is known to ask, most asked first.
//
// The data is the daily snapshot in shared/company-data.js (built by
// company-data/build.mjs), fetched one company at a time and cached for a day.
// A company's tile is the icon LeetCode uses when one is bundled (company-icons/leetcode/), else its own site icon (company-icons/official/,
// shared/company-official-icons.js), else its Simple Icons logo (company-icons/,
// shared/company-icon-map.js, see NOTICE.md there), else its letters. Every image is a file of the extension: nothing is loaded from
// the internet, so no logo service learns what you look at.
//
// An ES module like changelog.js, loaded by settings.html.

import { COMPANY_DATA_BASE, createCompanyData } from './shared/company-data.js';
import { iconFor } from './shared/company-icons.js';
import { SOLVED_KEY, normalizeSolved } from './shared/solved.js';

// The company opened last, so the popup can start on its list.
export const LAST_COMPANY_KEY = 'lastCompany';

const api = typeof browser !== 'undefined' ? browser : chrome;

// The grid before anything is typed: well known companies, in this order,
// when the snapshot has them and they have a logo (the data calls Meta "facebook").
export const FEATURED = [
  'google', 'facebook', 'amazon', 'apple', 'microsoft', 'netflix', 'bloomberg', 'uber',
  'adobe', 'oracle', 'linkedin', 'tiktok', 'airbnb', 'salesforce', 'goldman-sachs', 'nvidia',
  'stripe', 'databricks', 'tesla', 'snapchat', 'pinterest', 'doordash', 'paypal', 'atlassian',
];
const DISPLAY_NAMES = { facebook: 'Meta' };
const MAX_SEARCH_RESULTS = 48;
const MAX_DEFAULT_CANDIDATES = 120;

export const displayName = (company) => DISPLAY_NAMES[company.slug] || company.name;

// Whether a company has a bundled logo of any kind (not just letters).
export const hasIcon = (slug) => iconFor(slug) !== null;

// The companies the grid shows: the featured ones when nothing is typed, else
// every company whose name (or the name it is shown under) holds the text.
export function visibleCompanies(allCompanies, query) {
  // A company with no problems has nothing to show, so it is never listed.
  const companies = allCompanies.filter((c) => c.count >= 1);
  const q = String(query || '').trim().toLowerCase();
  if (!q) {
    // The well known ones first, then the companies with the most problems, as many as a big screen could show;
    // the grid then keeps only what fits on one screen (see fitToScreen).
    const bySlug = new Map(companies.map((c) => [c.slug, c]));
    // Only companies with a real logo: the first view never shows a letter tile.
    const featured = FEATURED.map((slug) => bySlug.get(slug)).filter((c) => c && hasIcon(c.slug));
    const shown = new Set(featured.map((c) => c.slug));
    const rest = companies.filter((c) => !shown.has(c.slug) && hasIcon(c.slug)).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    return { list: [...featured, ...rest].slice(0, MAX_DEFAULT_CANDIDATES), more: 0 };
  }
  const hits = companies.filter((c) => displayName(c).toLowerCase().includes(q) || c.name.toLowerCase().includes(q) || c.slug.includes(q));
  hits.sort((a, b) => {
    const as = displayName(a).toLowerCase().startsWith(q) ? 0 : 1;
    const bs = displayName(b).toLowerCase().startsWith(q) ? 0 : 1;
    return as - bs || displayName(a).localeCompare(displayName(b));
  });
  return { list: hits.slice(0, MAX_SEARCH_RESULTS), more: Math.max(0, hits.length - MAX_SEARCH_RESULTS) };
}

const LEVEL_RANK = { E: 0, M: 1, H: 2 };
export const LEVEL_NAME = { E: 'Easy', M: 'Medium', H: 'Hard' };

// Sorts problems by `key` ('frequency' or 'difficulty') in `dir` ('desc' or
// 'asc'). A tie falls to the other key in its natural order (most asked
// first, easiest first), and a tie after that to the problem number.
export function sortProblems(problems, key, dir) {
  const sign = dir === 'asc' ? 1 : -1;
  const byFreq = (a, b) => b.frequency - a.frequency;
  const byLevel = (a, b) => LEVEL_RANK[a.difficulty] - LEVEL_RANK[b.difficulty];
  const first = key === 'difficulty' ? (a, b) => sign * byLevel(a, b) : (a, b) => sign * -byFreq(a, b);
  const second = key === 'difficulty' ? byFreq : byLevel;
  return [...problems].sort((a, b) => first(a, b) || second(a, b) || a.id - b.id);
}

// Ten small bars, filled in proportion to how often the company asks it.
export const filledTicks = (frequency) => Math.max(1, Math.min(10, Math.ceil(frequency / 10)));

// A stable color for a company's letter tile, from its slug.
export function tileHue(slug) {
  let n = 0;
  for (const ch of slug) n = (n * 31 + ch.charCodeAt(0)) % 360;
  return n;
}
// The letters on a company's tile: an acronym of two or three capitals
// leading the name is the company's own short name (DXC Technology is DXC,
// IBM is IBM); otherwise the first letters of the first two words, or the
// first two letters of a one-word name.
export function initials(name) {
  const words = String(name).replace(/[^A-Za-z0-9 ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (/^[A-Z][A-Z0-9]{1,2}$/.test(words[0])) return words[0];
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0]).toUpperCase();
}

// The tile for a company: its bundled logo on the brand's color, else letters.
export function companyTile(slug, name, extraClass = '') {
  const cls = `company-tile${extraClass ? ` ${extraClass}` : ''}`;
  // Which logo wins is shared/company-icons.js's rule.
  const icon = iconFor(slug);
  // The icon LeetCode uses: a square image that fills the tile.
  if (icon && icon.kind === 'leetcode') return h('span', { class: `${cls} official full`, 'aria-hidden': 'true' }, h('img', { src: icon.file, alt: '' }));
  // The company's own site icon, unmodified.
  if (icon && icon.kind === 'official') return h('span', { class: `${cls} official ${icon.fit}`, 'aria-hidden': 'true' }, h('img', { src: icon.file, alt: '' }));
  if (icon) return h('span', { class: `${cls} has-logo`, 'aria-hidden': 'true', style: `background:#${icon.bg}` }, h('img', { src: icon.file, alt: '', width: '28', height: '28' }));
  const letters = initials(name);
  return h('span', { class: letters.length > 2 ? `${cls} three` : cls, 'aria-hidden': 'true', text: letters, style: `--hue:${tileHue(slug)}` });
}

function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs || {})) {
    if (value === false || value === null || value === undefined) continue;
    if (name === 'class') node.className = value;
    else if (name === 'text') node.textContent = value;
    else node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

let data = null;
let panelNode = null;
let state = { view: 'grid', query: '', slug: null, sort: { key: 'frequency', dir: 'desc' } };
// Told which company is open (null for the grid) each time that changes, so
// the Settings page can keep it in its address. The popup passes none.
let onNavigate = null;
const navigated = () => {
  if (onNavigate) onNavigate(state.view === 'list' ? state.slug : null);
};
let index = null;
let company = null;
let solved = {};
let notice = '';

function companyData() {
  data ||= createCompanyData({
    fetch: (url, init) => fetch(url, init),
    storage: api.storage.local,
    base: COMPANY_DATA_BASE,
    // The copy shipped with the extension: the lists work before the first daily build and offline.
    seedBase: api.runtime.getURL('company-data-seed'),
    log: (m) => console.warn(`MyLeet: ${m}`),
  });
  return data;
}

// Asks for newer lists (only their date is fetched unless they are newer) and, when they arrive,
// draws them in place: the grid's tiles only, so the search box keeps its text, focus and caret.
function checkForNewLists() {
  companyData().checkForUpdate().then(async (res) => {
    if (!res.updated) return;
    const fresh = await companyData().companies();
    if (!fresh.ok) return;
    index = fresh.data;
    if (state.view === 'list' && state.slug) {
      const slug = state.slug;
      const list = await companyData().company(slug);
      if (state.view !== 'list' || state.slug !== slug || !list.ok) return;
      company = list;
      render();
      return;
    }
    const box = panelNode && panelNode.querySelector('.company-grid-box');
    if (state.view !== 'grid' || !box) return;
    drawGrid(box);
    const grid = !state.query.trim() ? box.querySelector('.company-grid') : null;
    if (grid) fitToScreen(grid, [...grid.children]);
  }, () => {});
}

// While the first view (no search text) is showing, the page gives up its bottom padding and its scrollbar,
// so the grid can use every pixel of the window (see progress.css, body.grid-fit).
function setGridFit() {
  document.body.classList.toggle('grid-fit', state.view === 'grid' && !state.query.trim());
}

function render() {
  if (!panelNode) return;
  setGridFit();
  panelNode.replaceChildren(state.view === 'list' ? listView() : gridView());
  const grid = state.view === 'grid' && !state.query.trim() ? panelNode.querySelector('.company-grid') : null;
  if (grid) fitToScreen(grid, [...grid.children]);
}

function message(text, { error = false, retry = null } = {}) {
  return h(
    'section',
    { class: 'card' },
    h('p', { class: error ? 'result' : 'help', 'data-kind': error ? 'error' : null, role: error ? 'alert' : 'status', text }),
    retry ? h('button', { type: 'button', class: 'btn', id: 'companies-retry', text: 'Try again' }) : null
  );
}

// ---- the grid of companies ----------------------------------------------------

function gridView() {
  const wrap = h('div', { class: 'companies' });
  const search = h('input', {
    type: 'search', id: 'company-search', class: 'company-search', placeholder: 'Search companies', 'aria-label': 'Search companies', autocomplete: 'off', spellcheck: 'false', value: state.query,
  });
  search.addEventListener('input', () => {
    state.query = search.value;
    setGridFit();
    const caret = search.selectionStart;
    drawGrid(wrap.querySelector('.company-grid-box'));
    search.setSelectionRange(caret, caret);
  });
  const box = h('div', { class: 'company-grid-box' });
  wrap.append(search, box);
  drawGrid(box);
  return wrap;
}

function drawGrid(box) {
  box.replaceChildren();
  if (!index) {
    box.append(message('Loading companies...'));
    return;
  }
  const { list, more } = visibleCompanies(index.companies, state.query);
  if (!list.length) {
    box.append(h('p', { class: 'help', text: state.query ? `No company matches "${state.query.trim()}".` : 'No companies to show yet.' }));
    return;
  }
  const grid = h('div', { class: 'company-grid', role: 'list' });
  const items = [];
  for (const c of list) {
    const name = displayName(c);
    const tile = companyTile(c.slug, name);
    const button = h('button', { type: 'button', class: 'company', 'data-slug': c.slug, 'aria-label': `${name}, ${c.count.toLocaleString()} problems` }, tile, h('span', { class: 'company-name', text: name, title: name }));
    button.addEventListener('click', () => openCompany(c.slug));
    const item = h('div', { role: 'listitem' }, button);
    items.push(item);
    grid.append(item);
  }
  box.append(grid);
  if (more) box.append(h('p', { class: 'help', text: `${more} more match. Keep typing to narrow it down.` }));
  // Measured once it is on the page (a grid built off screen has no size yet).
  if (box.isConnected && !state.query.trim()) fitToScreen(grid, items);
}

// The first view shows only what a screen can show, with no scrolling: rows are
// dropped from the end until the page fits the window (the credit line below the
// grid counts), so a taller window shows more and a shorter one fewer.
function fitToScreen(grid, items) {
  const overflow = () => document.scrollingElement.scrollHeight - window.innerHeight;
  // Drop whole rows from the end until the page no longer scrolls.
  while (grid.children.length > 1 && overflow() > 0) {
    const last = grid.lastElementChild;
    const top = last.getBoundingClientRect().top;
    while (grid.lastElementChild && Math.abs(grid.lastElementChild.getBoundingClientRect().top - top) < 2 && grid.children.length > 1) grid.lastElementChild.remove();
  }
}

let resizeTimer = null;
if (typeof window !== 'undefined') window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.view !== 'grid' || state.query.trim() || !index || !panelNode) return;
    const box = panelNode.querySelector('.company-grid-box');
    if (box) drawGrid(box);
  }, 120);
});

// ---- one company's problems ---------------------------------------------------

function listView() {
  const wrap = h('div', { class: 'companies' });
  const back = h('button', { type: 'button', class: 'btn company-back', id: 'companies-back', text: 'All companies' });
  back.addEventListener('click', () => {
    state.view = 'grid';
    state.slug = null;
    render();
    navigated();
    const search = document.getElementById('company-search');
    if (search) search.focus();
  });
  if (!company) {
    wrap.append(back, message(notice || 'Loading problems...', { error: Boolean(notice), retry: Boolean(notice) }));
    wrap.querySelector('#companies-retry')?.addEventListener('click', () => openCompany(state.slug));
    return wrap;
  }
  const timeframe = company.data.timeframes.all || Object.values(company.data.timeframes)[0];
  const name = displayName({ slug: company.data.slug, name: company.data.name });
  const head = h(
    'div',
    { class: 'company-head' },
    back,
    companyTile(company.data.slug, name, 'small'),
    h('div', {}, h('h2', { class: 'company-title', text: name }), h('p', { class: 'help', text: `${timeframe.length.toLocaleString()} ${timeframe.length === 1 ? 'problem' : 'problems'}` }))
  );
  const sortBar = h('div', { class: 'sort-bar', role: 'group', 'aria-label': 'Sort problems' });
  for (const [key, label] of [['frequency', 'Frequency'], ['difficulty', 'Difficulty']]) {
    const on = state.sort.key === key;
    const arrow = on ? (state.sort.dir === 'desc' ? ' ↓' : ' ↑') : '';
    const b = h('button', { type: 'button', class: 'sort-btn', 'data-sort': key, 'aria-pressed': String(on), text: label + arrow });
    b.addEventListener('click', () => {
      state.sort = on ? { key, dir: state.sort.dir === 'desc' ? 'asc' : 'desc' } : { key, dir: key === 'frequency' ? 'desc' : 'asc' };
      render();
      document.querySelector(`.sort-btn[data-sort="${key}"]`)?.focus();
    });
    sortBar.append(b);
  }
  const rows = sortProblems(timeframe, state.sort.key, state.sort.dir).map((p) => problemRow(p));
  wrap.append(head, sortBar, h('ul', { class: 'problem-list' }, ...rows));
  return wrap;
}

function problemRow(p) {
  const done = Boolean(solved[p.slug]);
  const ticks = h('span', { class: 'ticks', role: 'img', 'aria-label': `Asked often: ${filledTicks(p.frequency)} out of 10` });
  const lit = filledTicks(p.frequency);
  for (let i = 0; i < 10; i += 1) ticks.append(h('span', { class: i < lit ? 'tick on' : 'tick' }));
  const link = h('a', { class: 'problem-link', href: `https://leetcode.com/problems/${p.slug}/`, target: '_blank', rel: 'noopener noreferrer' },
    h('span', { class: 'problem-check', 'aria-hidden': 'true', text: done ? '✓' : '' }),
    h('span', { class: 'problem-title', text: `${p.id}. ${p.title}` }),
    h('span', { class: 'problem-level', 'data-level': LEVEL_NAME[p.difficulty], text: LEVEL_NAME[p.difficulty] }),
    ticks
  );
  link.setAttribute('aria-label', `${p.id}. ${p.title}, ${LEVEL_NAME[p.difficulty]}${done ? ', solved' : ''}`);
  return h('li', {}, link);
}

// ---- loading ------------------------------------------------------------------

async function openCompany(slug) {
  try {
    await api.storage.local.set({ [LAST_COMPANY_KEY]: slug });
  } catch {
    // remembering it is a convenience
  }
  state.view = 'list';
  state.slug = slug;
  company = null;
  notice = '';
  render();
  navigated();
  const res = await companyData().company(slug);
  if (state.slug !== slug) return;
  if (res.ok) company = res;
  else notice = res.error;
  render();
}

async function readSolved() {
  try {
    const stored = await api.storage.local.get([SOLVED_KEY]);
    solved = normalizeSolved(stored[SOLVED_KEY]);
  } catch {
    solved = {};
  }
}

let started = false;

// Draws the tab into `panel`. Called each time the tab opens: the solved marks
// are read again, the lists come from local data at once, and checkForNewLists
// asks GitHub in the background whether newer lists exist (shared/company-data.js).
// `defaultToLast` (the popup on the problem page): the first time, open the
// company looked at last instead of the grid. `slug` (the Settings page's
// address): that company, or the grid for null; left out, the view stays as
// it was. `navigate` is told when the view changes (see onNavigate).
export async function showCompanies(panel, { defaultToLast = false, slug, navigate } = {}) {
  panelNode = panel;
  if (navigate) onNavigate = navigate;
  await readSolved();
  if (!index) {
    state = { ...state, view: 'grid' };
    render();
    const res = await companyData().companies();
    if (!res.ok) {
      panel.replaceChildren(message(res.error, { error: true, retry: true }));
      panel.querySelector('#companies-retry').addEventListener('click', () => showCompanies(panel));
      return;
    }
    index = res.data;
  }
  checkForNewLists();
  if (defaultToLast && !started) {
    started = true;
    try {
      const stored = await api.storage.local.get([LAST_COMPANY_KEY]);
      const slug = stored[LAST_COMPANY_KEY];
      if (index.companies.some((c) => c.slug === slug)) return void (await openCompany(slug));
    } catch {
      // fall through to the grid
    }
  }
  started = true;
  if (slug !== undefined) {
    if (slug && index.companies.some((c) => c.slug === slug)) {
      if (state.view !== 'list' || state.slug !== slug) return void (await openCompany(slug));
    } else if (state.view === 'list') {
      state.view = 'grid';
      state.slug = null;
    }
  }
  render();
  navigated();
}

if (api.storage && api.storage.onChanged) {
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && SOLVED_KEY in changes) {
      solved = normalizeSolved(changes[SOLVED_KEY].newValue);
      if (state.view === 'list' && company) render();
    }
  });
}
