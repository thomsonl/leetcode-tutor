// Tests for shared/github-sync.js against a fake GitHub (device flow, REST
// and Git data API) and an in-memory storage.local.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createGitHubSync, normalizeSubmission, problemFiles, renderReadme, renderIndex, commitMessage, folderName,
  isRepoName, isNewRepoName, isBranchName, normalizeSyncSettings, problemsFromPaths, toBase64, parseIndex, localDate,
  GITHUB_AUTH_KEY, GITHUB_SYNC_KEY, GITHUB_PENDING_KEY, GITHUB_SYNCED_KEY, GITHUB_QUEUE_KEY, GITHUB_BULK_KEY,
} from './shared/github-sync.js';

// Dates in the repo are the student's local ones: pin a zone so the
// expected file names hold on any machine.
process.env.TZ = 'America/New_York';

const SUBMISSION = {
  submissionId: '1001',
  code: 'class Solution:\n    def twoSum(self, nums, target):\n        return []',
  runtimeDisplay: '0 ms', runtimePercentile: 100, memoryDisplay: '17.9 MB', memoryPercentile: 61.234,
  timestamp: 1764700000, statusCode: 10,
  lang: { name: 'python3', verboseName: 'Python3' },
  question: { questionFrontendId: '1', title: 'Two Sum', titleSlug: 'two-sum', difficulty: 'Easy', topicTags: [{ name: 'Array' }, { name: 'Hash Table' }] },
};
const WRONG = { ...SUBMISSION, submissionId: '1000', code: 'return None', statusCode: 11, runtimeDisplay: 'N/A', timestamp: 1764690000 };
const ANAGRAM = {
  ...SUBMISSION,
  submissionId: '2001',
  code: 'def isAnagram(s, t): return sorted(s) == sorted(t)',
  question: { questionFrontendId: '242', title: 'Valid Anagram', titleSlug: 'valid-anagram', difficulty: 'Easy', topicTags: [] },
};

function memoryStorage(initial = {}) {
  const data = structuredClone(initial);
  return {
    data,
    async get(keys) { return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, structuredClone(data[k])])); },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(keys) { for (const k of keys) delete data[k]; },
  };
}

