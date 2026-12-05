// extension/shared/github-sync.js - commits the student's LeetCode
// submissions to their own GitHub repo, once they connected one in Settings.
//
// Sign-in is GitHub's device flow: Settings shows a short code, the student
// enters it on github.com, and the worker receives a user token. Only the
// app's public client id ships in the extension, never a client secret.
// The browser asks for github.com and api.github.com access (optional host
// permissions) when Connect is clicked, so nobody who never connects is asked.
// Connected with a repo chosen means commits are on; Disconnect turns them off.
//
// Storage (storage.local):
//   githubAuth:    { token, refreshToken?, expiresAt?, login, userId, avatarUrl }
//                  The token is only ever sent to GitHub, never to a page.
//   githubPending: { deviceCode, userCode, verificationUri, expiresAt, interval }
//                  while a sign-in waits for the student on github.com.
//   githubSync:    { repo: "owner/name", repoId, private, mode, lastCommit, failed, want }
//                  The repo is followed by its id, so a rename on GitHub is
//                  picked up at the next commit. mode is "accepted" (accepted
//                  submissions only) or "all" (every judged submission).
//                  want is a repo picked in Settings that MyLeet cannot reach
//                  yet: it is adopted as soon as the student grants access.
//   githubSynced:  { repoId, problems: { [slug]: { folder, number, title, difficulty, langs } }, skipped: [slug] }
//                  What the chosen repo holds, for the unsynced count and
//                  the Problem Sets mark. Rebuilt from the repo's own files
//                  when a repo is chosen and at every commit (the root README
//                  index is always written from the repo's tree, never from
//                  this map alone).
//   githubQueue:   [{ slug, subs, at, tries }] commits that failed, retried
//                  on a timer (scheduleRetry, the worker's alarm) with
//                  backoff while the queue is not empty, and also when
//                  Settings opens, at the next commit and at Sync all.
//   githubBulk:    { running, slugs, index, done, total, at } a Sync all run.
//
// What a problem becomes in the repo (one commit each time):
//   README.md                          index of every problem in the repo
//   <number>-<slug>/solution.<ext>     the newest accepted code, per language
//   <number>-<slug>/README.md          title, link, difficulty, topics, stats
//   <number>-<slug>/attempts/<date>-<id>-<status>.<ext>
//                                      every judged submission ("all" mode)
// A commit that would change nothing but README files (LeetCode's moving
// "beats N%" stats, the index) is skipped. The Tutor's notes are never sent.
//
// Messages the worker answers (handleMessage):
//   from the extension's own pages (Settings):
//     lc-tutor:github-state        what the GitHub card shows ({ refresh } re-reads GitHub)
//     lc-tutor:github-connect      starts the device flow
//     lc-tutor:github-poll         asks GitHub once whether the code was entered
//     lc-tutor:github-cancel       forgets a waiting sign-in
//     lc-tutor:github-disconnect   forgets the token and stops commits
//     lc-tutor:github-repos        the student's repos, each { name, ok, private }
//     lc-tutor:github-use          { repo } commit to this repo (or ask for access)
//     lc-tutor:github-create       { name } a new private repo, then use it
//     lc-tutor:github-visibility   { private }
//     lc-tutor:github-mode         { mode: "accepted" | "all" }
//     lc-tutor:github-sync-all     commits every solved problem not in the repo yet
//     lc-tutor:github-sync-stop    stops that after the current problem
//   from a problem tab (content.js):
//     lc-tutor:github-wants        { accepted } whether to read a judged submission
//     lc-tutor:github-upload       { slug, submission } the page's own problem
//     lc-tutor:github-bulk-next    the next problem of a Sync all run
//     lc-tutor:github-bulk-upload  { slug, submissions } that problem's submissions
//
// Pure JavaScript with no Node API (extension/shared.test.js checks that).

import { SOLVED_KEY, normalizeSolved } from './solved.js';

// The "MyLeet for LeetCode" GitHub App (github.com/apps/myleet-for-leetcode):
// device flow on, no webhook, repository permissions Contents, Administration
// and Repository creation (read and write). A client id is public; the app
// has no client secret in the extension.
export const GITHUB_CLIENT_ID = 'Iv23liWneIoQFzmGfRP0';
// The app's slug on github.com, for the "give MyLeet access" page.
export const GITHUB_APP_SLUG = 'myleet-for-leetcode';

export const GITHUB_AUTH_KEY = 'githubAuth';
export const GITHUB_PENDING_KEY = 'githubPending';
export const GITHUB_SYNC_KEY = 'githubSync';
export const GITHUB_SYNCED_KEY = 'githubSynced';
export const GITHUB_QUEUE_KEY = 'githubQueue';
export const GITHUB_BULK_KEY = 'githubBulk';
export const GITHUB_ORIGINS = ['https://github.com/*', 'https://api.github.com/*'];
export const DEFAULT_REPO_NAME = 'myleet-submissions';
const API = 'https://api.github.com';
const STORE_URL = 'https://chromewebstore.google.com/detail/klolbndoiokcflamiielknjgoojjkbdc';

const MAX_CODE = 200_000;
// How long one GitHub request (answer and body) may take. Its answers are
// small, so a request still going after this is stuck, and everything queued
// behind it (the next commit, a Settings refresh) would wait forever.
export const REQUEST_TIMEOUT_MS = 30_000;
// Minutes before a failed commit is tried again, by how many tries it has
// had: soon after a short outage, then at most once an hour.
export const RETRY_MINUTES = [1, 2, 5, 15, 30, 60];
const MAX_QUEUE = 50;
const MAX_SUBS = 50;
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// LeetCode's language ids and the file extension each one is saved with.
export const LANGUAGE_EXTENSIONS = {
  cpp: 'cpp', java: 'java', python: 'py', python3: 'py', c: 'c', csharp: 'cs', javascript: 'js',
  typescript: 'ts', php: 'php', swift: 'swift', kotlin: 'kt', dart: 'dart', golang: 'go', ruby: 'rb',
  scala: 'scala', rust: 'rs', racket: 'rkt', erlang: 'erl', elixir: 'ex', mysql: 'sql', mssql: 'sql',
  oraclesql: 'sql', postgresql: 'sql', pythondata: 'py', pandas: 'py', bash: 'sh', cangjie: 'cj',
};

