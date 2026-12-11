// LeetCode Capture - the options page's Progress tab and its tab bar.
//
// A "Problem Sets" choice of problem list (shared/roadmap.js LISTS, kept in
// storage.local `activeProgressList`, NeetCode 150 when unset), then a
// picture of that list: NeetCode 150 and NeetCode 250 as their roadmap graph
// (one node per topic with its solved count and the prerequisite lines
// between them, the same topics for both), every other list as a grid of its
// own groups in the publisher's order (Grind 75, whose groups are weeks,
// with a switch to show the same problems by subject). Each topic or group
// opens a side panel with its problems. Solved problems come from
// storage.local (`solvedProblems`, written by the background worker when
// LeetCode accepts a submission, see shared/solved.js) and count in every
// list; the status mark, the star and the list choice ask the worker to
// change them, so every write goes through its one queue. Nothing here
// leaves the browser.
//
// All text is inserted with textContent / createElement, never innerHTML.

import { DEFAULT_LIST_ID, LISTS, listById, nextOnRoadmap, problemUrl, progress } from './shared/roadmap.js';
import { ACTIVE_LIST_KEY, BAR_STYLE_KEY, SOLVED_KEY, STARRED_KEY, SYNCED_AT_KEY, normalizeBarStyle, normalizeSolved, normalizeStarred } from './shared/solved.js';
import { GITHUB_SYNC_KEY, GITHUB_SYNCED_KEY, normalizeSyncSettings, normalizeSynced } from './shared/github-sync.js';
import { showChangelog } from './changelog.js';
import { showCompanies } from './companies.js';

const api = typeof browser !== 'undefined' ? browser : chrome;
const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = (id) => document.getElementById(id);