// A tiny GitHub: the student's repo (id 42) with files on one branch, a
// public repo MyLeet cannot reach, and a log of every request.
function fakeGitHub({ empty = false, deviceAnswers = [], tokenExpiresIn, down = false, installed = true } = {}) {
  const repo = { name: 'student/leetcode', id: 42, private: true };
  const files = new Map(empty ? [] : [['README.md', 'hello\n']]);
  let commits = empty ? 0 : 1;
  const trees = new Map();
  const requests = [];
  const created = [];
  const state = { down };
  function hash(s) { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) | 0; return (h >>> 0).toString(16); }
  // Git's own blob ids, so the code under test can compare file contents.
  const blobs = new Map();
  const blobSha = (content) => {
    const bytes = Buffer.from(content, 'utf8');
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    blobs.set(sha, content);
    return sha;
  };
  const listing = (map) => ({ tree: [...map.entries()].map(([path, content]) => ({ path, type: 'blob', sha: blobSha(content) })) });
  const treeShaOf = (map = files) => `tree-${hash([...map.entries()].sort().join())}`;
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const info = () => ({ full_name: repo.name, id: repo.id, private: repo.private, default_branch: 'main', permissions: { push: true } });
  // Like a browser's HTTP cache: GitHub's API answers GETs with
  // `cache-control: max-age=60`, so a GET without `cache: 'no-store'` is
  // answered from the cache for a minute.
  const httpCache = new Map();
  const commitParents = new Map();
  async function fetch(url, init = {}) {
    const method = init.method || 'GET';
    if (method === 'GET' && init.cache !== 'no-store' && httpCache.has(url)) return httpCache.get(url);
    const answer = await route(url, init);
    if (method === 'GET' && new URL(url).host === 'api.github.com') httpCache.set(url, answer);
    return answer;
  }
  async function route(url, init = {}) {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, method, body, auth: init.headers && init.headers.Authorization, cache: init.cache });
    const u = new URL(url);
    if (u.host === 'github.com') {
      if (u.pathname === '/login/device/code') return json(200, { device_code: 'dev-1', user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
      if (u.pathname === '/login/oauth/access_token') {
        if (body.grant_type === 'refresh_token') return json(200, { access_token: 'tok-2', refresh_token: 'ref-2', expires_in: 28800 });
        return json(200, deviceAnswers.length ? deviceAnswers.shift() : { access_token: 'tok-1', ...(tokenExpiresIn ? { expires_in: tokenExpiresIn, refresh_token: 'ref-1' } : {}) });
      }
    }
    if (state.down) return json(503, { message: 'Service Unavailable' });
    const p = u.pathname;
    const R = `/repos/${repo.name}`;
    if (p === '/user') return json(200, { login: 'student', id: 7, avatar_url: 'https://avatars.githubusercontent.com/u/7' });
    if (p === '/user/installations') return json(200, { total_count: installed ? 1 : 0, installations: installed ? [{ app_slug: 'myleet-for-leetcode' }] : [] });
    if (p === '/user/repos' && method === 'GET') return json(200, [info(), { full_name: 'other/readonly', id: 9, private: false, permissions: { push: false } }]);
    if (p === '/user/repos' && method === 'POST') {
      if (body.name === 'leetcode') return json(422, { message: 'name already exists on this account' });
      created.push(body);
      repo.name = `student/${body.name}`;
      repo.id = 43;
      repo.private = body.private;
      return json(201, info());
    }
    if (p === '/users/student/repos') return json(200, [{ full_name: repo.name, private: repo.private }, { full_name: 'student/blog', private: false }]);
    if (p === `/repositories/${repo.id}`) return json(200, info());
    if (p === R && method === 'GET') return json(200, info());
    if (p === R && method === 'PATCH') { repo.private = body.private; return json(200, info()); }
    if (p.startsWith('/repos/') && p.split('/').length === 4) return json(404, { message: 'Not Found' });
    const contents = new RegExp(`^${R}/contents/(.+)$`).exec(p);
    if (contents) {
      const path = decodeURIComponent(contents[1]);
      if (method === 'GET') return files.has(path) ? json(200, { sha: `blob-${path}` }) : json(404, { message: 'Not Found' });
      files.set(path, Buffer.from(body.content, 'base64').toString('utf8'));
      commits += 1;
      return json(201, { commit: { html_url: `https://github.com/${repo.name}/commit/c${commits}` } });
    }
    if (p === `${R}/git/trees/main`) {
      if (!commits) return json(409, { message: 'Git Repository is empty.' });
      return json(200, listing(files));
    }
    const treeGet = new RegExp(`^${R}/git/trees/(tree-[0-9a-f]+)$`).exec(p);
    if (treeGet && method === 'GET') {
      if (treeGet[1] === treeShaOf()) return json(200, listing(files));
      return trees.has(treeGet[1]) ? json(200, listing(trees.get(treeGet[1]))) : json(404, { message: 'Not Found' });
    }
    const blobGet = new RegExp(`^${R}/git/blobs/([0-9a-f]{40})$`).exec(p);
    if (blobGet) return blobs.has(blobGet[1]) ? json(200, { content: Buffer.from(blobs.get(blobGet[1])).toString('base64').replace(/(.{60})/g, '$1\n'), encoding: 'base64' }) : json(404, { message: 'Not Found' });
    if (p === `${R}/git/ref/heads/main`) {
      if (!commits) return json(409, { message: 'Git Repository is empty.' });
      return json(200, { object: { sha: `c${commits}` } });
    }
    if (new RegExp(`^${R}/git/commits/c\\d+$`).test(p)) return json(200, { tree: { sha: treeShaOf() } });
    if (p === `${R}/git/trees` && method === 'POST') {
      const next = new Map(files);
      for (const e of body.tree) next.set(e.path, e.content);
      const sha = treeShaOf(next);
      trees.set(sha, next);
      return json(201, { sha });
    }
    if (p === `${R}/git/commits` && method === 'POST') {
      commitParents.set(`c${commits + 1}`, body.parents[0]);
      return json(201, { sha: `c${commits + 1}`, html_url: `https://github.com/${repo.name}/commit/c${commits + 1}`, tree: body.tree });
    }
    if (p === `${R}/git/refs/heads/main` && method === 'PATCH') {
      if (commitParents.get(body.sha) !== `c${commits}`) return json(422, { message: 'Update is not a fast forward' });
      const next = [...trees.values()].at(-1);
      files.clear();
      for (const [k, v] of next) files.set(k, v);
      commits += 1;
      return json(200, {});
    }
    return json(404, { message: `no route ${method} ${p}` });
  }
  const commitBodies = () => requests.filter((r) => r.url.endsWith('/git/commits') && r.method === 'POST').map((r) => r.body);
  return { fetch, files, requests, created, repo, state, commits: () => commits, commitBodies };
}

const connected = (sync = {}, extra = {}) => ({
  [GITHUB_AUTH_KEY]: { token: 'tok-1', login: 'student', userId: 7 },
  [GITHUB_SYNC_KEY]: { repo: 'student/leetcode', repoId: 42, private: true, ...sync },
  ...extra,
});
const page = { fromPage: true, pageSlug: null };
const tab = (slug) => ({ fromPage: false, pageSlug: slug, fromProblemTab: true });
const anyTab = { fromPage: false, pageSlug: null, fromProblemTab: true };
const make = (storage, hub, more = {}) => createGitHubSync({ storage, fetch: hub.fetch, clientId: 'x', ...more });

// ---- files ---------------------------------------------------------------