// LeetCode's judge status codes.
export const STATUS_NAMES = {
  10: 'Accepted', 11: 'Wrong Answer', 12: 'Memory Limit Exceeded', 13: 'Output Limit Exceeded',
  14: 'Time Limit Exceeded', 15: 'Runtime Error', 16: 'Internal Error', 20: 'Compile Error', 21: 'Unknown Error',
};

export const isSlugName = (value) => typeof value === 'string' && value.length <= 120 && SLUG_RE.test(value);

export function isRepoName(value) {
  return typeof value === 'string' && REPO_RE.test(value) && !value.split('/')[1].startsWith('.');
}

// A name for a new repo (no owner part).
export function isNewRepoName(value) {
  return typeof value === 'string' && REPO_NAME_RE.test(value) && !value.startsWith('.') && value !== '..';
}

export function isBranchName(value) {
  return typeof value === 'string' && BRANCH_RE.test(value) && !value.includes('..') && !value.startsWith('/') && !value.endsWith('/') && !value.endsWith('.lock');
}

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const githubUrl = (value) => (typeof value === 'string' && value.startsWith('https://github.com/') ? value.slice(0, 500) : '');

export function normalizeSyncSettings(raw) {
  const r = isObject(raw) ? raw : {};
  const out = {
    repo: isRepoName(r.repo) ? r.repo : '',
    repoId: Number.isSafeInteger(r.repoId) && r.repoId > 0 ? r.repoId : null,
    private: typeof r.private === 'boolean' ? r.private : null,
    mode: r.mode === 'all' ? 'all' : 'accepted',
    lastCommit: null,
    failed: null,
    want: isRepoName(r.want) ? r.want : '',
  };
  const last = r.lastCommit;
  if (isObject(last) && typeof last.at === 'string' && typeof last.title === 'string') {
    out.lastCommit = { at: last.at, title: last.title.slice(0, 200), url: githubUrl(last.url) };
  }
  const failed = r.failed;
  if (isObject(failed) && typeof failed.at === 'string') {
    out.failed = { at: failed.at, error: text(failed.error, 300), retryAt: typeof failed.retryAt === 'string' ? failed.retryAt : '' };
  }
  return out;
}

export function normalizeSynced(raw) {
  const r = isObject(raw) ? raw : {};
  const problems = {};
  if (isObject(r.problems)) {
    for (const [slug, p] of Object.entries(r.problems)) {
      if (!isSlugName(slug) || !isObject(p) || typeof p.folder !== 'string') continue;
      problems[slug] = {
        folder: p.folder.slice(0, 140),
        number: text(p.number, 20),
        title: text(p.title, 200) || slug,
        difficulty: ['Easy', 'Medium', 'Hard'].includes(p.difficulty) ? p.difficulty : '',
        langs: Array.isArray(p.langs) ? p.langs.filter((l) => typeof l === 'string' && Object.hasOwn(LANGUAGE_EXTENSIONS, l)).slice(0, 30) : [],
      };
    }
  }
  return {
    repoId: Number.isSafeInteger(r.repoId) ? r.repoId : null,
    problems,
    skipped: Array.isArray(r.skipped) ? r.skipped.filter(isSlugName).slice(0, 6000) : [],
  };
}

// LeetCode's submissionDetails answer, checked and trimmed to what is saved.
// Returns null when something needed is missing. A submission that was not
// accepted keeps its judge status ("Wrong Answer", ...).
export function normalizeSubmission(raw) {
  if (!isObject(raw)) return null;
  const q = raw.question;
  const lang = isObject(raw.lang) ? raw.lang : {};
  if (!isObject(q) || !isSlugName(q.titleSlug)) return null;
  if (typeof raw.code !== 'string' || !raw.code.trim() || raw.code.length > MAX_CODE) return null;
  const langId = typeof lang.name === 'string' ? lang.name.toLowerCase() : '';
  if (!Object.hasOwn(LANGUAGE_EXTENSIONS, langId)) return null;
  const code = Number(raw.statusCode);
  if (!Object.hasOwn(STATUS_NAMES, code)) return null;
  const number = text(q.questionFrontendId, 20).trim();
  const pct = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? Math.round(v * 100) / 100 : null);
  const ts = Number(raw.timestamp);
  const id = String(raw.submissionId ?? raw.id ?? '');
  return {
    id: /^\d{1,20}$/.test(id) ? id : '',
    slug: q.titleSlug,
    number,
    title: text(q.title, 200).trim() || q.titleSlug,
    difficulty: ['Easy', 'Medium', 'Hard'].includes(q.difficulty) ? q.difficulty : '',
    topics: Array.isArray(q.topicTags) ? q.topicTags.map((t) => text(t && t.name, 60).trim()).filter(Boolean).slice(0, 20) : [],
    lang: langId,
    langName: text(lang.verboseName, 40).trim() || langId,
    code: raw.code,
    accepted: code === 10,
    status: STATUS_NAMES[code],
    runtime: text(raw.runtimeDisplay, 40).trim(),
    runtimePercentile: pct(raw.runtimePercentile),
    memory: text(raw.memoryDisplay, 40).trim(),
    memoryPercentile: pct(raw.memoryPercentile),
    timestamp: Number.isFinite(ts) && ts > 0 ? ts : null,
  };
}

// "0001-two-sum" for a numbered problem, the slug alone otherwise.
export function folderName(sub) {
  if (/^\d{1,5}$/.test(sub.number)) return `${sub.number.padStart(4, '0')}-${sub.slug}`;
  return sub.slug;
}