// The card in the Tutor panel: this same view in a small frame, with no tabs
// or page header (progress-card.html, "?embed"). The panel passes its theme.
const EMBED = new URLSearchParams(location.search).has('embed');
if (EMBED) {
  const theme = new URLSearchParams(location.search).get('theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  document.body.classList.add('embed');
}

// Where each topic sits: x in columns (0 to 4, halves between), y in rows,
// like neetcode.io's roadmap read top to bottom.
const LAYOUT = {
  'arrays-hashing': [2, 0],
  'two-pointers': [1, 1],
  stack: [3, 1],
  'sliding-window': [0, 2],
  'binary-search': [1, 2],
  'linked-list': [2, 2],
  trees: [1.5, 3],
  tries: [0.5, 4],
  heap: [1.5, 4],
  backtracking: [2.5, 4],
  graphs: [2.5, 5],
  'dp-1d': [3.5, 5],
  intervals: [0, 6],
  greedy: [1, 6],
  'advanced-graphs': [2, 6],
  'dp-2d': [3, 6],
  'bit-manipulation': [4, 6],
  'math-geometry': [3.5, 7],
};
// Node labels where the full title does not fit (the side panel and the
// node's accessible name always use the full one); COMPACT_SHORT only for
// the smaller nodes.
const SHORT = { 'dp-1d': '1-D DP', 'dp-2d': '2-D DP' };
const COMPACT_SHORT = { heap: 'Heap / PQ' };

// Node and grid sizes: the full graph from WIDE.min pixels of room, a
// tighter one below that (which scrolls sideways inside its own box on a
// phone; the page itself never does).
const WIDE = { node: [176, 64], step: [200, 104], pad: 28 };
const COMPACT = { node: [148, 60], step: [164, 96], pad: 20 };
// The graph in the Tutor panel's popup when even COMPACT does not fit: smaller
// nodes, then scaled to fit.
// `top`: room above the first row for its Next badge, which sits above a node this small.
const CARD = { node: [104, 46], step: [112, 66], pad: 10, top: 18 };
const CARD_SHORT = { 'arrays-hashing': 'Arrays & Hash', 'advanced-graphs': 'Adv. Graphs', 'bit-manipulation': 'Bit Manip.', heap: 'Heap / PQ', 'math-geometry': 'Math & Geo.' };
const graphWidth = (m) => 4 * m.step[0] + m.node[0] + 2 * m.pad;
const graphHeight = (m) => 7 * m.step[1] + m.node[1] + m.pad + (m.top ?? m.pad);

const LEVELS = ['Easy', 'Medium', 'Hard'];

let activeId = DEFAULT_LIST_ID;
let ROADMAP = listById(activeId); // the list being worked on
let solved = {};
let starred = {};
let openTopic = null; // the topic whose side panel is open
let returnFocus = null; // what gets focus back when it closes
let metrics = null;
let built = false;
let notice = '';
// Weeks or subjects, for a list that has subjects (Grind 75). Remembered per
// list in this browser's localStorage, a convenience only: without it the
// list's own groups show.
const VIEW_KEY = 'lc-progress-view';
let views = readViews();

function readViews() {
  try {
    const value = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs || {})) {
    if (value === false || value === null || value === undefined) continue;
    if (name === 'class') node.className = value;
    else if (name === 'text') node.textContent = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function svg(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  return node;
}

function icon(paths, size = 16) {
  const node = svg('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' });
  for (const attrs of paths) {
    node.appendChild(svg('path', { stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', ...attrs }));
  }
  return node;
}

const ICONS = {
  check: () => icon([{ d: 'M4 8.5l2.6 2.6L12 5.6', 'stroke-width': 2 }], 12),
  close: () => icon([{ d: 'M4 4l8 8M12 4l-8 8' }]),
  external: () => icon([{ d: 'M9.5 3H13v3.5M13 3L7.5 8.5M11.5 9.5V13H3V4.5h3.5' }], 12),
  // GitHub's own mark (filled, not stroked like the rest).
  github: () => {
    const node = svg('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true', focusable: 'false' });
    node.appendChild(svg('path', { d: 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z' }));
    return node;
  },
  star: () => icon([{ d: 'M8 2.2l1.75 3.6 3.95.55-2.85 2.78.68 3.92L8 11.2l-3.53 1.85.68-3.92L2.3 6.35l3.95-.55z' }]),
};

function difficulty(level) {
  return h('span', { class: 'diff', 'data-level': level, text: level });
}

function percent(done, total) {
  return total ? Math.round((done / total) * 1000) / 10 : 0;
}

// How the bars are filled (see shared/solved.js BAR_STYLE_KEY).
let barStyle = 'difficulty';

// The bar inside a topic node or a group card, filled the same way as the big
// one: side by side in the colors of the difficulties (each segment is its
// share of this topic, and says so when pointed at), or one fill. Redrawn on
// every render, since both the solved problems and the style can change.
function fillMeter(meter, problems, total) {
  meter.textContent = '';
  if (barStyle === 'difficulty') {
    for (const level of LEVELS) {
      const of = problems.filter((p) => p.difficulty === level);
      const done = of.filter((p) => solved[p.slug]).length;
      if (!done) continue;
      const seg = h('span', { class: 'node-seg', 'data-level': level, title: `${level}: ${done} of ${of.length} solved` });
      seg.style.width = `${percent(done, total)}%`;
      meter.appendChild(seg);
    }
    meter.dataset.style = 'difficulty';
    return;
  }
  delete meter.dataset.style;
  const fill = h('span', { class: 'node-fill' });
  fill.style.width = `${percent(problems.filter((p) => solved[p.slug]).length, total)}%`;
  meter.appendChild(fill);
}

// A progress bar. `byLevel` ({ Easy, Medium, Hard }: how many of each are
// solved) fills it in the colors of the difficulties, side by side; with the
// green style, or no breakdown, it is one green fill.
function bar(done, total, label, byLevel) {
  const attrs = { class: 'bar', role: 'progressbar', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': String(total), 'aria-valuenow': String(done) };
  if (byLevel && barStyle === 'difficulty') {
    const segments = LEVELS.map((level) => {
      const seg = h('span', { class: 'bar-seg', 'data-level': level, title: `${level}: ${byLevel[level] || 0} solved` });
      seg.style.width = `${percent(byLevel[level] || 0, total)}%`;
      return seg;
    });
    return h('span', { ...attrs, 'data-style': 'difficulty' }, ...segments);
  }
  const fill = h('span', { class: 'bar-fill' });
  fill.style.width = `${percent(done, total)}%`;
  return h('span', attrs, fill);
}

// The groups on screen: the list's own, or its subjects when that view is on.
const bySubject = () => Boolean(ROADMAP.subjects) && views[ROADMAP.id] === 'subject';
const shownGroups = () => (bySubject() ? ROADMAP.subjects : ROADMAP.topics);
const groupOf = (problem) => (bySubject() ? problem.subject : problem.topic);
const shownProgress = () => progress({ topics: shownGroups() }, solvedSet());

function topicById(id) {
  return shownGroups().find((t) => t.id === id);
}

function solvedSet() {
  return new Set(Object.keys(solved));
}

function nextProblem() {
  return nextOnRoadmap(ROADMAP, solvedSet(), { count: 1 })[0] || null;
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime()) || date.getTime() === 0) return null;
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// ---- the tab bar -----------------------------------------------------------

// The popup (progress-card.html) has no page header, so no version line.
if ($('app-version')) $('app-version').textContent = `Version ${api.runtime.getManifest().version}`;
const TABS = ['progress', 'companies', 'settings', 'changelog'];
const subtitle = (name) => (name === 'progress' ? `Your ${ROADMAP.title} progress` : name === 'companies' ? 'Problems by company' : name === 'changelog' ? "What's new" : 'Settings');
const TAB_TITLE = { progress: 'Problem Sets', companies: 'Companies', settings: 'Settings', changelog: 'Changelog' };
// The tab an address names: #progress (the Problem Sets tab), #companies (or
// #companies/<slug>, one company's problems) or #changelog, else Settings.
const HASH = /^#(progress|companies|changelog)(?:\/([a-z0-9-]+))?$/;
const tabFromHash = () => (HASH.exec(location.hash) || [null, 'settings'])[1];
const companyFromHash = () => (HASH.exec(location.hash) || [])[2] || null;
// Keeps the open company in the address, so a reload or a shared link comes back to it.
const companyNavigated = (slug) => {
  if (document.body.dataset.tab !== 'companies') return;
  const url = slug ? `#companies/${slug}` : '#companies';
  if (location.hash !== url) history.replaceState(null, '', url);
};

function selectTab(name, { focus = false, push = true } = {}) {
  for (const tab of TABS) {
    const button = $(`tab-${tab}`);
    const on = tab === name;
    button.setAttribute('aria-selected', String(on));
    button.tabIndex = on ? 0 : -1;
    $(`panel-${tab}`).hidden = !on;
    if (on && focus) button.focus();
  }
  document.body.dataset.tab = name;
  document.title = `MyLeet: ${TAB_TITLE[name]}`;
  if ($('page-sub')) $('page-sub').textContent = subtitle(name);
  if (push) {
    const url = name === 'progress' || name === 'companies' || name === 'changelog' ? `#${name}` : `${location.pathname}${location.search}`;
    history.replaceState(null, '', url);
  }
  if (name === 'changelog') showChangelog($('panel-changelog'));
  // A tab click keeps the company that was open; an address names its own.
  if (name === 'companies') showCompanies($('panel-companies'), { slug: push ? undefined : companyFromHash(), navigate: companyNavigated });
  if (name === 'progress') {
    if (!built) build();
    else layoutView();
  } else if (openTopic) {
    closeDrawer({ restore: false });
  }
}

function wireTabs() {
  for (const tab of TABS) $(`tab-${tab}`).addEventListener('click', () => selectTab(tab));
  document.querySelector('.tabs').addEventListener('keydown', (event) => {
    const i = TABS.indexOf(document.body.dataset.tab);
    let next = null;
    if (event.key === 'ArrowRight') next = TABS[(i + 1) % TABS.length];
    else if (event.key === 'ArrowLeft') next = TABS[(i - 1 + TABS.length) % TABS.length];
    else if (event.key === 'Home') next = TABS[0];
    else if (event.key === 'End') next = TABS[TABS.length - 1];
    if (!next) return;
    event.preventDefault();
    selectTab(next, { focus: true });
  });
  window.addEventListener('hashchange', () => selectTab(tabFromHash(), { push: false }));
  selectTab(tabFromHash(), { push: false });
}

// ---- the tab's content -----------------------------------------------------

const isGraph = () => ROADMAP.kind === 'graph';
// What the list calls one of its groups: topic, category, week or section.
const noun = () => (bySubject() ? 'subject' : ROADMAP.groupNoun || 'group');
const nouns = (word) => (word.endsWith('y') ? `${word.slice(0, -1)}ies` : `${word}s`);
const plural = (n, word) => `${n.toLocaleString()} ${n === 1 ? word : nouns(word)}`;

function build() {
  built = true;
  const panel = $('panel-progress');
  panel.textContent = '';
  panel.append(
    h('section', { class: 'card summary', id: 'summary', 'aria-labelledby': 'summary-heading' }),
    h(
      'section',
      { class: 'card roadmap', 'aria-labelledby': 'roadmap-heading' },
      h('h2', { class: 'sr-only', id: 'roadmap-heading' }),
      h('div', { class: 'view-bar', id: 'view-bar', hidden: true }),
      h('div', { class: 'canvas', id: 'canvas' })
    )
  );
  const backdrop = h('div', { class: 'backdrop', id: 'backdrop', hidden: true, onclick: () => closeDrawer() });
  const drawer = h('aside', { class: 'drawer', id: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'drawer-title', hidden: true });
  drawer.addEventListener('keydown', drawerKeys);
  document.body.append(backdrop, drawer);
  new ResizeObserver(() => layoutView()).observe($('canvas'));
  render();
}

function render() {
  if (!built) return;
  renderSummary();
  renderView();
  if (openTopic) renderDrawer();
}

// ---- the list choice -------------------------------------------------------

// The canvas shows one list at a time; switching lists builds it anew.
function useList(id) {
  const list = listById(id);
  if (list.id === activeId && ROADMAP === list) return false;
  activeId = list.id;
  ROADMAP = list;
  if (openTopic) closeDrawer({ restore: false });
  metrics = null;
  if (built) $('canvas').textContent = '';
  if (document.body.dataset.tab === 'progress' && $('page-sub')) $('page-sub').textContent = subtitle('progress');
  return true;
}

async function chooseList(id) {
  const before = activeId;
  if (!useList(id)) return;
  notice = '';
  render();
  if (!(await ask({ type: 'lc-tutor:set-list', list: activeId }))) {
    useList(before);
    notice = 'The extension did not save your list. Reload the page and try again.';
    render();
  }
}

// "Group by": the list's own groups or subjects, as native radios drawn as
// one segmented control. Only for a list that has subjects.
function renderViewBar() {
  const bar = $('view-bar');
  bar.hidden = !ROADMAP.subjects;
  if (!ROADMAP.subjects) return;
  const own = ROADMAP.groupNoun || 'group';
  const options = [
    ['list', own[0].toUpperCase() + own.slice(1)],
    ['subject', 'Subject'],
  ];
  if (bar.dataset.list !== ROADMAP.id) {
    bar.dataset.list = ROADMAP.id;
    bar.textContent = '';
    bar.appendChild(
      h(
        'fieldset',
        { class: 'view-switch' },
        h('legend', { text: 'Group by' }),
        h(
          'span',
          { class: 'segments' },
          ...options.map(([value, label]) =>
            h(
              'label',
              { class: 'segment', 'data-view': value },
              h('input', { type: 'radio', name: 'progress-view', value, onchange: (e) => e.currentTarget.checked && chooseView(value) }),
              h('span', { text: label })
            )
          )
        )
      )
    );
  }
  const current = bySubject() ? 'subject' : 'list';
  for (const input of bar.querySelectorAll('input')) {
    const on = input.value === current;
    if (input.checked !== on) input.checked = on;
    input.closest('.segment').toggleAttribute('data-selected', on);
  }
}

function chooseView(value) {
  views = { ...views, [ROADMAP.id]: value };
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify(views));
  } catch {
    // Not remembered; this page still shows it.
  }
  if (openTopic) closeDrawer({ restore: false });
  $('canvas').textContent = '';
  render();
}

function renderView() {
  renderViewBar();
  const canvas = $('canvas');
  canvas.dataset.kind = ROADMAP.kind;
  $('roadmap-heading').textContent = isGraph() ? 'Topics' : `${ROADMAP.title} ${nouns(noun())}`;
  if (isGraph()) {
    if (!$('graph')) {
      canvas.textContent = '';
      const graph = h('div', { class: 'graph', id: 'graph', role: 'group', 'aria-label': `${ROADMAP.title} topics` });
      graph.addEventListener('keydown', graphKeys);
      canvas.appendChild(graph);
    }
    renderGraph();
  } else {
    if (!$('groups') || $('groups').dataset.view !== (bySubject() ? 'subject' : 'list')) {
      canvas.textContent = '';
      const groups = h('div', { class: 'groups', id: 'groups', role: 'group', 'aria-label': `${ROADMAP.title} ${nouns(noun())}`, 'data-view': bySubject() ? 'subject' : 'list' });
      groups.addEventListener('keydown', groupKeys);
      canvas.appendChild(groups);
    }
    renderGroups();
  }
}

function layoutView() {
  if (built && isGraph()) layoutGraph();
}

function renderSummary() {
  const box = $('summary');
  const all = progress(ROADMAP, solvedSet());
  const counts = Object.fromEntries(LEVELS.map((l) => [l, { done: 0, total: 0 }]));
  for (const topic of ROADMAP.topics) {
    for (const p of topic.problems) {
      counts[p.difficulty].total += 1;
      if (solved[p.slug]) counts[p.difficulty].done += 1;
    }
  }
  const next = nextProblem();
  const menuHadFocus = document.activeElement && (document.activeElement.id === 'list-select' || document.activeElement.id === 'list-options');
  box.textContent = '';
  box.append(
    h(
      'div',
      { class: 'summary-head' },
      h(
        'h2',
        { id: 'summary-heading' },
        titleMenu()
      ),
      h(
        'div',
        { class: 'total-box' },
        // The card in the Tutor panel has no sync button, only the numbers.
        EMBED
          ? null
          : h(
              'div',
              { class: 'sync-group' },
              h('button', { type: 'button', class: 'btn sync-btn', id: 'sync-btn', onclick: () => syncFromLeetCode() }, 'Sync from LeetCode'),
              h('span', { class: 'sync-last', id: 'sync-last' })
            ),
        h('p', { class: 'total' }, h('span', { class: 'total-done', text: all.solved.toLocaleString() }), h('span', { class: 'total-of', text: ` / ${all.total.toLocaleString()} solved` })),
        EMBED ? null : h('p', { class: 'sync-status', id: 'sync-status', role: 'status', 'aria-live': 'polite' })
      )
    ),
    // One multi-colored bar; the split by difficulty is in each segment's tooltip
    // and in the bar's accessible name, not a row of its own.
    bar(all.solved, all.total, `${ROADMAP.title} solved: ${LEVELS.map((l) => `${l} ${counts[l].done} of ${counts[l].total}`).join(', ')}`, Object.fromEntries(LEVELS.map((l) => [l, counts[l].done]))),
    h(
      'div',
      { class: 'summary-foot' },
      next
        ? h(
            'p',
            { class: 'next-up' },
            h('span', { class: 'next-label', text: 'Next up' }),
            h('a', { href: problemUrl(next.slug), target: '_blank', rel: 'noopener noreferrer', text: next.title }),
            h('span', { class: 'next-in', text: 'in' }),
            h('button', { type: 'button', class: 'linkbtn', onclick: (e) => openDrawer(groupOf(next), e.currentTarget), text: topicById(groupOf(next)).title })
          )
        : h('p', { class: 'next-up done', text: `You have solved every problem on ${ROADMAP.title}.` })
    ),
  );
  if (notice) box.appendChild(h('p', { class: 'result', 'data-kind': 'error', role: 'alert', text: notice }));
  paintSync();
  if (menuHadFocus) $('list-select').focus();
}

// The title is a menu of the problem sets: a button showing the chosen name
// and a list under it, drawn by the page so it matches the rest of it (the
// browser's own menu cannot be styled). Arrow keys, Home, End, Enter, Escape
// and a click outside work as in a native one; the name is the button's own
// text, so the menu is as wide as the title.
const CHEVRON = () => icon([{ d: 'M4 6.5l4 4 4-4' }], 14);

function titleMenu() {
  const button = h(
    'button',
    { type: 'button', id: 'list-select', class: 'title-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-label': `Problem Sets: ${ROADMAP.title}`, 'data-value': ROADMAP.id },
    h('span', { class: 'title-text', text: ROADMAP.title }),
    CHEVRON()
  );
  const list = h(
    'ul',
    { class: 'title-list', role: 'listbox', id: 'list-options', 'aria-label': 'Problem Sets', tabindex: '-1', hidden: true },
    ...LISTS.map((l) =>
      h('li', { role: 'option', class: 'title-option', 'data-list': l.id, 'aria-selected': String(l.id === ROADMAP.id), id: `list-option-${l.id}`, text: l.title })
    )
  );
  const options = () => [...list.querySelectorAll('[role="option"]')];
  let active = LISTS.findIndex((l) => l.id === ROADMAP.id);
  const mark = (i) => {
    active = Math.max(0, Math.min(options().length - 1, i));
    options().forEach((o, n) => o.toggleAttribute('data-active', n === active));
    list.setAttribute('aria-activedescendant', options()[active].id);
    options()[active].scrollIntoView({ block: 'nearest' });
  };
  const close = ({ refocus = true } = {}) => {
    if (list.hidden) return;
    list.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    if (refocus) button.focus();
  };
  const outside = (e) => {
    if (!list.contains(e.target) && !button.contains(e.target)) close({ refocus: false });
  };
  const open = () => {
    list.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    mark(LISTS.findIndex((l) => l.id === ROADMAP.id));
    list.focus();
    document.addEventListener('pointerdown', outside, true);
  };
  const choose = (i) => {
    const id = LISTS[i].id;
    close();
    if (id !== ROADMAP.id) chooseList(id);
  };
  button.addEventListener('click', () => (list.hidden ? open() : close()));
  button.addEventListener('keydown', (e) => {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
      e.preventDefault();
      open();
    }
  });
  list.addEventListener('keydown', (e) => {
    const keys = { ArrowDown: () => mark(active + 1), ArrowUp: () => mark(active - 1), Home: () => mark(0), End: () => mark(LISTS.length - 1), Enter: () => choose(active), ' ': () => choose(active) };
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') close({ refocus: false });
    else if (keys[e.key]) {
      e.preventDefault();
      keys[e.key]();
    }
  });
  list.addEventListener('pointermove', (e) => {
    const i = options().indexOf(e.target.closest('[role="option"]'));
    if (i >= 0 && i !== active) mark(i);
  });
  list.addEventListener('click', (e) => {
    const i = options().indexOf(e.target.closest('[role="option"]'));
    if (i >= 0) choose(i);
  });
  return h('span', { class: 'title-menu' }, button, list);
}

// The node buttons, in reading order (row, then column) so Tab walks the
// graph top to bottom.
function renderGraph() {
  const graph = $('graph');
  const all = progress(ROADMAP, solvedSet());
  const next = nextProblem();
  const order = [...ROADMAP.topics].sort((a, b) => LAYOUT[a.id][1] - LAYOUT[b.id][1] || LAYOUT[a.id][0] - LAYOUT[b.id][0]);
  const existing = new Map([...graph.querySelectorAll('.node')].map((n) => [n.dataset.topic, n]));
  if (!graph.querySelector('svg.edges')) graph.appendChild(svg('svg', { class: 'edges', 'aria-hidden': 'true', focusable: 'false' }));
  for (const topic of order) {
    const stats = all.topics.find((t) => t.id === topic.id);
    let node = existing.get(topic.id);
    if (!node) {
      node = h(
        'button',
        { type: 'button', class: 'node', 'data-topic': topic.id, onclick: (e) => openDrawer(topic.id, e.currentTarget) },
        h('span', { class: 'node-title', text: SHORT[topic.id] || topic.title }),
        h('span', { class: 'node-meter' }, h('span', { class: 'node-bar' }), h('span', { class: 'node-count' })),
        h('span', { class: 'node-badge', text: 'Next', 'aria-hidden': 'true' })
      );
      graph.appendChild(node);
    }
    fillMeter(node.querySelector('.node-bar'), topic.problems, stats.total);
    node.querySelector('.node-count').textContent = `${stats.solved} / ${stats.total}`;
    const isNext = Boolean(next && next.topic === topic.id);
    node.toggleAttribute('data-next', isNext);
    node.toggleAttribute('data-complete', stats.complete);
    node.toggleAttribute('data-started', stats.solved > 0);
    node.setAttribute(
      'aria-label',
      `${topic.title}, ${stats.solved} of ${stats.total} solved${stats.complete ? ', complete' : ''}${isNext ? ', recommended next' : ''}`
    );
  }
  layoutGraph();
}

function layoutGraph() {
  const canvas = $('canvas');
  const graph = $('graph');
  if (!canvas || !graph || canvas.clientWidth === 0) return;
  const room = canvas.clientWidth;
  // In the card the size is picked from the room there is; below the smallest
  // layout it is scaled down to fit, so the whole graph is always in view.
  const m = room >= graphWidth(WIDE) ? WIDE : room >= graphWidth(COMPACT) || !EMBED ? COMPACT : CARD;
  const changed = metrics !== m;
  metrics = m;
  graph.dataset.size = m === WIDE ? 'wide' : m === COMPACT ? 'compact' : 'card';
  graph.style.zoom = EMBED ? String(Math.min(1, room / graphWidth(m))) : '';
  graph.style.width = `${graphWidth(m)}px`;
  graph.style.height = `${graphHeight(m)}px`;
  const [w, hgt] = m.node;
  const at = (id) => ({ x: m.pad + LAYOUT[id][0] * m.step[0], y: (m.top ?? m.pad) + LAYOUT[id][1] * m.step[1] });
  for (const node of graph.querySelectorAll('.node')) {
    const id = node.dataset.topic;
    const label = (m === CARD && CARD_SHORT[id]) || (m === COMPACT && COMPACT_SHORT[id]) || SHORT[id] || topicById(id).title;
    const title = node.querySelector('.node-title');
    if (title.textContent !== label) title.textContent = label;
    const p = at(id);
    node.style.left = `${p.x}px`;
    node.style.top = `${p.y}px`;
    node.style.width = `${w}px`;
    node.style.height = `${hgt}px`;
  }
  // Each line leaves its topic's bottom edge at the middle and comes into
  // the next one's top edge at the middle, as a smooth S-curve (a line that
  // skips a row passes through that row's empty columns).
  const edges = graph.querySelector('svg.edges');
  edges.setAttribute('width', graphWidth(m));
  edges.setAttribute('height', graphHeight(m));
  edges.setAttribute('viewBox', `0 0 ${graphWidth(m)} ${graphHeight(m)}`);
  edges.textContent = '';
  const started = new Set(progress(ROADMAP, solvedSet()).topics.filter((t) => t.solved > 0).map((t) => t.id));
  for (const [from, to] of ROADMAP.edges) {
    const a = at(from);
    const b = at(to);
    const x1 = a.x + w / 2;
    const y1 = a.y + hgt;
    const x2 = b.x + w / 2;
    const y2 = b.y;
    const bend = (y2 - y1) / 2;
    const d = `M${x1} ${y1} C${x1} ${y1 + bend} ${x2} ${y2 - bend} ${x2} ${y2}`;
    edges.appendChild(svg('path', { d, class: started.has(from) ? 'edge lit' : 'edge', 'data-from': from, 'data-to': to }));
  }
  if (changed) {
    // Narrow screens scroll the graph sideways: start with the topic to
    // work on next in view.
    const next = graph.querySelector('.node[data-next]') || graph.querySelector('.node');
    if (!EMBED && next && graphWidth(m) > canvas.clientWidth) {
      canvas.scrollLeft = Math.max(0, next.offsetLeft + w / 2 - canvas.clientWidth / 2);
    }
  }
}

// Arrow keys move between topics: to the nearest node in that direction.
function graphKeys(event) {
  const dirs = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
  const dir = dirs[event.key];
  const from = event.target.closest && event.target.closest('.node');
  if (!dir || !from) return;
  const [fx, fy] = LAYOUT[from.dataset.topic];
  let best = null;
  let bestScore = Infinity;
  for (const [id, [x, y]] of Object.entries(LAYOUT)) {
    const dx = x - fx;
    const dy = y - fy;
    const along = dx * dir[0] + dy * dir[1];
    if (along <= 0) continue;
    const across = Math.abs(dx * dir[1]) + Math.abs(dy * dir[0]);
    const score = along + across * 2;
    if (score < bestScore) {
      bestScore = score;
      best = id;
    }
  }
  if (!best) return;
  event.preventDefault();
  $('graph').querySelector(`.node[data-topic="${best}"]`).focus();
}

// ---- groups (every list without a roadmap graph) ---------------------------

// One card per group in the list's order, in a grid that fills the width:
// the group's number and title, its solved share, and how its problems split
// by difficulty (each part filled as far as it is solved).
function renderGroups() {
  const box = $('groups');
  const groups = shownGroups();
  const all = shownProgress();
  const next = nextProblem();
  const existing = new Map([...box.querySelectorAll('.group')].map((n) => [n.dataset.topic, n]));
  groups.forEach((topic, i) => {
    const stats = all.topics[i];
    let card = existing.get(topic.id);
    if (!card) {
      card = h(
        'button',
        { type: 'button', class: 'group', 'data-topic': topic.id, onclick: (e) => openDrawer(topic.id, e.currentTarget) },
        h('span', { class: 'group-head' }, h('span', { class: 'group-step', text: String(i + 1) }), h('span', { class: 'group-title', text: topic.title })),
        h('span', { class: 'node-meter' }, h('span', { class: 'node-bar' }), h('span', { class: 'node-count' })),
        h('span', { class: 'node-badge', text: 'Next', 'aria-hidden': 'true' })
      );
      box.appendChild(card);
    }
    const levels = [];
    for (const l of LEVELS) {
      const of = topic.problems.filter((p) => p.difficulty === l);
      const done = of.filter((p) => solved[p.slug]).length;
      if (of.length) levels.push(`${l} ${done} of ${of.length}`);
    }
    fillMeter(card.querySelector('.node-bar'), topic.problems, stats.total);
    card.querySelector('.node-count').textContent = `${stats.solved} / ${stats.total}`;
    const isNext = Boolean(next && groupOf(next) === topic.id);
    card.toggleAttribute('data-next', isNext);
    card.toggleAttribute('data-complete', stats.complete);
    card.toggleAttribute('data-started', stats.solved > 0);
    card.setAttribute(
      'aria-label',
      `${topic.title}, ${noun()} ${i + 1} of ${groups.length}, ${stats.solved} of ${stats.total} solved${stats.complete ? ', complete' : ''}${isNext ? ', recommended next' : ''}. ${levels.join(', ')}`
    );
  });
}

// Left and right step through the cards in the list's order (wrapping onto
// the next row), up and down go to the nearest card in that direction, Home
// and End to the first and last.
function groupKeys(event) {
  const from = event.target.closest && event.target.closest('.group');
  if (!from) return;
  const cards = [...$('groups').querySelectorAll('.group')];
  let target = null;
  if (event.key === 'Home') target = cards[0];
  else if (event.key === 'End') target = cards.at(-1);
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') target = cards[cards.indexOf(from) + (event.key === 'ArrowRight' ? 1 : -1)] || null;
  else {
    const dirs = { ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const dir = dirs[event.key];
    if (!dir) return;
    const centre = (n) => {
      const r = n.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    };
    const [fx, fy] = centre(from);
    let bestScore = Infinity;
    for (const card of cards) {
      if (card === from) continue;
      const [x, y] = centre(card);
      const along = (x - fx) * dir[0] + (y - fy) * dir[1];
      if (along <= 1) continue;
      const across = Math.abs((x - fx) * dir[1]) + Math.abs((y - fy) * dir[0]);
      const score = along + across * 2;
      if (score < bestScore) {
        bestScore = score;
        target = card;
      }
    }
  }
  if (!target) return;
  event.preventDefault();
  target.focus();
}

// ---- the side panel --------------------------------------------------------

function openDrawer(topicId, opener) {
  openTopic = topicId;
  returnFocus = opener || document.activeElement;
  renderDrawer();
  $('drawer').hidden = false;
  $('backdrop').hidden = false;
  if (!document.documentElement.classList.contains('drawer-open')) {
    const scrollbar = window.innerWidth - document.documentElement.clientWidth;
    document.documentElement.classList.add('drawer-open');
    document.body.style.paddingRight = scrollbar > 0 ? `${scrollbar}px` : '';
  }
  $('drawer-title').focus();
}

function closeDrawer({ restore = true } = {}) {
  if (!openTopic) return;
  openTopic = null;
  $('drawer').hidden = true;
  $('backdrop').hidden = true;
  document.documentElement.classList.remove('drawer-open');
  document.body.style.paddingRight = '';
  if (restore && returnFocus && returnFocus.isConnected) returnFocus.focus();
  returnFocus = null;
}

function drawerKeys(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeDrawer();
    return;
  }
  if (event.key !== 'Tab') return;
  // Focus stays in the side panel while it is open.
  const focusable = [...$('drawer').querySelectorAll('a[href], button:not(:disabled), [tabindex="0"]')];
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && (document.activeElement === first || document.activeElement === $('drawer-title'))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

// The title links to the problem on leetcode.com in a new tab; the last word
// and the little arrow never wrap apart.
function problemLink(p) {
  const cut = p.title.lastIndexOf(' ');
  return h(
    'a',
    { href: problemUrl(p.slug), target: '_blank', rel: 'noopener noreferrer' },
    cut > 0 ? p.title.slice(0, cut + 1) : null,
    h('span', { class: 'nowrap' }, cut > 0 ? p.title.slice(cut + 1) : p.title, ICONS.external())
  );
}

// Problems committed to the student's GitHub repo (Settings' GitHub card):
// the repo and, per slug, the folder holding it. Only folders recorded for
// the repo in use count, so a switch of repo hides the old links.
let gitHub = { repo: '', folders: {} };

function useGitHub(rawSync, rawSynced) {
  const sync = normalizeSyncSettings(rawSync);
  const synced = normalizeSynced(rawSynced);
  const folders = {};
  if (sync.repo && synced.repoId !== null && synced.repoId === sync.repoId) {
    for (const [slug, p] of Object.entries(synced.problems)) folders[slug] = p.folder;
  }
  gitHub = { repo: sync.repo, folders };
}

// The GitHub mark after a committed problem's title, to its folder.
function gitHubLink(p) {
  const folder = gitHub.folders[p.slug];
  if (!folder) return null;
  const path = folder.split('/').map(encodeURIComponent).join('/');
  return h(
    'a',
    { class: 'gh-link', href: `https://github.com/${gitHub.repo}/tree/HEAD/${path}`, target: '_blank', rel: 'noopener noreferrer', title: 'View on GitHub', 'aria-label': `${p.title} on GitHub` },
    ICONS.github()
  );
}

function renderDrawer() {
  const drawer = $('drawer');
  const topic = topicById(openTopic);
  const stats = shownProgress().topics.find((t) => t.id === topic.id);
  const next = nextProblem();
  // Keep focus on the same control across a redraw (a mark, a star).
  const active = document.activeElement;
  const keep = active && drawer.contains(active) ? { slug: active.dataset.slug, role: active.dataset.role, topic: active.dataset.prereq, title: active.id === 'drawer-title' } : null;
  // A graph's topic lists the topics that lead to it; a group lists the one
  // before it in the list's order; a subject has no order of its own, so it
  // lists neither.
  const place = ROADMAP.topics.indexOf(topic);
  const prereqs = isGraph() ? ROADMAP.edges.filter(([, to]) => to === topic.id).map(([from]) => topicById(from)) : ROADMAP.topics.slice(Math.max(0, place - 1), place);
  const all = shownProgress().topics;

  drawer.textContent = '';
  const head = h(
    'div',
    { class: 'drawer-head' },
    h('h2', { id: 'drawer-title', tabindex: '-1' }, topic.title, h('span', { class: 'drawer-count', text: ` (${stats.solved} / ${stats.total})` })),
    h('button', { type: 'button', class: 'iconbtn close', 'aria-label': 'Close', title: 'Close', onclick: () => closeDrawer() }, ICONS.close())
  );
  const body = h('div', { class: 'drawer-body' });
  const levelsDone = { Easy: 0, Medium: 0, Hard: 0 };
  for (const p of topic.problems) if (solved[p.slug]) levelsDone[p.difficulty] += 1;
  body.appendChild(bar(stats.solved, stats.total, `${topic.title} solved`, levelsDone));
  if (!bySubject()) {
    body.appendChild(h('h3', { text: isGraph() ? 'Prerequisites' : 'Comes after' }));
    body.appendChild(
      prereqs.length
        ? h(
            'div',
            { class: 'prereqs' },
            ...prereqs.map((p) => {
              const s = all.find((t) => t.id === p.id);
              return h(
                'button',
                { type: 'button', class: 'prereq', 'data-prereq': p.id, onclick: () => switchTopic(p.id) },
                h('span', { class: 'prereq-title', text: p.title }),
                h('span', { class: 'prereq-count', text: `${s.solved} / ${s.total}` })
              );

            })
          )
        : h('p', { class: 'hint', text: isGraph() ? 'None. This is where the roadmap starts.' : `Nothing. This is where ${ROADMAP.title} starts.` })
    );
  }
  const rows = topic.problems.map((p) => {
    const record = solved[p.slug];
    const isNext = Boolean(next && next.slug === p.slug);
    const when = record ? formatDate(record.at) : null;
    const tip = record ? (record.manual ? 'Marked solved by hand. Click to unmark.' : record.synced ? 'Synced from LeetCode. Click to unmark.' : `Accepted${when ? ` on ${when}` : ''}. Click to unmark.`) : 'Click to mark solved.';
    return h(
      'tr',
      { 'data-slug': p.slug, 'data-solved': record ? '' : null, 'data-next': isNext ? '' : null },
      h(
        'td',
        { class: 'col-status' },
        h('button', { type: 'button', class: 'mark', 'data-slug': p.slug, 'data-role': 'mark', 'aria-pressed': String(Boolean(record)), 'aria-label': `${p.title} solved`, title: tip, onclick: () => toggleSolved(p.slug) }, ICONS.check())
      ),
      h(
        'td',
        { class: 'col-star' },
        h('button', { type: 'button', class: 'star', 'data-slug': p.slug, 'data-role': 'star', 'aria-pressed': String(Boolean(starred[p.slug])), 'aria-label': `Star ${p.title}`, title: starred[p.slug] ? 'Unstar' : 'Star to come back to it', onclick: () => toggleStar(p.slug) }, ICONS.star())
      ),
      h(
        'td',
        { class: 'col-title' },
        problemLink(p),
        gitHubLink(p),
        isNext ? h('span', { class: 'next-pill', text: 'Next' }) : null
      ),
      h('td', { class: 'col-diff' }, difficulty(p.difficulty))
    );
  });
  body.appendChild(
    h(
      'table',
      { class: 'problems' },
      h('caption', { class: 'sr-only', text: `${topic.title} problems` }),
      h(
        'thead',
        {},
        h('tr', {}, h('th', { scope: 'col', class: 'col-status', text: 'Status' }), h('th', { scope: 'col', class: 'col-star', text: 'Star' }), h('th', { scope: 'col', class: 'col-title', text: 'Problem' }), h('th', { scope: 'col', class: 'col-diff', text: 'Difficulty' }))
      ),
      h('tbody', {}, ...rows)
    )
  );
  drawer.append(head, body);

  if (keep) {
    let target = null;
    if (keep.title) target = $('drawer-title');
    else if (keep.slug && keep.role) target = drawer.querySelector(`[data-role="${keep.role}"][data-slug="${keep.slug}"]`);
    else if (keep.topic) target = drawer.querySelector(`[data-prereq="${keep.topic}"]`);
    if (target) target.focus();
  }
}

function switchTopic(id) {
  openTopic = id;
  renderDrawer();
  $('drawer-title').focus();
  $('drawer').scrollTop = 0;
}

// ---- changes ---------------------------------------------------------------

async function ask(message) {
  try {
    const answer = await api.runtime.sendMessage(message);
    return Boolean(answer && answer.ok === true);
  } catch {
    return false;
  }
}

// "Sync from LeetCode": the worker asks a LeetCode problem tab (an open one,
// or one it opens in the background and closes again) for every problem the
// account has accepted and adds the ones not marked here. It never removes one.
function syncText(answer) {
  if (!answer || typeof answer !== 'object') return 'Could not sync. Reload this page and try again.';
  if (answer.ok) {
    if (!answer.added) return `Up to date: ${plural(answer.total, 'problem')} solved on LeetCode.`;
    return `Added ${plural(answer.added, 'problem')} from LeetCode (${answer.total.toLocaleString()} solved there).`;
  }
  if (answer.reason === 'no-tab') return 'Could not open LeetCode. Check your connection, then sync again.';
  if (answer.reason === 'signed-out') return 'Sign in to LeetCode, then sync again.';
  return 'LeetCode did not answer. Try again in a moment.';
}

// The sync button and its result live in the summary, which is redrawn
// often, so what they show is kept here. The result is the button's colour
// (green: it worked, red: it did not) for a few seconds; the words go to the
// button's tip and to a screen reader's status line. Why a sync failed is
// also shown beside the button, in place of "Last synced", until the next
// sync starts.
let syncing = false;
let syncNote = '';
let syncResult = '';
let syncError = '';
let syncTimer = 0;

// Whether LeetCode is signed in, as a problem tab last reported it:
// 'signed-in', 'signed-out', or 'unknown' (no problem tab open, or it would
// not say). Signed out turns the button red and keeps it that way (and
// disabled) until LeetCode is signed in again; unknown leaves it usable, and
// pressing it explains what is missing.
const SIGNED_OUT_LABEL = 'LeetCode not logged in';
const SIGNED_OUT_TIP = 'Sign in to LeetCode in a problem tab, then this button works again.';
let loginState = 'unknown';
let syncedAt = '';

// "Last synced 5 min ago", from the time the worker stored at the last merge.
function lastSyncedText(iso, nowMs = Date.now()) {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 'Never synced';
  const minutes = Math.max(0, Math.floor((nowMs - then) / 60000));
  if (minutes < 1) return 'Last synced just now';
  if (minutes < 60) return `Last synced ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Last synced ${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `Last synced ${days} ${days === 1 ? 'day' : 'days'} ago`;
}

function paintSync() {
  const button = $('sync-btn');
  const status = $('sync-status');
  const last = $('sync-last');
  const out = loginState === 'signed-out';
  if (button) {
    button.disabled = syncing || out;
    button.textContent = out ? SIGNED_OUT_LABEL : 'Sync from LeetCode';
    if (out) button.dataset.login = 'out';
    else delete button.dataset.login;
    if (syncResult) button.dataset.result = syncResult;
    else delete button.dataset.result;
    const tip = out ? SIGNED_OUT_TIP : syncNote;
    if (tip) button.title = tip;
    else button.removeAttribute('title');
  }
  if (status) status.textContent = out ? SIGNED_OUT_LABEL : syncNote;
  if (last) {
    const error = syncError && !out ? syncError : '';
    last.textContent = error || lastSyncedText(syncedAt);
    if (error) last.dataset.result = 'fail';
    else delete last.dataset.result;
    const when = Date.parse(syncedAt);
    if (error || Number.isNaN(when)) last.removeAttribute('title');
    else last.title = new Date(when).toLocaleString();
  }
}

// Asks the worker (which asks a problem tab) whether LeetCode is signed in.
async function refreshLogin() {
  let answer = null;
  try {
    answer = await api.runtime.sendMessage({ type: 'lc-tutor:login-state' });
  } catch {
    answer = null;
  }
  const next = answer && answer.ok === true && (answer.state === 'signed-out' || answer.state === 'signed-in') ? answer.state : 'unknown';
  if (next !== loginState) loginState = next;
  paintSync();
}

async function syncFromLeetCode() {
  if (syncing) return;
  syncing = true;
  syncResult = '';
  syncError = '';
  syncNote = 'Syncing...';
  clearTimeout(syncTimer);
  paintSync();
  let answer = null;
  try {
    answer = await api.runtime.sendMessage({ type: 'lc-tutor:sync-now' });
  } catch {
    answer = null;
  }
  syncing = false;
  syncNote = syncText(answer);
  syncResult = answer && answer.ok === true ? 'ok' : 'fail';
  syncError = syncResult === 'fail' ? syncNote : '';
  if (answer && answer.ok === true) loginState = 'signed-in';
  else if (answer && answer.reason === 'signed-out') loginState = 'signed-out';
  paintSync();
  syncTimer = setTimeout(() => {
    syncResult = '';
    syncNote = '';
    paintSync();
  }, 5000);
}

// The screen changes at once; the worker's write then comes back through
// storage.onChanged. If it fails, the screen takes what storage holds (not
// a copy from before the click, which would undo a later change that was
// saved) with a note.
const NOT_SAVED = 'The extension did not save that change. Try again.';

async function reloadMarks() {
  try {
    const stored = await api.storage.local.get([SOLVED_KEY, STARRED_KEY]);
    solved = normalizeSolved(stored[SOLVED_KEY]);
    starred = normalizeStarred(stored[STARRED_KEY]);
  } catch {
    // Storage cannot be read either: what the screen shows stays.
  }
}

async function toggleSolved(slug) {
  const on = !solved[slug];
  solved = { ...solved };
  if (on) solved[slug] = { at: new Date().toISOString(), count: 0, manual: true };
  else delete solved[slug];
  notice = '';
  render();
  if (!(await ask({ type: 'lc-tutor:solved-set', slug, solved: on }))) {
    await reloadMarks();
    notice = NOT_SAVED;
    render();
  }
}

async function toggleStar(slug) {
  const on = !starred[slug];
  starred = { ...starred };
  if (on) starred[slug] = true;
  else delete starred[slug];
  notice = '';
  render();
  if (!(await ask({ type: 'lc-tutor:star-set', slug, starred: on }))) {
    await reloadMarks();
    notice = NOT_SAVED;
    render();
  }
}

async function load() {
  try {
    const stored = await api.storage.local.get([SOLVED_KEY, STARRED_KEY, ACTIVE_LIST_KEY, SYNCED_AT_KEY, BAR_STYLE_KEY, GITHUB_SYNC_KEY, GITHUB_SYNCED_KEY]);
    useGitHub(stored[GITHUB_SYNC_KEY], stored[GITHUB_SYNCED_KEY]);
    barStyle = normalizeBarStyle(stored[BAR_STYLE_KEY]);
    solved = normalizeSolved(stored[SOLVED_KEY]);
    starred = normalizeStarred(stored[STARRED_KEY]);
    syncedAt = typeof stored[SYNCED_AT_KEY] === 'string' ? stored[SYNCED_AT_KEY] : '';
    useList(stored[ACTIVE_LIST_KEY]);
  } catch {
    solved = {};
    starred = {};
  }
  render();
}

api.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (SOLVED_KEY in changes) solved = normalizeSolved(changes[SOLVED_KEY].newValue);
  if (STARRED_KEY in changes) starred = normalizeStarred(changes[STARRED_KEY].newValue);
  const styleChanged = BAR_STYLE_KEY in changes && barStyle !== normalizeBarStyle(changes[BAR_STYLE_KEY].newValue);
  if (styleChanged) barStyle = normalizeBarStyle(changes[BAR_STYLE_KEY].newValue);
  if (SYNCED_AT_KEY in changes) {
    const value = changes[SYNCED_AT_KEY].newValue;
    syncedAt = typeof value === 'string' ? value : '';
    paintSync();
  }
  // The list chosen here, in another tab, or from a Tutor card.
  const listChanged = ACTIVE_LIST_KEY in changes && useList(changes[ACTIVE_LIST_KEY].newValue);
  const gitHubChanged = GITHUB_SYNC_KEY in changes || GITHUB_SYNCED_KEY in changes;
  if (gitHubChanged) {
    api.storage.local.get([GITHUB_SYNC_KEY, GITHUB_SYNCED_KEY]).then((stored) => {
      useGitHub(stored[GITHUB_SYNC_KEY], stored[GITHUB_SYNCED_KEY]);
      render();
    }, () => {});
  }
  if (SOLVED_KEY in changes || STARRED_KEY in changes || listChanged || styleChanged) render();
});

// The stored list first, so the tab never draws NeetCode 150 for a moment
// before the list actually chosen.
await load();
if (EMBED) {
  // The popup's header holds the tabs; it asks for one in the address and by message.
  const showEmbedTab = (name) => {
    $('panel-progress').hidden = name !== 'progress';
    $('panel-companies').hidden = name !== 'companies';
    document.body.dataset.tab = name;
    if (name === 'companies') showCompanies($('panel-companies'), { defaultToLast: true });
    else if (!built) build();
    else layoutView();
  };
  const first = new URLSearchParams(location.search).get('tab');
  showEmbedTab(first === 'companies' ? 'companies' : 'progress');
  window.addEventListener('message', (event) => {
    if (event.source === parent && event.data && event.data.type === 'lc-progress-card-tab' && (event.data.tab === 'progress' || event.data.tab === 'companies')) showEmbedTab(event.data.tab);
  });
  // Escape with no problem drawer open asks the panel to close the card.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented && !openTopic) parent.postMessage({ type: 'lc-progress-card-close' }, '*');
  });
} else {
  wireTabs();
}

// Keep the button honest: ask whether LeetCode is signed in now, whenever the
// page comes back into view, and every 30 seconds while it is open (the same
// tick keeps "Last synced 5 min ago" current).
if (!EMBED) {
  refreshLogin();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshLogin();
  });
  window.addEventListener('focus', () => refreshLogin());
  setInterval(() => {
    if (!document.hidden) refreshLogin();
  }, 30000);
}