test('an accepted submission becomes a numbered folder with the code and a README', () => {
  const sub = normalizeSubmission(SUBMISSION);
  assert.equal(folderName(sub), '0001-two-sum');
  const { files, langs } = problemFiles([sub], 'accepted');
  assert.deepEqual(files.map((f) => f.path), ['0001-two-sum/solution.py', '0001-two-sum/README.md']);
  assert.deepEqual(langs, ['python3']);
  assert.ok(files[0].content.endsWith('return []\n'));
  const readme = files[1].content;
  assert.match(readme, /^# 1\. Two Sum$/m);
  assert.match(readme, /Easy · \[View on LeetCode\]\(https:\/\/leetcode\.com\/problems\/two-sum\/\)/);
  assert.match(readme, /\*\*Topics:\*\* Array, Hash Table/);
  assert.match(readme, /\| Python3 \| Accepted \| 0 ms, beats 100% \| 17\.9 MB, beats 61\.23% \| 2025-12-02 \|/);
  assert.equal(commitMessage([sub], false), 'Solved 1. Two Sum (Python3)');
  assert.equal(commitMessage([sub], true), 'Updated 1. Two Sum (Python3)');
});

test('all mode adds every submission under attempts/, rejected ones included', () => {
  const subs = [normalizeSubmission(SUBMISSION), normalizeSubmission(WRONG)];
  const { files } = problemFiles(subs, 'all');
  assert.deepEqual(files.map((f) => f.path), [
    '0001-two-sum/solution.py',
    '0001-two-sum/attempts/2025-12-02-1001-accepted.py',
    '0001-two-sum/attempts/2025-12-02-1000-wrong-answer.py',
    '0001-two-sum/README.md',
  ]);
  assert.equal(commitMessage(subs, false), 'Added 1. Two Sum (2 submissions)');
  const wrongOnly = problemFiles([normalizeSubmission(WRONG)], 'all');
  assert.deepEqual(wrongOnly.files.map((f) => f.path), ['0001-two-sum/attempts/2025-12-02-1000-wrong-answer.py', '0001-two-sum/README.md']);
  assert.equal(commitMessage([normalizeSubmission(WRONG)], false), 'Attempted 1. Two Sum (Wrong Answer, Python3)');
  // Accepted mode never writes a rejected submission.
  assert.deepEqual(problemFiles([normalizeSubmission(WRONG)], 'accepted').files, []);
});

test('the root README lists every problem by number with links', () => {
  const index = renderIndex({
    'valid-anagram': { folder: '0242-valid-anagram', number: '242', title: 'Valid Anagram', difficulty: 'Easy', langs: ['python3'] },
    'two-sum': { folder: '0001-two-sum', number: '1', title: 'Two Sum', difficulty: 'Easy', langs: ['python3', 'cpp'] },
  });
  assert.match(index, /2 problems: 2 easy, 0 medium, 0 hard/);
  const rows = index.split('\n').filter((l) => l.startsWith('| 1') || l.startsWith('| 2'));
  assert.deepEqual(rows, [
    '| 1 | [Two Sum](0001-two-sum/) | Easy | [python3](0001-two-sum/solution.py), [cpp](0001-two-sum/solution.cpp) |',
    '| 242 | [Valid Anagram](0242-valid-anagram/) | Easy | [python3](0242-valid-anagram/solution.py) |',
  ]);
});

test('a repo\'s own files say which problems it holds', () => {
  const problems = problemsFromPaths(['README.md', '0001-two-sum/solution.py', '0001-two-sum/solution.cpp', '0001-two-sum/README.md', 'notes/solution.txt', 'my-slug/solution.java']);
  assert.deepEqual(problems['two-sum'], { folder: '0001-two-sum', number: '1', title: 'two-sum', difficulty: '', langs: ['python3', 'cpp'] });
  assert.deepEqual(problems['my-slug'].langs, ['java']);
  assert.equal(Object.keys(problems).length, 2);
});

test('a submission missing what is needed, or for an unknown language, is refused', () => {
  assert.equal(normalizeSubmission(null), null);
  assert.equal(normalizeSubmission({ ...SUBMISSION, code: '' }), null);
  assert.equal(normalizeSubmission({ ...SUBMISSION, lang: { name: 'brainfuck' } }), null);
  assert.equal(normalizeSubmission({ ...SUBMISSION, statusCode: 99 }), null);
  assert.equal(normalizeSubmission({ ...SUBMISSION, question: { ...SUBMISSION.question, titleSlug: '../etc' } }), null);
  assert.equal(normalizeSubmission({ ...SUBMISSION, code: 'x'.repeat(200_001) }), null);
  assert.equal(normalizeSubmission(WRONG).status, 'Wrong Answer');
  assert.equal(normalizeSubmission(WRONG).accepted, false);
});

test('the README and attempt files use the local date the student submitted on', () => {
  try {
    // 7 pm EST on Dec 4 is already Dec 5 in UTC.
    const sub = normalizeSubmission({ ...SUBMISSION, timestamp: Date.parse('2026-12-05T00:00:00Z') / 1000 });
    assert.equal(localDate(sub), '2026-12-04');
    assert.match(renderReadme(sub), /\| 2026-12-04 \|$/m);
    const { files } = problemFiles([sub], 'all');
    assert.ok(files.some((f) => f.path === '0001-two-sum/attempts/2026-12-04-1001-accepted.py'));
    process.env.TZ = 'Asia/Tokyo';
    assert.equal(localDate(sub), '2026-12-05');
  } finally {
    process.env.TZ = 'America/New_York';
  }
});

test('markdown in a title cannot break the README', () => {
  const sub = normalizeSubmission({ ...SUBMISSION, question: { ...SUBMISSION.question, title: 'A | B <script>' } });
  assert.match(renderReadme(sub), /# 1\. A \\\| B \\<script\\>/);
});

test('names and settings are checked', () => {
  assert.ok(isRepoName('student/leetcode'));
  assert.ok(!isRepoName('student') && !isRepoName('a/.git'));
  assert.ok(isNewRepoName('myleet-submissions') && !isNewRepoName('a/b') && !isNewRepoName('.hidden') && !isNewRepoName(''));
  assert.ok(isBranchName('main') && isBranchName('feature/x'));
  assert.ok(!isBranchName('a..b') && !isBranchName('/x') && !isBranchName('x.lock'));
  assert.deepEqual(normalizeSyncSettings({ enabled: true, repo: 'bad', mode: 'everything', want: 'x' }), {
    repo: '', repoId: null, private: null, mode: 'accepted', lastCommit: null, failed: null, want: '',
  });
});

test('base64 keeps non-ASCII text intact', () => {
  assert.equal(Buffer.from(toBase64('héllo ✓ 你好'), 'base64').toString('utf8'), 'héllo ✓ 你好');
});

// ---- sign-in -------------------------------------------------------------

test('device flow: code, waiting, then connected with the account name; the token never reaches the page', async () => {
  const hub = fakeGitHub({ deviceAnswers: [{ error: 'authorization_pending' }, { error: 'slow_down', interval: 10 }] });
  const storage = memoryStorage();
  const sync = make(storage, hub);
  const started = await sync.handleMessage({ type: 'lc-tutor:github-connect' }, page);
  assert.deepEqual([started.ok, started.userCode, started.verificationUri], [true, 'WDJB-MJHT', 'https://github.com/login/device']);
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-state' }, page)).pending.userCode, 'WDJB-MJHT');
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-poll' }, page), { ok: true, done: false, interval: 5 });
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-poll' }, page), { ok: true, done: false, interval: 10 });
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-poll' }, page), { ok: true, done: true });
  const state = await sync.handleMessage({ type: 'lc-tutor:github-state' }, page);
  assert.deepEqual([state.connected, state.login, state.pending, state.repo], [true, 'student', null, '']);
  assert.ok(!JSON.stringify(state).includes('tok-1'));
  assert.ok(!(GITHUB_PENDING_KEY in storage.data));
  assert.equal(storage.data[GITHUB_AUTH_KEY].userId, 7);
});

test('connecting before the app is installed answers with the install page', async () => {
  const sync = make(memoryStorage(), fakeGitHub({ installed: false }));
  await sync.handleMessage({ type: 'lc-tutor:github-connect' }, page);
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-poll' }, page), {
    ok: true, done: true, needsInstall: true, installUrl: 'https://github.com/apps/myleet-for-leetcode/installations/new',
  });
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-state' }, page)).connected, true);
});