// The day the student submitted on, in their own time zone (a 7 pm
// submission in New York is that day, not the next one in UTC).
export function localDate(sub, now = new Date()) {
  const d = new Date(sub.timestamp ? sub.timestamp * 1000 : now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const withNewline = (code) => (code.endsWith('\n') ? code : `${code}\n`);
const statusSlug = (status) => status.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const newestFirst = (a, b) => (b.timestamp || 0) - (a.timestamp || 0);

// The files one problem's submissions become. `mode` "all" adds every
// submission under attempts/. Returns { folder, files, langs, best }.
export function problemFiles(subs, mode, now = new Date()) {
  const sorted = [...subs].sort(newestFirst);
  const accepted = sorted.filter((s) => s.accepted);
  const best = accepted[0] || sorted[0];
  const folder = folderName(best);
  const files = [];
  const langs = [];
  for (const sub of accepted) {
    if (langs.includes(sub.lang)) continue;
    langs.push(sub.lang);
    files.push({ path: `${folder}/solution.${LANGUAGE_EXTENSIONS[sub.lang]}`, content: withNewline(sub.code) });
  }
  if (mode === 'all') {
    for (const sub of sorted) {
      const id = sub.id ? `-${sub.id}` : '';
      files.push({ path: `${folder}/attempts/${localDate(sub, now)}${id}-${statusSlug(sub.status)}.${LANGUAGE_EXTENSIONS[sub.lang]}`, content: withNewline(sub.code) });
    }
  }
  if (files.length) files.push({ path: `${folder}/README.md`, content: renderReadme(best, now) });
  return { folder, files, langs, best };
}

const mdEscape = (s) => s.replace(/([\\`*_[\]|<>#])/g, '\\$1');

export function renderReadme(sub, now = new Date()) {
  const heading = sub.number ? `${sub.number}. ${sub.title}` : sub.title;
  const stat = (value, pct) => (value ? (pct === null ? value : `${value}, beats ${pct}%`) : '-');
  const lines = [
    `# ${mdEscape(heading)}`,
    '',
    [sub.difficulty, `[View on LeetCode](https://leetcode.com/problems/${sub.slug}/)`].filter(Boolean).join(' · '),
    '',
  ];
  if (sub.topics.length) lines.push(`**Topics:** ${sub.topics.map(mdEscape).join(', ')}`, '');
  lines.push(
    `| Language | Result | Runtime | Memory | Date |`,
    '| --- | --- | --- | --- | --- |',
    `| ${mdEscape(sub.langName)} | ${sub.status} | ${stat(sub.runtime, sub.runtimePercentile)} | ${stat(sub.memory, sub.memoryPercentile)} | ${localDate(sub, now)} |`,
    '',
    `Saved by [MyLeet](${STORE_URL}).`,
    ''
  );
  return lines.join('\n');
}

// The repo's root README: every problem in it, by number.
export function renderIndex(problems) {
  const rows = Object.entries(problems).sort(([sa, a], [sb, b]) => {
    const na = /^\d+$/.test(a.number) ? Number(a.number) : Infinity;
    const nb = /^\d+$/.test(b.number) ? Number(b.number) : Infinity;
    return na - nb || sa.localeCompare(sb);
  });
  const counts = { Easy: 0, Medium: 0, Hard: 0 };
  for (const [, p] of rows) if (counts[p.difficulty] !== undefined) counts[p.difficulty] += 1;
  const lines = [
    '# LeetCode submissions',
    '',
    `${rows.length} problem${rows.length === 1 ? '' : 's'}: ${counts.Easy} easy, ${counts.Medium} medium, ${counts.Hard} hard. Saved by [MyLeet](${STORE_URL}).`,
    '',
    '| # | Problem | Difficulty | Languages |',
    '| --- | --- | --- | --- |',
  ];
  for (const [, p] of rows) {
    const langs = p.langs.map((l) => `[${l}](${encodeURI(`${p.folder}/solution.${LANGUAGE_EXTENSIONS[l]}`)})`).join(', ') || '-';
    lines.push(`| ${p.number || '-'} | [${mdEscape(p.title)}](${encodeURI(p.folder)}/) | ${p.difficulty || '-'} | ${langs} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export function commitMessage(subs, updated) {
  const sub = [...subs].sort(newestFirst)[0];
  const name = sub.number ? `${sub.number}. ${sub.title}` : sub.title;
  if (subs.length > 1) return `${updated ? 'Updated' : 'Added'} ${name} (${subs.length} submissions)`;
  if (!sub.accepted) return `Attempted ${name} (${sub.status}, ${sub.langName})`;
  return `${updated ? 'Updated' : 'Solved'} ${name} (${sub.langName})`;
}

// UTF-8 text as base64, for the contents API.
export function toBase64(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// The problems a repo's file list holds: "<folder>/solution.<ext>" files in
// folders named like folderName(), and folders with only "attempts/" files
// (all mode, never accepted).
export function problemsFromPaths(paths) {
  const problems = {};
  // Several LeetCode languages share an extension; the common one is meant.
  const extToLang = { py: 'python3', sql: 'mysql' };
  for (const [lang, ext] of Object.entries(LANGUAGE_EXTENSIONS)) if (!extToLang[ext]) extToLang[ext] = lang;
  const folderRe = '((?:(\\d{4,5})-)?([a-z0-9]+(?:-[a-z0-9]+)*))';
  const solutionRe = new RegExp(`^${folderRe}/solution\\.([a-z]+)$`);
  const attemptRe = new RegExp(`^${folderRe}/attempts/[^/]+\\.([a-z]+)$`);
  const add = (folder, number, slug) => problems[slug] || (problems[slug] = { folder, number: number ? String(Number(number)) : '', title: slug, difficulty: '', langs: [] });
  for (const path of paths) {
    const m = solutionRe.exec(path);
    if (m && extToLang[m[4]]) {
      const p = add(m[1], m[2], m[3]);
      if (!p.langs.includes(extToLang[m[4]])) p.langs.push(extToLang[m[4]]);
      continue;
    }
    const a = attemptRe.exec(path);
    if (a && extToLang[a[4]]) add(a[1], a[2], a[3]);
  }
  return problems;
}

// What the repo's root README (renderIndex) says about each problem folder:
// { [folder]: { number, title, difficulty } }. Rows it cannot read (the
// student edited the file) are left out, so their folder falls back to what
// else is known.
export function parseIndex(markdown) {
  const out = {};
  if (typeof markdown !== 'string') return out;
  const row = /^\| ([^|]*) \| \[((?:\\.|[^\]\\])*)\]\(([^)\s]+)\/\) \| (Easy|Medium|Hard|-) \|/;
  for (const line of markdown.split('\n')) {
    const m = row.exec(line);
    if (!m) continue;
    let folder;
    try {
      folder = decodeURI(m[3]);
    } catch {
      continue;
    }
    out[folder] = {
      number: m[1].trim() === '-' ? '' : m[1].trim(),
      title: m[2].replace(/\\([\\`*_[\]|<>#])/g, '$1').slice(0, 200),
      difficulty: m[4] === '-' ? '' : m[4],
    };
  }
  return out;
}

// Base64 (as GitHub sends a blob, with line breaks) back to UTF-8 text.
export function fromBase64(value) {
  const binary = atob(String(value).replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// The id git gives a file's content (SHA-1 of "blob <size>\0<content>"),
// to tell which files a commit would really change without asking GitHub.
export async function gitBlobSha(content) {
  const body = new TextEncoder().encode(content);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const isReadme = (path) => path === 'README.md' || path.endsWith('/README.md');

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// The worker's side. `storage` is { get(keys), set(items), remove(keys) },
// `fetch` the browser's fetch, `hasAccess()` whether github.com and
// api.github.com may be reached, `startBulk()` asks an open problem tab to
// run Sync all and resolves to { ok, reason? }, and `scheduleRetry(minutes)`
// asks for retry() to be called in that many minutes (null: never).
export function createGitHubSync({
  storage,
  fetch,
  hasAccess = async () => true,
  startBulk = async () => ({ ok: false, reason: 'no-tab' }),
  scheduleRetry = async () => {},
  clientId = GITHUB_CLIENT_ID,
  now = () => new Date(),
  log = () => {},
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  let chain = Promise.resolve();
  const queued = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };

  async function read() {
    const stored = (await storage.get([GITHUB_AUTH_KEY, GITHUB_PENDING_KEY, GITHUB_SYNC_KEY, GITHUB_SYNCED_KEY, GITHUB_QUEUE_KEY, GITHUB_BULK_KEY])) || {};
    const auth = stored[GITHUB_AUTH_KEY];
    const bulk = stored[GITHUB_BULK_KEY];
    return {
      auth: isObject(auth) && typeof auth.token === 'string' && auth.token ? auth : null,
      pending: isObject(stored[GITHUB_PENDING_KEY]) ? stored[GITHUB_PENDING_KEY] : null,
      sync: normalizeSyncSettings(stored[GITHUB_SYNC_KEY]),
      synced: normalizeSynced(stored[GITHUB_SYNCED_KEY]),
      queue: Array.isArray(stored[GITHUB_QUEUE_KEY]) ? stored[GITHUB_QUEUE_KEY].filter((q) => isObject(q) && isSlugName(q.slug) && Array.isArray(q.subs)) : [],
      bulk: isObject(bulk) && Array.isArray(bulk.slugs) ? bulk : null,
    };
  }

  const writeSync = async (patch) => {
    const { sync } = await read();
    await storage.set({ [GITHUB_SYNC_KEY]: { ...sync, ...patch } });
  };

  // Every request to GitHub goes through here. `cache: 'no-store'`: the API
  // answers with `cache-control: max-age=60`, so the browser's HTTP cache
  // would hand a second commit inside a minute the old branch head, and
  // GitHub refuses that commit ("Update is not a fast forward"). Resolves to
  // { response, data } (the JSON body, or null), within `timeoutMs`.
  async function request(url, init, { readBody = () => true } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { ...init, cache: 'no-store', signal: controller.signal });
      const data = !readBody(response.status) ? null : response.status === 204 ? {} : await response.json().catch(() => null);
      return { response, data };
    } catch (err) {
      if (err instanceof GitHubError) throw err;
      throw new GitHubError(controller.signal.aborted ? 'GitHub did not answer in time.' : 'Could not reach GitHub.', 0);
    } finally {
      clearTimeout(timer);
    }
  }

  async function oauth(path, params) {
    const { response, data: body } = await request(`https://github.com/login/${path}`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (!response.ok || !body) throw new GitHubError(`GitHub answered ${response.status}`, response.status);
    return body;
  }

  function tokenRecord(body, base = {}) {
    const at = now().getTime();
    return {
      ...base,
      token: body.access_token,
      refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : '',
      expiresAt: Number.isFinite(body.expires_in) ? new Date(at + body.expires_in * 1000).toISOString() : '',
    };
  }

  const fresh = (auth) => !auth.expiresAt || Date.parse(auth.expiresAt) - now().getTime() > 5 * 60 * 1000;

  // A token that is about to expire is refreshed first (GitHub App user
  // tokens last 8 hours unless the app turns expiry off). A refresh token
  // works once, so every caller shares one refresh in flight: two at once
  // would spend it twice, and the loser would sign the student out.
  let refreshing = null;
  async function token() {
    const { auth } = await read();
    if (!auth) throw new GitHubError('Not connected to GitHub', 401);
    if (fresh(auth)) return auth.token;
    if (!refreshing) refreshing = refresh(auth).finally(() => (refreshing = null));
    return refreshing;
  }

  async function refresh(auth) {
    if (!auth.refreshToken) throw new GitHubError('GitHub sign-in expired. Connect again.', 401);
    const body = await oauth('oauth/access_token', { client_id: clientId, grant_type: 'refresh_token', refresh_token: auth.refreshToken });
    if (!body.access_token) {
      // Something else may have stored a newer token meanwhile (a sign-in,
      // another worker run): only the token this refresh started from is
      // marked expired, never a newer one.
      const { auth: current } = await read();
      if (current && current.token !== auth.token && !current.expired && fresh(current)) return current.token;
      if (current && current.token === auth.token) await storage.set({ [GITHUB_AUTH_KEY]: { ...current, expired: true } });
      throw new GitHubError('GitHub sign-in expired. Connect again.', 401);
    }
    const { auth: current } = await read();
    // Disconnected while the refresh was out: the new token is not kept.
    if (!current) throw new GitHubError('Not connected to GitHub', 401);
    await storage.set({ [GITHUB_AUTH_KEY]: tokenRecord(body, current) });
    return body.access_token;
  }

  async function gh(path, { method = 'GET', body, allow = [] } = {}) {
    const auth = `Bearer ${await token()}`;
    const { response, data } = await request(`${API}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: auth,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }, { readBody: (status) => !allow.includes(status) });
    if (allow.includes(response.status)) return { status: response.status, body: null };
    if (!response.ok) {
      const reason = data && typeof data.message === 'string' ? data.message : `status ${response.status}`;
      throw new GitHubError(`GitHub: ${reason}`, response.status);
    }
    return { status: response.status, body: data };
  }

  const installUrl = () => `https://github.com/apps/${GITHUB_APP_SLUG}/installations/new`;

  // A repo MyLeet can commit to: { name, id, private, branch } or null.
  async function reachable(repo) {
    const { body } = await gh(`/repos/${repo}`, { allow: [403, 404] });
    if (!body || !isRepoName(body.full_name) || !Number.isSafeInteger(body.id)) return null;
    if (body.permissions && body.permissions.push === false) return null;
    return { name: body.full_name, id: body.id, private: body.private === true, branch: isBranchName(body.default_branch) ? body.default_branch : 'main' };
  }

  // The chosen repo, followed by id (a rename on GitHub is picked up here).
  async function currentRepo() {
    const { sync } = await read();
    if (!sync.repo) throw new GitHubError('No repo chosen.', 400);
    if (sync.repoId) {
      const { body } = await gh(`/repositories/${sync.repoId}`, { allow: [403, 404] });
      if (!body) throw new GitHubError(`MyLeet cannot reach ${sync.repo}. Give it access on GitHub.`, 404);
      const info = { name: body.full_name, id: body.id, private: body.private === true, branch: isBranchName(body.default_branch) ? body.default_branch : 'main' };
      if (info.name !== sync.repo || info.private !== sync.private) await writeSync({ repo: info.name, private: info.private });
      return info;
    }
    const info = await reachable(sync.repo);
    if (!info) throw new GitHubError(`MyLeet cannot reach ${sync.repo}. Give it access on GitHub.`, 404);
    await writeSync({ repoId: info.id, private: info.private });
    return info;
  }

  // A tree's files: { files: Map(path -> blob sha), truncated }, or null
  // when there is none (a repo with no commits yet).
  async function readTree(info, treeish) {
    const { body } = await gh(`/repos/${info.name}/git/trees/${encodePath(treeish)}?recursive=1`, { allow: [404, 409] });
    if (!body || !Array.isArray(body.tree)) return null;
    const files = new Map();
    for (const t of body.tree) if (t && t.type === 'blob' && typeof t.path === 'string') files.set(t.path, typeof t.sha === 'string' ? t.sha : '');
    return { files, truncated: body.truncated === true };
  }

  // The problems a tree holds, from the repo itself: its problem folders,
  // named by the root README's rows (then by what this browser knows, then
  // by the slug). So a second computer, a reinstall or cleared storage still
  // writes an index with every problem in the repo.
  async function problemsIn(info, tree, known = {}) {
    if (!tree) return {};
    const problems = problemsFromPaths([...tree.files.keys()]);
    let index = {};
    const readme = tree.files.get('README.md');
    if (readme) {
      try {
        const { body } = await gh(`/repos/${info.name}/git/blobs/${readme}`);
        if (body && typeof body.content === 'string') index = parseIndex(fromBase64(body.content));
      } catch (err) {
        log(`could not read the index of ${info.name}: ${err.message}`);
      }
    }
    for (const [slug, p] of Object.entries(problems)) {
      const meta = index[p.folder] || (known[slug] && known[slug].folder === p.folder ? known[slug] : null);
      if (meta) Object.assign(p, { title: meta.title || slug, difficulty: meta.difficulty || '', number: p.number || meta.number || '' });
    }
    // A tree too big for one answer misses files: keep what is known too.
    if (tree.truncated) for (const [slug, p] of Object.entries(known)) if (!problems[slug]) problems[slug] = p;
    return problems;
  }

  // Reads what a repo already holds, so its index and the unsynced count
  // start right. A repo with no commits yet holds nothing.
  async function scanRepo(info) {
    return problemsIn(info, await readTree(info, info.branch));
  }

  async function adopt(info) {
    const problems = await scanRepo(info).catch((err) => {
      log(`could not read ${info.name}: ${err.message}`);
      return {};
    });
    await writeSync({ repo: info.name, repoId: info.id, private: info.private, want: '', failed: null, lastCommit: null });
    await storage.set({ [GITHUB_SYNCED_KEY]: { repoId: info.id, problems, skipped: [] }, [GITHUB_QUEUE_KEY]: [] });
  }

  async function solvedSlugs() {
    const stored = (await storage.get([SOLVED_KEY])) || {};
    return Object.keys(normalizeSolved(stored[SOLVED_KEY]));
  }

  async function unsyncedSlugs() {
    const { synced } = await read();
    const skipped = new Set(synced.skipped);
    return (await solvedSlugs()).filter((slug) => !Object.hasOwn(synced.problems, slug) && !skipped.has(slug));
  }

  async function state({ refresh = false } = {}) {
    if (refresh) await settle();
    const { auth, pending, sync, synced, queue, bulk } = await read();
    const at = now().getTime();
    const connected = Boolean(auth) && !auth.expired;
    const unsynced = connected && sync.repo ? (await unsyncedSlugs()).length : 0;
    const marks = {};
    if (sync.repo) for (const [slug, p] of Object.entries(synced.problems)) marks[slug] = p.folder;
    return {
      ok: true,
      configured: Boolean(clientId),
      origins: GITHUB_ORIGINS,
      installUrl: installUrl(),
      defaultRepoName: DEFAULT_REPO_NAME,
      connected,
      expired: Boolean(auth && auth.expired),
      login: auth ? auth.login || '' : '',
      avatarUrl: auth && typeof auth.avatarUrl === 'string' && auth.avatarUrl.startsWith('https://') ? auth.avatarUrl : '',
      pending: pending && Date.parse(pending.expiresAt) > at ? { userCode: pending.userCode, verificationUri: pending.verificationUri, expiresAt: pending.expiresAt } : null,
      repo: sync.repo,
      private: sync.private,
      mode: sync.mode,
      want: sync.want,
      lastCommit: sync.lastCommit,
      failed: sync.failed || (queue.length ? { at: queue[0].at, error: '', retryAt: '' } : null),
      unsynced,
      bulk: bulk && bulk.running ? { done: bulk.done, total: bulk.total } : null,
      synced: marks,
    };
  }

  // Settings opened or came back into view: adopt a repo that was waiting
  // for access, refresh the repo's name and visibility, retry failed commits.
  async function settle() {
    const { auth, sync } = await read();
    if (!auth || auth.expired) return;
    try {
      if (sync.want) {
        const info = await reachable(sync.want);
        if (info) await adopt(info);
      } else if (sync.repo) {
        await currentRepo();
      }
    } catch (err) {
      log(`GitHub: ${err.message}`);
    }
    await retryQueue();
  }

  async function connect() {
    if (!clientId) return { ok: false, error: 'GitHub sync is not set up in this build yet.' };
    if (!(await hasAccess())) return { ok: false, error: 'MyLeet needs permission to reach GitHub.' };
    const body = await oauth('device/code', { client_id: clientId });
    if (!body.device_code || !body.user_code) return { ok: false, error: 'GitHub did not give a sign-in code.' };
    const pending = {
      deviceCode: body.device_code,
      userCode: body.user_code,
      verificationUri: typeof body.verification_uri === 'string' && body.verification_uri.startsWith('https://github.com/') ? body.verification_uri : 'https://github.com/login/device',
      expiresAt: new Date(now().getTime() + (Number(body.expires_in) || 900) * 1000).toISOString(),
      interval: Number(body.interval) || 5,
    };
    await storage.set({ [GITHUB_PENDING_KEY]: pending });
    return { ok: true, userCode: pending.userCode, verificationUri: pending.verificationUri, expiresAt: pending.expiresAt, interval: pending.interval };
  }

  // One question to GitHub: { ok, done, interval?, error? }.
  async function poll() {
    const { pending } = await read();
    if (!pending) return { ok: false, done: true, error: 'No sign-in is waiting.' };
    if (Date.parse(pending.expiresAt) <= now().getTime()) {
      await storage.remove([GITHUB_PENDING_KEY]);
      return { ok: false, done: true, error: 'The code expired. Connect again.' };
    }
    const body = await oauth('oauth/access_token', { client_id: clientId, device_code: pending.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    if (body.error === 'authorization_pending') return { ok: true, done: false, interval: pending.interval };
    if (body.error === 'slow_down') {
      const interval = Number(body.interval) || pending.interval + 5;
      await storage.set({ [GITHUB_PENDING_KEY]: { ...pending, interval } });
      return { ok: true, done: false, interval };
    }
    if (body.error || !body.access_token) {
      await storage.remove([GITHUB_PENDING_KEY]);
      const why = body.error === 'access_denied' ? 'Sign-in was cancelled on GitHub.' : body.error === 'expired_token' ? 'The code expired. Connect again.' : 'GitHub sign-in failed.';
      return { ok: false, done: true, error: why };
    }
    await storage.set({ [GITHUB_AUTH_KEY]: tokenRecord(body) });
    await storage.remove([GITHUB_PENDING_KEY]);
    try {
      const { body: user } = await gh('/user');
      const { auth } = await read();
      await storage.set({ [GITHUB_AUTH_KEY]: { ...auth, login: text(user.login, 39), userId: Number.isSafeInteger(user.id) ? user.id : null, avatarUrl: text(user.avatar_url, 300) } });
    } catch (err) {
      log(`could not read the GitHub account: ${err.message}`);
    }
    // A repo chosen before (on this or another account) is checked again.
    const { sync } = await read();
    if (sync.repo) {
      try {
        const info = sync.repoId ? await currentRepo() : await reachable(sync.repo);
        if (!info) await writeSync({ repo: '', repoId: null, private: null });
      } catch {
        await writeSync({ repo: '', repoId: null, private: null });
      }
    }
    // Not installed yet: the page opens the install page right away, so
    // connecting is one flow (enter the code, then install).
    let needsInstall = false;
    try {
      needsInstall = !(await installed());
    } catch (err) {
      log(`could not check the app installation: ${err.message}`);
    }
    return needsInstall ? { ok: true, done: true, needsInstall: true, installUrl: installUrl() } : { ok: true, done: true };
  }

  async function cancel() {
    await storage.remove([GITHUB_PENDING_KEY]);
    return { ok: true };
  }

  // Forgets the account and stops commits. The repo choice (githubSync)
  // and what it holds (githubSynced) are kept on purpose: they describe the
  // student's repo, not the sign-in, so connecting again (the token expired,
  // a new computer's sign-in) picks the same repo up without asking, after
  // checking the new account can still reach it (see poll()).
  async function disconnect() {
    await storage.remove([GITHUB_AUTH_KEY, GITHUB_PENDING_KEY, GITHUB_QUEUE_KEY, GITHUB_BULK_KEY]);
    await writeSync({ want: '', failed: null });
    await scheduleRetry(null);
    return { ok: true };
  }

  // Every repo of theirs: the ones MyLeet can reach (ok) and their public
  // ones it cannot reach yet, newest first.
  async function repos() {
    const { auth } = await read();
    const { body } = await gh('/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member');
    const list = (Array.isArray(body) ? body : [])
      .filter((r) => r && isRepoName(r.full_name) && (!r.permissions || r.permissions.push))
      .map((r) => ({ name: r.full_name, ok: true, private: r.private === true }));
    if (auth && auth.login) {
      const { body: open } = await gh(`/users/${encodeURIComponent(auth.login)}/repos?per_page=100&sort=updated&type=owner`, { allow: [404] });
      const known = new Set(list.map((r) => r.name.toLowerCase()));
      for (const r of Array.isArray(open) ? open : []) {
        if (r && isRepoName(r.full_name) && !known.has(r.full_name.toLowerCase())) list.push({ name: r.full_name, ok: false, private: r.private === true });
      }
    }
    return { ok: true, repos: list };
  }

  // Commit to this repo from now on. One MyLeet cannot reach yet is kept as
  // `want` and adopted once access is granted on GitHub (see settle()).
  async function use(message) {
    if (!isRepoName(message.repo)) return { ok: false, error: 'Not a repo name.' };
    const info = await reachable(message.repo);
    if (!info) {
      await writeSync({ want: message.repo });
      return { ok: false, needsAccess: true, installUrl: installUrl() };
    }
    await adopt(info);
    return { ok: true, repo: info.name };
  }

  // Whether the app is installed on the signed-in account (signing in only
  // authorizes it; without an installation it can reach no repo at all).
  async function installed() {
    const { body } = await gh('/user/installations');
    return Boolean(body && body.total_count > 0);
  }

  async function create(message) {
    const name = typeof message.name === 'string' ? message.name.trim() : '';
    if (!isNewRepoName(name)) return { ok: false, error: 'Use letters, numbers, dots, dashes or underscores.' };
    // Signing in only authorizes the app; until it is installed on the
    // account GitHub refuses to create a repo for it.
    if (!(await installed())) {
      return { ok: false, needsAccess: true, installUrl: installUrl(), error: 'Install the app on GitHub, then press Create again.' };
    }
    const { status, body } = await gh('/user/repos', {
      method: 'POST',
      body: { name, private: true, auto_init: true, description: 'My LeetCode submissions, saved by MyLeet.' },
      allow: [422],
    });
    if (status === 422) return { ok: false, error: `You already have a repo named ${name}.` };
    const full = body && isRepoName(body.full_name) ? body.full_name : '';
    if (!full) return { ok: false, error: 'GitHub did not create the repo.' };
    return use({ repo: full });
  }

  async function visibility(message) {
    if (typeof message.private !== 'boolean') return { ok: false };
    const info = await currentRepo();
    const { body } = await gh(`/repos/${info.name}`, { method: 'PATCH', body: { private: message.private } });
    const isPrivate = body ? body.private === true : message.private;
    await writeSync({ private: isPrivate });
    return { ok: true, private: isPrivate };
  }

  async function setMode(message) {
    if (message.mode !== 'accepted' && message.mode !== 'all') return { ok: false };
    await writeSync({ mode: message.mode });
    return { ok: true, mode: message.mode };
  }

  // Whether a judged submission should be read and sent here.
  async function wantsUploads({ accepted = true } = {}) {
    const { auth, sync } = await read();
    if (!auth || auth.expired || !sync.repo) return false;
    return accepted || sync.mode === 'all';
  }

  // Writes the files through the contents API, one request (and commit) each:
  // the Git data API cannot start a branch in an empty repo.
  async function putFiles(repo, branch, files, message) {
    let url = '';
    for (const file of files) {
      const where = `/repos/${repo}/contents/${encodePath(file.path)}`;
      const existing = await gh(`${where}?ref=${encodeURIComponent(branch)}`, { allow: [404] });
      const sha = existing.body && existing.body.sha;
      const { body } = await gh(where, { method: 'PUT', body: { message, content: toBase64(file.content), branch, ...(sha ? { sha } : {}) } });
      url = (body && body.commit && body.commit.html_url) || url;
    }
    return { url, unchanged: false };
  }

  // The branch head: { parent, treeSha, tree } or null for an empty repo.
  async function branchHead(info) {
    const ref = await gh(`/repos/${info.name}/git/ref/heads/${encodePath(info.branch)}`, { allow: [404, 409] });
    if (!ref.body) return null;
    const parent = ref.body.object.sha;
    const { body: parentCommit } = await gh(`/repos/${info.name}/git/commits/${parent}`);
    const treeSha = parentCommit.tree.sha;
    return { parent, treeSha, tree: await readTree(info, treeSha) };
  }

  async function commitFiles(repo, branch, head, files, message) {
    const { body: tree } = await gh(`/repos/${repo}/git/trees`, {
      method: 'POST',
      body: { base_tree: head.treeSha, tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })) },
    });
    if (tree.sha === head.treeSha) return { url: '', unchanged: true };
    const { body: commit } = await gh(`/repos/${repo}/git/commits`, { method: 'POST', body: { message, tree: tree.sha, parents: [head.parent] } });
    await gh(`/repos/${repo}/git/refs/heads/${encodePath(branch)}`, { method: 'PATCH', body: { sha: commit.sha } });
    return { url: commit.html_url || `https://github.com/${repo}/commit/${commit.sha}`, unchanged: false };
  }

  // Whether committing `files` onto `tree` would change only README files
  // (the stats LeetCode recomputes, a date, the index) or nothing at all.
  // Then there is nothing new to save, and no commit is made.
  async function onlyReadmesChange(tree, files) {
    if (!tree) return false;
    for (const f of files) {
      if (isReadme(f.path)) continue;
      if (tree.files.get(f.path) !== (await gitBlobSha(f.content))) return false;
    }
    return true;
  }

  // One commit for one problem's submissions, the root index included. The
  // index lists every problem in the repo itself, not only the ones this
  // browser has committed.
  async function commitProblem(subs) {
    const { sync, synced } = await read();
    const info = await currentRepo();
    const { folder, files, langs, best } = problemFiles(subs, sync.mode, now());
    if (!files.length) return { ok: true, unchanged: true, url: '' };
    const head = await branchHead(info);
    const known = synced.repoId === info.id ? synced.problems : {};
    const before = await problemsIn(info, head && head.tree, known);
    const old = before[best.slug];
    const entry = {
      folder,
      number: best.number,
      title: best.title,
      difficulty: best.difficulty,
      langs: [...new Set([...(old && old.folder === folder ? old.langs : []), ...langs])],
    };
    const problems = { ...before, [best.slug]: entry };
    const all = [...files, { path: 'README.md', content: renderIndex(problems) }];
    const message = commitMessage(subs, Boolean(old));
    const result = !head
      ? await putFiles(info.name, info.branch, all, message)
      : (await onlyReadmesChange(head.tree, all))
        ? { url: '', unchanged: true }
        : await commitFiles(info.name, info.branch, head, all, message);
    await storage.set({ [GITHUB_SYNCED_KEY]: { repoId: info.id, problems, skipped: synced.skipped.filter((s) => s !== best.slug) } });
    const title = best.number ? `${best.number}. ${best.title}` : best.title;
    if (!result.unchanged) await writeSync({ lastCommit: { at: now().toISOString(), title, url: result.url }, failed: null });
    else await writeSync({ failed: null });
    return { ok: true, ...result };
  }

  // `raws` are LeetCode's own submission details, kept as they came so a
  // retry checks them again like the first try did.
  async function enqueue(slug, raws, error) {
    const { queue } = await read();
    const rest = queue.filter((q) => q.slug !== slug);
    const prior = queue.find((q) => q.slug === slug);
    const merged = [...(prior ? prior.subs : []), ...raws].slice(-MAX_SUBS);
    const next = [...rest, { slug, subs: merged, at: now().toISOString(), tries: prior ? (prior.tries || 0) + 1 : 1 }].slice(-MAX_QUEUE);
    await storage.set({ [GITHUB_QUEUE_KEY]: next });
    await writeSync({ failed: { at: now().toISOString(), error } });
    await planRetry();
  }

  // Sets (or clears) the timer for the next retry, by the tries so far, and
  // notes its time so Settings can say when it will be.
  async function planRetry() {
    const { auth, queue, sync } = await read();
    if (!queue.length || !auth || auth.expired) {
      await scheduleRetry(null);
      if (sync.failed && sync.failed.retryAt) await writeSync({ failed: { ...sync.failed, retryAt: '' } });
      return;
    }
    const tries = Math.max(1, ...queue.map((q) => q.tries || 1));
    const minutes = RETRY_MINUTES[Math.min(tries, RETRY_MINUTES.length) - 1];
    await scheduleRetry(minutes);
    const failed = sync.failed || { at: queue[0].at, error: '' };
    await writeSync({ failed: { ...failed, retryAt: new Date(now().getTime() + minutes * 60_000).toISOString() } });
  }

  // Commits what failed before; stops at the first one that fails again.
  async function retryQueue() {
    return queued(async () => {
      const { queue } = await read();
      for (const item of queue) {
        const subs = item.subs.map(normalizeSubmission).filter(Boolean);
        try {
          if (subs.length) await commitProblem(subs);
        } catch (err) {
          log(`GitHub retry failed: ${err.message}`);
          const { queue: left } = await read();
          await storage.set({ [GITHUB_QUEUE_KEY]: left.map((q) => (q.slug === item.slug ? { ...q, tries: (q.tries || 1) + 1 } : q)) });
          await writeSync({ failed: { at: now().toISOString(), error: failureText(err) } });
          await planRetry();
          return false;
        }
        const { queue: left } = await read();
        await storage.set({ [GITHUB_QUEUE_KEY]: left.filter((q) => q.slug !== item.slug) });
      }
      await planRetry();
      return true;
    });
  }

  // The retry timer went off.
  async function retry() {
    const { auth } = await read();
    if (!auth || auth.expired) return planRetry();
    return retryQueue();
  }

  const failureText = (err) => (err.status === 404 ? err.message.replace(/^GitHub: /, '') : err.status === 401 ? 'GitHub sign-in expired. Connect again.' : err.message);

  async function commitWithRetry(subs, raws) {
    try {
      const result = await commitProblem(subs);
      retryQueue().catch(() => {});
      return result;
    } catch (err) {
      const error = failureText(err);
      log(`GitHub commit failed: ${err.message}`);
      await enqueue(subs[0].slug, raws, error);
      return { ok: false, error };
    }
  }

  // A live submission from the problem page it was judged on.
  async function upload(raw, pageSlug) {
    const sub = normalizeSubmission(raw);
    if (!sub || sub.slug !== pageSlug) return { ok: false, error: 'Not a submission for this problem.' };
    return queued(async () => {
      if (!(await wantsUploads({ accepted: sub.accepted }))) return { ok: false, error: 'GitHub sync is off.' };
      return commitWithRetry([sub], [raw]);
    });
  }

  // ---- Sync all ----------------------------------------------------------
  // Settings asks; the worker makes the list and an open problem tab (signed
  // in to LeetCode) reads each problem's submissions, one problem at a time,
  // pulling the next one with bulk-next. Stop ends the run after the problem
  // being read.

  async function syncAll() {
    const { auth, sync, bulk } = await read();
    if (!auth || auth.expired || !sync.repo) return { ok: false, reason: 'not-connected' };
    if (bulk && bulk.running) return { ok: true };
    await retryQueue();
    const slugs = await unsyncedSlugs();
    if (!slugs.length) return { ok: true, done: true };
    await storage.set({ [GITHUB_BULK_KEY]: { running: true, slugs, index: 0, done: 0, total: slugs.length, at: now().toISOString() } });
    const started = await startBulk().catch(() => ({ ok: false, reason: 'failed' }));
    if (!started || started.ok !== true) {
      await storage.remove([GITHUB_BULK_KEY]);
      return { ok: false, reason: (started && started.reason) || 'failed' };
    }
    return { ok: true };
  }

  async function syncStop() {
    const { bulk } = await read();
    if (bulk) await storage.remove([GITHUB_BULK_KEY]);
    return { ok: true };
  }

  async function bulkNext() {
    const { bulk, sync } = await read();
    if (!bulk || !bulk.running || bulk.index >= bulk.slugs.length) {
      if (bulk) await storage.remove([GITHUB_BULK_KEY]);
      return { ok: true, done: true };
    }
    return { ok: true, slug: bulk.slugs[bulk.index], mode: sync.mode };
  }

  async function bulkUpload(message) {
    return queued(async () => {
      const { bulk, synced } = await read();
      if (!bulk || !bulk.running || bulk.slugs[bulk.index] !== message.slug) return { ok: false, error: 'Not the problem being synced.' };
      const raws = (Array.isArray(message.submissions) ? message.submissions : []).slice(0, MAX_SUBS);
      const subs = raws.map(normalizeSubmission).filter((s) => s && s.slug === message.slug);
      let result = { ok: true, unchanged: true };
      if (subs.length) result = await commitWithRetry(subs, raws);
      else await storage.set({ [GITHUB_SYNCED_KEY]: { ...synced, skipped: [...new Set([...synced.skipped, message.slug])] } });
      const { bulk: after } = await read();
      if (after && after.running) await storage.set({ [GITHUB_BULK_KEY]: { ...after, index: after.index + 1, done: after.done + 1 } });
      return result;
    });
  }

  async function handleMessage(message, { fromPage, pageSlug, fromProblemTab = Boolean(pageSlug) }) {
    if (!isObject(message) || typeof message.type !== 'string' || !message.type.startsWith('lc-tutor:github-')) return undefined;
    try {
      switch (message.type) {
        case 'lc-tutor:github-upload': return pageSlug ? await upload(message.submission, pageSlug) : { ok: false };
        case 'lc-tutor:github-wants': return fromProblemTab ? { ok: true, wants: await wantsUploads({ accepted: message.accepted !== false }) } : { ok: false };
        case 'lc-tutor:github-bulk-next': return fromProblemTab ? await bulkNext() : { ok: false };
        case 'lc-tutor:github-bulk-upload': return fromProblemTab && isSlugName(message.slug) ? await bulkUpload(message) : { ok: false };
        default: break;
      }
      if (!fromPage) return { ok: false };
      switch (message.type) {
        case 'lc-tutor:github-state': return await state({ refresh: message.refresh === true });
        case 'lc-tutor:github-connect': return await connect();
        case 'lc-tutor:github-poll': return await poll();
        case 'lc-tutor:github-cancel': return await cancel();
        case 'lc-tutor:github-disconnect': return await disconnect();
        case 'lc-tutor:github-repos': return await repos();
        case 'lc-tutor:github-use': return await use(message);
        case 'lc-tutor:github-create': return await create(message);
        case 'lc-tutor:github-visibility': return await visibility(message);
        case 'lc-tutor:github-mode': return await setMode(message);
        case 'lc-tutor:github-sync-all': return await syncAll();
        case 'lc-tutor:github-sync-stop': return await syncStop();
        default: return { ok: false };
      }
    } catch (err) {
      log(`GitHub: ${err && err.message}`);
      return { ok: false, error: err && err.status === 401 ? 'GitHub sign-in expired. Connect again.' : err && err.status === 404 ? failureText(err) : 'Could not reach GitHub.' };
    }
  }

  return { handleMessage, wantsUploads, upload, state, retry };
}