test('a denied sign-in ends the wait with a reason', async () => {
  const sync = make(memoryStorage(), fakeGitHub({ deviceAnswers: [{ error: 'access_denied' }] }));
  await sync.handleMessage({ type: 'lc-tutor:github-connect' }, page);
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-poll' }, page), { ok: false, done: true, error: 'Sign-in was cancelled on GitHub.' });
});

test('without a client id or GitHub access, Connect explains instead of calling GitHub', async () => {
  const hub = fakeGitHub();
  const noId = createGitHubSync({ storage: memoryStorage(), fetch: hub.fetch, clientId: '' });
  assert.equal((await noId.handleMessage({ type: 'lc-tutor:github-connect' }, page)).ok, false);
  const noAccess = createGitHubSync({ storage: memoryStorage(), fetch: hub.fetch, clientId: 'x', hasAccess: async () => false });
  assert.equal((await noAccess.handleMessage({ type: 'lc-tutor:github-connect' }, page)).ok, false);
  assert.equal(hub.requests.length, 0);
});

test('settings calls are refused from a problem tab, tab calls from anywhere else', async () => {
  const sync = make(memoryStorage(connected()), fakeGitHub());
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-state' }, tab('two-sum')), { ok: false });
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-sync-all' }, tab('two-sum')), { ok: false });
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, page), { ok: false });
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-bulk-next' }, page), { ok: false });
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-wants' }, page), { ok: false });
  assert.equal(await sync.handleMessage({ type: 'lc-tutor:other' }, page), undefined);
});

test('an expiring token is refreshed before use', async () => {
  const hub = fakeGitHub();
  const storage = memoryStorage(connected({}, { [GITHUB_AUTH_KEY]: { token: 'old', refreshToken: 'ref-1', expiresAt: '2026-12-02T10:01:00Z', login: 'student' } }));
  const sync = make(storage, hub, { now: () => new Date('2026-12-02T10:00:00Z') });
  await sync.handleMessage({ type: 'lc-tutor:github-repos' }, page);
  assert.equal(hub.requests.at(-1).auth, 'Bearer tok-2');
  assert.equal(storage.data[GITHUB_AUTH_KEY].token, 'tok-2');
});

// GitHub's refresh tokens work once. Each answer takes a moment, so calls
// that start together really overlap.
function singleUseRefresh(data) {
  const valid = new Set(['ref-1']);
  let n = 0;
  const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
  return async function fetch(url, init = {}) {
    await new Promise((r) => setTimeout(r, 10));
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    if (u.pathname === '/login/oauth/access_token') {
      if (!valid.has(body.refresh_token)) return json(200, { error: 'bad_refresh_token' });
      valid.delete(body.refresh_token);
      n += 1;
      valid.add(`ref-${n + 1}`);
      if (data.onRefresh) data.onRefresh();
      return json(200, { access_token: `tok-${n + 1}`, refresh_token: `ref-${n + 1}`, expires_in: 28800 });
    }
    if (u.pathname === '/repositories/42') return json(200, { full_name: 'student/leetcode', id: 42, private: true, default_branch: 'main' });
    return json(404, { message: 'no' });
  };
}

test('two refreshes at once share one refresh token and both stay signed in', async () => {
  const storage = memoryStorage(connected({}, { [GITHUB_AUTH_KEY]: { token: 'tok-1', refreshToken: 'ref-1', expiresAt: new Date(Date.now() + 60_000).toISOString(), login: 'student' } }));
  const sync = createGitHubSync({ storage, fetch: singleUseRefresh({}), clientId: 'x' });
  const [a, b] = await Promise.all([
    sync.handleMessage({ type: 'lc-tutor:github-state', refresh: true }, page),
    sync.handleMessage({ type: 'lc-tutor:github-state', refresh: true }, page),
  ]);
  assert.deepEqual([a.connected, a.expired, b.connected, b.expired], [true, false, true, false]);
  assert.equal(storage.data[GITHUB_AUTH_KEY].token, 'tok-2');
  assert.equal(storage.data[GITHUB_AUTH_KEY].expired, undefined);
});

test('a failed refresh never marks a newer stored token expired', async () => {
  const stale = { token: 'tok-0', refreshToken: 'spent', expiresAt: new Date(Date.now() + 60_000).toISOString(), login: 'student' };
  const storage = memoryStorage(connected({}, { [GITHUB_AUTH_KEY]: stale }));
  const newer = { token: 'tok-9', refreshToken: 'ref-9', expiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(), login: 'student' };
  // While this refresh is out, another sign-in stores a newer token.
  const fetch = singleUseRefresh({});
  const sync = createGitHubSync({
    storage,
    clientId: 'x',
    fetch: async (url, init) => {
      if (url.includes('/login/oauth/access_token')) await storage.set({ [GITHUB_AUTH_KEY]: newer });
      return fetch(url, init);
    },
  });
  const state = await sync.handleMessage({ type: 'lc-tutor:github-state', refresh: true }, page);
  assert.deepEqual([state.connected, state.expired], [true, false]);
  assert.deepEqual(storage.data[GITHUB_AUTH_KEY], newer);
});

test('a refresh token GitHub refuses signs out only the token it came with', async () => {
  const stale = { token: 'tok-0', refreshToken: 'spent', expiresAt: new Date(Date.now() + 60_000).toISOString(), login: 'student' };
  const storage = memoryStorage(connected({}, { [GITHUB_AUTH_KEY]: stale }));
  const sync = createGitHubSync({ storage, fetch: singleUseRefresh({}), clientId: 'x' });
  const state = await sync.handleMessage({ type: 'lc-tutor:github-state', refresh: true }, page);
  assert.deepEqual([state.connected, state.expired], [false, true]);
});

// ---- choosing a repo -------------------------------------------------------

test('the repo list has the reachable repos first, then public ones MyLeet cannot reach yet', async () => {
  const sync = make(memoryStorage(connected()), fakeGitHub());
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-repos' }, page);
  assert.deepEqual(answer.repos, [
    { name: 'student/leetcode', ok: true, private: true },
    { name: 'student/blog', ok: false, private: false },
  ]);
});

test('using a reachable repo reads what it already holds', async () => {
  const hub = fakeGitHub();
  hub.files.set('0001-two-sum/solution.py', 'x\n');
  const storage = memoryStorage(connected({ repo: '', repoId: null }));
  const sync = make(storage, hub);
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-use', repo: 'student/leetcode' }, page), { ok: true, repo: 'student/leetcode' });
  assert.equal(storage.data[GITHUB_SYNC_KEY].repoId, 42);
  assert.deepEqual(Object.keys(storage.data[GITHUB_SYNCED_KEY].problems), ['two-sum']);
  const state = await sync.handleMessage({ type: 'lc-tutor:github-state' }, page);
  assert.deepEqual(state.synced, { 'two-sum': '0001-two-sum' });
});

test('a repo MyLeet cannot reach waits for access, then is used once granted', async () => {
  const hub = fakeGitHub();
  const storage = memoryStorage(connected({ repo: '', repoId: null }));
  const sync = make(storage, hub);
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-use', repo: 'student/blog' }, page);
  assert.deepEqual([answer.ok, answer.needsAccess, answer.installUrl], [false, true, 'https://github.com/apps/myleet-for-leetcode/installations/new']);
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-state' }, page)).want, 'student/blog');
  // The student granted access on GitHub (the fake now answers for it).
  hub.repo.name = 'student/blog';
  const state = await sync.handleMessage({ type: 'lc-tutor:github-state', refresh: true }, page);
  assert.deepEqual([state.repo, state.want], ['student/blog', '']);
});

test('Create makes a private repo and uses it; a taken name is explained', async () => {
  const hub = fakeGitHub({ empty: true });
  const storage = memoryStorage(connected({ repo: '', repoId: null }));
  const sync = make(storage, hub);
  assert.match((await sync.handleMessage({ type: 'lc-tutor:github-create', name: 'leetcode' }, page)).error, /already have a repo named leetcode/);
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-create', name: 'a/b' }, page)).ok, false);
  const made = await sync.handleMessage({ type: 'lc-tutor:github-create', name: 'myleet-submissions' }, page);
  assert.deepEqual(made, { ok: true, repo: 'student/myleet-submissions' });
  assert.deepEqual(hub.created, [{ name: 'myleet-submissions', private: true, auto_init: true, description: 'My LeetCode submissions, saved by MyLeet.' }]);
  assert.deepEqual([storage.data[GITHUB_SYNC_KEY].repoId, storage.data[GITHUB_SYNC_KEY].private], [43, true]);
});

test('Create before the app is installed sends the student to the install page instead', async () => {
  const hub = fakeGitHub({ installed: false });
  const sync = make(memoryStorage(connected({ repo: '', repoId: null })), hub);
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-create', name: 'myleet-submissions' }, page);
  assert.deepEqual([answer.ok, answer.needsAccess, answer.installUrl], [false, true, 'https://github.com/apps/myleet-for-leetcode/installations/new']);
  assert.deepEqual(hub.created, []);
});

test('visibility and mode are saved; mode is checked', async () => {
  const hub = fakeGitHub();
  const storage = memoryStorage(connected());
  const sync = make(storage, hub);
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-visibility', private: false }, page), { ok: true, private: false });
  assert.equal(hub.repo.private, false);
  assert.equal(storage.data[GITHUB_SYNC_KEY].private, false);
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-mode', mode: 'everything' }, page)).ok, false);
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-mode', mode: 'all' }, page), { ok: true, mode: 'all' });
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-state' }, page)).mode, 'all');
});

// ---- committing ------------------------------------------------------------

test('an accepted submission is one commit with its files and the index; the same code again makes none', async () => {
  const hub = fakeGitHub();
  const storage = memoryStorage(connected());
  const sync = make(storage, hub);
  const first = await sync.handleMessage({ type: 'lc-tutor:github-upload', slug: 'two-sum', submission: SUBMISSION }, tab('two-sum'));
  assert.deepEqual([first.ok, first.unchanged], [true, false]);
  assert.equal(hub.commits(), 2);
  assert.ok(hub.files.get('0001-two-sum/solution.py').startsWith('class Solution'));
  assert.match(hub.files.get('0001-two-sum/README.md'), /# 1\. Two Sum/);
  assert.match(hub.files.get('README.md'), /\| 1 \| \[Two Sum\]\(0001-two-sum\/\) \| Easy \|/);
  assert.equal(hub.commitBodies()[0].message, 'Solved 1. Two Sum (Python3)');
  const again = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.deepEqual([again.ok, again.unchanged], [true, true]);
  assert.equal(hub.commits(), 2);
  const changed = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: { ...SUBMISSION, code: 'print(1)' } }, tab('two-sum'));
  assert.equal(changed.unchanged, false);
  assert.equal(hub.commitBodies().at(-1).message, 'Updated 1. Two Sum (Python3)');
  const state = await sync.handleMessage({ type: 'lc-tutor:github-state' }, page);
  assert.equal(state.lastCommit.title, '1. Two Sum');
  assert.match(state.lastCommit.url, /^https:\/\/github\.com\/student\/leetcode\/commit\//);
  assert.equal(state.failed, null);
  assert.deepEqual(state.synced, { 'two-sum': '0001-two-sum' });
});

test('two commits inside a minute both land: every GitHub request bypasses the HTTP cache', async () => {
  const hub = fakeGitHub();
  const storage = memoryStorage(connected());
  const sync = make(storage, hub);
  const first = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.equal(first.ok, true);
  // GitHub's max-age=60 would hand this commit the old branch head.
  const second = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: ANAGRAM }, tab('valid-anagram'));
  assert.equal(second.ok, true, second.error);
  assert.ok(hub.files.has('0001-two-sum/solution.py') && hub.files.has('0242-valid-anagram/solution.py'));
  assert.ok(hub.requests.length > 0 && hub.requests.every((r) => r.cache === 'no-store'), 'cache: no-store on every request, OAuth included');
});

test('a GitHub request that never answers is stopped and the commit is queued with the reason', async () => {
  const storage = memoryStorage(connected());
  const hang = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const sync = createGitHubSync({ storage, fetch: hang, clientId: 'x', timeoutMs: 20 });
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.equal(answer.ok, false);
  assert.equal(answer.error, 'GitHub did not answer in time.');
  assert.equal(storage.data[GITHUB_QUEUE_KEY].length, 1);
});

test('a browser that knows nothing of the repo still writes an index with every problem in it', async () => {
  const hub = fakeGitHub();
  const first = make(memoryStorage(connected()), hub);
  await first.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  // A second computer, a reinstall or cleared storage: no githubSynced at all.
  const storage = memoryStorage(connected());
  const second = make(storage, hub);
  assert.equal((await second.handleMessage({ type: 'lc-tutor:github-upload', submission: ANAGRAM }, tab('valid-anagram'))).ok, true);
  const index = hub.files.get('README.md');
  assert.match(index, /2 problems: 2 easy, 0 medium, 0 hard/);
  assert.match(index, /\| 1 \| \[Two Sum\]\(0001-two-sum\/\) \| Easy \| \[python3\]\(0001-two-sum\/solution\.py\) \|/);
  assert.match(index, /\| 242 \| \[Valid Anagram\]\(0242-valid-anagram\/\) \| Easy \|/);
  assert.equal(hub.commits(), 3, 'one commit per problem');
  // The local map learns what the repo holds.
  assert.deepEqual(Object.keys(storage.data[GITHUB_SYNCED_KEY].problems).sort(), ['two-sum', 'valid-anagram']);
});

test('a problem folder the index does not describe is still listed, by its slug', async () => {
  const hub = fakeGitHub();
  hub.files.set('README.md', 'My own notes, not a MyLeet index.\n');
  hub.files.set('0015-3sum/solution.cpp', 'int main() {}\n');
  hub.files.set('0020-valid-parentheses/attempts/2026-12-01-5-wrong-answer.py', 'pass\n');
  const sync = make(memoryStorage(connected()), hub);
  await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  const index = hub.files.get('README.md');
  assert.match(index, /3 problems/);
  assert.match(index, /\| 15 \| \[3sum\]\(0015-3sum\/\) \| - \| \[cpp\]\(0015-3sum\/solution\.cpp\) \|/);
  assert.match(index, /\| 20 \| \[valid-parentheses\]\(0020-valid-parentheses\/\) \| - \| - \|/);
});

test('re-syncing a problem whose code is unchanged makes no commit, even when its stats moved', async () => {
  const hub = fakeGitHub();
  const sync = make(memoryStorage(connected()), hub);
  await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  const commits = hub.commits();
  // LeetCode recomputes "beats N%" as others submit; that alone is no reason to commit.
  const drifted = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: { ...SUBMISSION, runtimePercentile: 87.5, memoryPercentile: 12 } }, tab('two-sum'));
  assert.deepEqual([drifted.ok, drifted.unchanged], [true, true]);
  assert.equal(hub.commits(), commits);
  assert.equal(hub.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/git/trees')).length, 1, 'not even a tree is written');
});

test('the index reads back exactly what renderIndex wrote, escapes included', () => {
  const problems = {
    'two-sum': { folder: '0001-two-sum', number: '1', title: 'Two [Sum] | *odd* \\ name', difficulty: 'Easy', langs: ['python3'] },
    'no-number': { folder: 'no-number', number: '', title: 'No Number', difficulty: '', langs: [] },
  };
  assert.deepEqual(parseIndex(renderIndex(problems)), {
    '0001-two-sum': { number: '1', title: 'Two [Sum] | *odd* \\ name', difficulty: 'Easy' },
    'no-number': { number: '', title: 'No Number', difficulty: '' },
  });
});

test('a rename on GitHub is followed by the repo id', async () => {
  const hub = fakeGitHub();
  const storage = memoryStorage(connected());
  const sync = make(storage, hub);
  hub.repo.name = 'student/solutions';
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.equal(answer.ok, true);
  assert.equal(storage.data[GITHUB_SYNC_KEY].repo, 'student/solutions');
  assert.ok(hub.requests.some((r) => r.url.includes('/repos/student/solutions/git/')));
});

test('an empty repo gets its first commit through the contents API', async () => {
  const hub = fakeGitHub({ empty: true });
  const sync = make(memoryStorage(connected()), hub);
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.equal(answer.ok, true);
  assert.ok(hub.files.has('0001-two-sum/solution.py') && hub.files.has('0001-two-sum/README.md') && hub.files.has('README.md'));
});

test('a rejected submission is committed only in all mode', async () => {
  const hub = fakeGitHub();
  const storage = memoryStorage(connected());
  const sync = make(storage, hub);
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-wants', accepted: false }, anyTab), { ok: true, wants: false });
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: WRONG }, tab('two-sum'))).ok, false);
  await sync.handleMessage({ type: 'lc-tutor:github-mode', mode: 'all' }, page);
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-wants', accepted: false }, anyTab), { ok: true, wants: true });
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: WRONG }, tab('two-sum'))).ok, true);
  assert.ok(hub.files.has('0001-two-sum/attempts/2025-12-02-1000-wrong-answer.py'));
});

test('a submission for another problem than the tab shows, or with no repo, is not committed', async () => {
  const hub = fakeGitHub();
  const none = make(memoryStorage(connected({ repo: '', repoId: null })), hub);
  assert.equal((await none.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'))).ok, false);
  const on = make(memoryStorage(connected()), hub);
  assert.equal((await on.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('add-two-numbers'))).ok, false);
  assert.equal(hub.requests.length, 0);
});

test('a failed commit is queued, shows as failed, and goes through on the next try', async () => {
  const hub = fakeGitHub({ down: true });
  const storage = memoryStorage(connected());
  const sync = make(storage, hub);
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.equal(answer.ok, false);
  assert.equal(storage.data[GITHUB_QUEUE_KEY].length, 1);
  assert.ok((await sync.handleMessage({ type: 'lc-tutor:github-state' }, page)).failed);
  hub.state.down = false;
  const state = await sync.handleMessage({ type: 'lc-tutor:github-state', refresh: true }, page);
  assert.equal(state.failed, null);
  assert.deepEqual(storage.data[GITHUB_QUEUE_KEY], []);
  assert.ok(hub.files.has('0001-two-sum/solution.py'));
  assert.equal(state.lastCommit.title, '1. Two Sum');
});

test('a failed commit is retried on a timer with backoff, says why, and the timer stops once it lands', async () => {
  const hub = fakeGitHub({ down: true });
  const storage = memoryStorage(connected());
  const timers = [];
  let clock = new Date('2026-12-04T20:00:00Z');
  const sync = make(storage, hub, { scheduleRetry: async (minutes) => timers.push(minutes), now: () => clock });
  await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.deepEqual(timers, [1]);
  let state = await sync.handleMessage({ type: 'lc-tutor:github-state' }, page);
  assert.equal(state.failed.error, 'GitHub: Service Unavailable');
  assert.equal(state.failed.retryAt, '2026-12-04T20:01:00.000Z');
  // The timer goes off while GitHub is still down: the next wait is longer.
  clock = new Date('2026-12-04T20:01:00Z');
  await sync.retry();
  assert.deepEqual(timers, [1, 2]);
  await sync.retry();
  await sync.retry();
  assert.deepEqual(timers, [1, 2, 5, 15]);
  hub.state.down = false;
  await sync.retry();
  assert.equal(timers.at(-1), null, 'no timer once the queue is empty');
  state = await sync.handleMessage({ type: 'lc-tutor:github-state' }, page);
  assert.equal(state.failed, null);
  assert.ok(hub.files.has('0001-two-sum/solution.py'));
});

test('no retry timer runs while signed out', async () => {
  const hub = fakeGitHub({ down: true });
  const storage = memoryStorage(connected());
  const timers = [];
  const sync = make(storage, hub, { scheduleRetry: async (minutes) => timers.push(minutes) });
  await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  await sync.handleMessage({ type: 'lc-tutor:github-disconnect' }, page);
  assert.equal(timers.at(-1), null);
});

test('a repo MyLeet cannot reach any more is a failure with what to do', async () => {
  const hub = fakeGitHub();
  const sync = make(memoryStorage(connected({ repoId: 99 })), hub);
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.equal(answer.ok, false);
  assert.match(answer.error, /cannot reach student\/leetcode/);
});

test('disconnect forgets the token and stops commits but keeps the repo choice (for the next sign-in)', async () => {
  const storage = memoryStorage(connected());
  const sync = make(storage, fakeGitHub());
  await sync.handleMessage({ type: 'lc-tutor:github-disconnect' }, page);
  assert.ok(!(GITHUB_AUTH_KEY in storage.data));
  assert.equal(storage.data[GITHUB_SYNC_KEY].repo, 'student/leetcode');
  assert.equal(await sync.wantsUploads(), false);
});

// ---- Sync all ----------------------------------------------------------------

test('Sync all hands out each unsynced solved problem, commits it, and counts down', async () => {
  const hub = fakeGitHub();
  const storage = memoryStorage(connected({}, { solvedProblems: { 'two-sum': { at: '2026-12-01T00:00:00Z', count: 1 }, 'valid-anagram': { at: '2026-12-01T00:00:00Z', count: 1 }, 'marked-only': { at: '2026-12-01T00:00:00Z', count: 0, manual: true } } }));
  let started = 0;
  const sync = make(storage, hub, { startBulk: async () => (started += 1, { ok: true }) });
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-state' }, page)).unsynced, 3);
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-sync-all' }, page), { ok: true });
  assert.equal(started, 1);
  assert.deepEqual((await sync.handleMessage({ type: 'lc-tutor:github-state' }, page)).bulk, { done: 0, total: 3 });
  const seen = [];
  for (;;) {
    const next = await sync.handleMessage({ type: 'lc-tutor:github-bulk-next' }, anyTab);
    if (next.done) break;
    seen.push(next.slug);
    const subs = next.slug === 'two-sum' ? [SUBMISSION] : next.slug === 'valid-anagram' ? [ANAGRAM] : [];
    // A submission for another problem than the one handed out is ignored.
    assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-bulk-upload', slug: 'not-this-one', submissions: subs }, anyTab)).ok, false);
    await sync.handleMessage({ type: 'lc-tutor:github-bulk-upload', slug: next.slug, submissions: subs }, anyTab);
  }
  assert.deepEqual(seen.sort(), ['marked-only', 'two-sum', 'valid-anagram']);
  assert.ok(hub.files.has('0001-two-sum/solution.py') && hub.files.has('0242-valid-anagram/solution.py'));
  assert.match(hub.files.get('README.md'), /2 problems/);
  const state = await sync.handleMessage({ type: 'lc-tutor:github-state' }, page);
  assert.deepEqual([state.unsynced, state.bulk], [0, null], 'a problem with nothing on LeetCode is not counted again');
  assert.ok(!(GITHUB_BULK_KEY in storage.data));
});

test('Stop ends a Sync all run, and with no problem tab open it does not start', async () => {
  const solved = { solvedProblems: { 'two-sum': { at: '2026-12-01T00:00:00Z', count: 1 } } };
  const storage = memoryStorage(connected({}, solved));
  const sync = make(storage, fakeGitHub(), { startBulk: async () => ({ ok: true }) });
  await sync.handleMessage({ type: 'lc-tutor:github-sync-all' }, page);
  await sync.handleMessage({ type: 'lc-tutor:github-sync-stop' }, page);
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-bulk-next' }, anyTab), { ok: true, done: true });
  const noTab = make(memoryStorage(connected({}, solved)), fakeGitHub(), { startBulk: async () => ({ ok: false, reason: 'no-tab' }) });
  assert.deepEqual(await noTab.handleMessage({ type: 'lc-tutor:github-sync-all' }, page), { ok: false, reason: 'no-tab' });
  assert.equal((await noTab.handleMessage({ type: 'lc-tutor:github-state' }, page)).bulk, null);
});
