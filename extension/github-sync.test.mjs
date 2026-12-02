// Tests for shared/github-sync.js against a fake GitHub (device flow, REST
// and Git data API) and an in-memory storage.local.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGitHubSync, normalizeSubmission, solutionFiles, renderReadme, commitMessage, folderName,
  isRepoName, isBranchName, normalizeSyncSettings, toBase64, GITHUB_AUTH_KEY, GITHUB_SYNC_KEY, GITHUB_PENDING_KEY,
} from './shared/github-sync.js';

const SUBMISSION = {
  code: 'class Solution:\n    def twoSum(self, nums, target):\n        return []',
  runtimeDisplay: '0 ms', runtimePercentile: 100, memoryDisplay: '17.9 MB', memoryPercentile: 61.234,
  timestamp: 1764700000, statusCode: 10,
  lang: { name: 'python3', verboseName: 'Python3' },
  question: { questionFrontendId: '1', title: 'Two Sum', titleSlug: 'two-sum', difficulty: 'Easy', topicTags: [{ name: 'Array' }, { name: 'Hash Table' }] },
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

// A tiny GitHub: one repo with files on one branch, recording every request.
function fakeGitHub({ empty = false, deviceAnswers = [], tokenExpiresIn } = {}) {
  const files = new Map(empty ? [] : [['README.md', 'hello\n']]);
  let commits = empty ? 0 : 1;
  const trees = new Map();
  const requests = [];
  const treeShaOf = () => `tree-${[...files.entries()].sort().map(([p, c]) => `${p}=${c}`).join('|').length}-${[...files.values()].join('').length}-${hash([...files.entries()].sort().join())}`;
  function hash(s) { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) | 0; return (h >>> 0).toString(16); }
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  async function fetch(url, init = {}) {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, method, body, auth: init.headers && init.headers.Authorization });
    const u = new URL(url);
    if (u.host === 'github.com') {
      if (u.pathname === '/login/device/code') return json(200, { device_code: 'dev-1', user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
      if (u.pathname === '/login/oauth/access_token') {
        if (body.grant_type === 'refresh_token') return json(200, { access_token: 'tok-2', refresh_token: 'ref-2', expires_in: 28800 });
        return json(200, deviceAnswers.length ? deviceAnswers.shift() : { access_token: 'tok-1', ...(tokenExpiresIn ? { expires_in: tokenExpiresIn, refresh_token: 'ref-1' } : {}) });
      }
    }
    const p = u.pathname;
    if (p === '/user') return json(200, { login: 'student', avatar_url: 'https://avatars.githubusercontent.com/u/1' });
    if (p === '/user/repos') return json(200, [
      { full_name: 'student/leetcode', private: false, default_branch: 'main', permissions: { push: true } },
      { full_name: 'other/readonly', private: false, default_branch: 'main', permissions: { push: false } },
    ]);
    if (p === '/repos/student/leetcode') return json(200, { default_branch: 'main' });
    const contents = /^\/repos\/student\/leetcode\/contents\/(.+)$/.exec(p);
    if (contents) {
      const path = decodeURIComponent(contents[1]);
      if (method === 'GET') return files.has(path) ? json(200, { sha: `blob-${path}` }) : json(404, { message: 'Not Found' });
      files.set(path, Buffer.from(body.content, 'base64').toString('utf8'));
      commits += 1;
      return json(201, { commit: { html_url: `https://github.com/student/leetcode/commit/c${commits}` } });
    }
    if (p === '/repos/student/leetcode/git/ref/heads/main') {
      if (!commits) return json(409, { message: 'Git Repository is empty.' });
      return json(200, { object: { sha: `c${commits}` } });
    }
    if (/^\/repos\/student\/leetcode\/git\/commits\/c\d+$/.test(p)) return json(200, { tree: { sha: treeShaOf() } });
    if (p === '/repos/student/leetcode/git/trees') {
      const next = new Map(files);
      for (const e of body.tree) next.set(e.path, e.content);
      const saved = new Map(files);
      for (const [k, v] of next) files.set(k, v);
      const sha = treeShaOf();
      files.clear();
      for (const [k, v] of saved) files.set(k, v);
      trees.set(sha, next);
      return json(201, { sha });
    }
    if (p === '/repos/student/leetcode/git/commits' && method === 'POST') return json(201, { sha: `c${commits + 1}`, html_url: `https://github.com/student/leetcode/commit/c${commits + 1}`, tree: body.tree });
    if (p === '/repos/student/leetcode/git/refs/heads/main' && method === 'PATCH') {
      const next = [...trees.values()].at(-1);
      files.clear();
      for (const [k, v] of next) files.set(k, v);
      commits += 1;
      return json(200, {});
    }
    return json(404, { message: `no route ${method} ${p}` });
  }
  return { fetch, files, requests, commits: () => commits };
}

const connected = (sync = {}) => ({
  [GITHUB_AUTH_KEY]: { token: 'tok-1', login: 'student' },
  [GITHUB_SYNC_KEY]: { enabled: true, repo: 'student/leetcode', branch: '', ...sync },
});
const page = { fromPage: true, pageSlug: null };
const tab = (slug) => ({ fromPage: false, pageSlug: slug });

test('a LeetCode submission becomes a numbered folder with the code and a README', () => {
  const sub = normalizeSubmission(SUBMISSION);
  assert.equal(folderName(sub), '0001-two-sum');
  const [solution, readme] = solutionFiles(sub);
  assert.equal(solution.path, '0001-two-sum/solution.py');
  assert.ok(solution.content.endsWith('return []\n'));
  assert.equal(readme.path, '0001-two-sum/README.md');
  assert.match(readme.content, /^# 1\. Two Sum$/m);
  assert.match(readme.content, /Easy · \[View on LeetCode\]\(https:\/\/leetcode\.com\/problems\/two-sum\/\)/);
  assert.match(readme.content, /\*\*Topics:\*\* Array, Hash Table/);
  assert.match(readme.content, /\| Python3 \| 0 ms, beats 100% \| 17\.9 MB, beats 61\.23% \| 2025-12-02 \|/);
  assert.equal(commitMessage(sub, false), 'Solved 1. Two Sum (Python3)');
  assert.equal(commitMessage(sub, true), 'Updated 1. Two Sum (Python3)');
});

test('a submission missing what is needed, or for an unknown language, is refused', () => {
  assert.equal(normalizeSubmission(null), null);
  assert.equal(normalizeSubmission({ ...SUBMISSION, code: '' }), null);
  assert.equal(normalizeSubmission({ ...SUBMISSION, lang: { name: 'brainfuck' } }), null);
  assert.equal(normalizeSubmission({ ...SUBMISSION, question: { ...SUBMISSION.question, titleSlug: '../etc' } }), null);
  assert.equal(normalizeSubmission({ ...SUBMISSION, code: 'x'.repeat(200_001) }), null);
});

test('markdown in a title cannot break the README', () => {
  const sub = normalizeSubmission({ ...SUBMISSION, question: { ...SUBMISSION.question, title: 'A | B <script>' } });
  assert.match(renderReadme(sub), /# 1\. A \\\| B \\<script\\>/);
});

test('repo and branch names are checked', () => {
  assert.ok(isRepoName('student/leetcode'));
  assert.ok(!isRepoName('student'));
  assert.ok(!isRepoName('student/../x'.replace('..', '.x/')));
  assert.ok(!isRepoName('a/.git'));
  assert.ok(isBranchName('main') && isBranchName('feature/x'));
  assert.ok(!isBranchName('a..b') && !isBranchName('/x') && !isBranchName('x.lock'));
  assert.deepEqual(normalizeSyncSettings({ enabled: 'yes', repo: 'bad', branch: '..' }), { enabled: false, repo: '', branch: '', lastUpload: null });
});

test('base64 keeps non-ASCII text intact', () => {
  assert.equal(Buffer.from(toBase64('héllo ✓ 你好'), 'base64').toString('utf8'), 'héllo ✓ 你好');
});

test('device flow: code, waiting, then connected with the account name; the token never reaches the page', async () => {
  const hub = fakeGitHub({ deviceAnswers: [{ error: 'authorization_pending' }, { error: 'slow_down', interval: 10 }] });
  const storage = memoryStorage();
  const sync = createGitHubSync({ storage, fetch: hub.fetch, clientId: 'Iv1.test' });
  const started = await sync.handleMessage({ type: 'lc-tutor:github-connect' }, page);
  assert.deepEqual([started.ok, started.userCode, started.verificationUri], [true, 'WDJB-MJHT', 'https://github.com/login/device']);
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-state' }, page)).pending.userCode, 'WDJB-MJHT');
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-poll' }, page), { ok: true, done: false, interval: 5 });
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-poll' }, page), { ok: true, done: false, interval: 10 });
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-poll' }, page), { ok: true, done: true });
  const state = await sync.handleMessage({ type: 'lc-tutor:github-state' }, page);
  assert.equal(state.connected, true);
  assert.equal(state.login, 'student');
  assert.equal(state.pending, null);
  assert.ok(!JSON.stringify(state).includes('tok-1'));
  assert.ok(!(GITHUB_PENDING_KEY in storage.data));
});

test('a denied sign-in ends the wait with a reason', async () => {
  const hub = fakeGitHub({ deviceAnswers: [{ error: 'access_denied' }] });
  const sync = createGitHubSync({ storage: memoryStorage(), fetch: hub.fetch, clientId: 'Iv1.test' });
  await sync.handleMessage({ type: 'lc-tutor:github-connect' }, page);
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-poll' }, page);
  assert.deepEqual(answer, { ok: false, done: true, error: 'Sign-in was cancelled on GitHub.' });
});

test('without a client id or GitHub access, Connect explains instead of calling GitHub', async () => {
  const hub = fakeGitHub();
  const noId = createGitHubSync({ storage: memoryStorage(), fetch: hub.fetch, clientId: '' });
  assert.equal((await noId.handleMessage({ type: 'lc-tutor:github-connect' }, page)).ok, false);
  const noAccess = createGitHubSync({ storage: memoryStorage(), fetch: hub.fetch, clientId: 'x', hasAccess: async () => false });
  assert.equal((await noAccess.handleMessage({ type: 'lc-tutor:github-connect' }, page)).ok, false);
  assert.equal(hub.requests.length, 0);
});

test('settings calls are refused from a problem tab, uploads from anywhere but a problem tab', async () => {
  const sync = createGitHubSync({ storage: memoryStorage(connected()), fetch: fakeGitHub().fetch, clientId: 'x' });
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-state' }, tab('two-sum')), { ok: false });
  assert.deepEqual(await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, page), { ok: false });
  assert.equal(await sync.handleMessage({ type: 'lc-tutor:other' }, page), undefined);
});

test('only repos the student can push to are listed', async () => {
  const sync = createGitHubSync({ storage: memoryStorage(connected()), fetch: fakeGitHub().fetch, clientId: 'x' });
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-repos' }, page);
  assert.deepEqual(answer.repos, [{ name: 'student/leetcode', private: false, defaultBranch: 'main' }]);
});

test('an accepted submission is one commit with both files; the same code again makes none', async () => {
  const hub = fakeGitHub();
  const storage = memoryStorage(connected());
  const sync = createGitHubSync({ storage, fetch: hub.fetch, clientId: 'x' });
  const first = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.equal(first.ok, true);
  assert.equal(first.unchanged, false);
  assert.equal(hub.commits(), 2);
  assert.ok(hub.files.get('0001-two-sum/solution.py').startsWith('class Solution'));
  assert.match(hub.files.get('0001-two-sum/README.md'), /# 1\. Two Sum/);
  assert.equal(hub.requests.find((r) => r.url.endsWith('/git/commits') && r.method === 'POST').body.message, 'Solved 1. Two Sum (Python3)');
  const again = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.deepEqual([again.ok, again.unchanged], [true, true]);
  assert.equal(hub.commits(), 2);
  const changed = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: { ...SUBMISSION, code: 'print(1)' } }, tab('two-sum'));
  assert.equal(changed.unchanged, false);
  assert.equal(hub.requests.filter((r) => r.url.endsWith('/git/commits') && r.method === 'POST').at(-1).body.message, 'Updated 1. Two Sum (Python3)');
  assert.equal(storage.data[GITHUB_SYNC_KEY].lastUpload.title, '1. Two Sum');
  assert.equal(storage.data[GITHUB_SYNC_KEY].lastUpload.ok, true);
});

test('an empty repo gets its first commit through the contents API', async () => {
  const hub = fakeGitHub({ empty: true });
  const sync = createGitHubSync({ storage: memoryStorage(connected()), fetch: hub.fetch, clientId: 'x' });
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.equal(answer.ok, true);
  assert.ok(hub.files.has('0001-two-sum/solution.py') && hub.files.has('0001-two-sum/README.md'));
});

test('a submission for another problem than the tab shows, or with sync off, is not uploaded', async () => {
  const hub = fakeGitHub();
  const off = createGitHubSync({ storage: memoryStorage(connected({ enabled: false })), fetch: hub.fetch, clientId: 'x' });
  assert.equal((await off.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'))).ok, false);
  const on = createGitHubSync({ storage: memoryStorage(connected()), fetch: hub.fetch, clientId: 'x' });
  assert.equal((await on.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('add-two-numbers'))).ok, false);
  assert.equal(hub.requests.length, 0);
});

test('a repo MyLeet cannot see is recorded as the last upload with what to do', async () => {
  const hub = fakeGitHub();
  const storage = memoryStorage(connected({ repo: 'student/missing' }));
  const sync = createGitHubSync({ storage, fetch: hub.fetch, clientId: 'x' });
  const answer = await sync.handleMessage({ type: 'lc-tutor:github-upload', submission: SUBMISSION }, tab('two-sum'));
  assert.equal(answer.ok, false);
  assert.match(answer.error, /cannot see student\/missing/);
  assert.equal(storage.data[GITHUB_SYNC_KEY].lastUpload.ok, false);
});

test('an expiring token is refreshed before use', async () => {
  const hub = fakeGitHub();
  const start = new Date('2026-12-02T10:00:00Z');
  const storage = memoryStorage({ ...connected(), [GITHUB_AUTH_KEY]: { token: 'old', refreshToken: 'ref-1', expiresAt: '2026-12-02T10:01:00Z', login: 'student' } });
  const sync = createGitHubSync({ storage, fetch: hub.fetch, clientId: 'x', now: () => start });
  await sync.handleMessage({ type: 'lc-tutor:github-repos' }, page);
  assert.equal(hub.requests.at(-1).auth, 'Bearer tok-2');
  assert.equal(storage.data[GITHUB_AUTH_KEY].token, 'tok-2');
});

test('disconnect forgets the token and turns uploads off but keeps the repo choice', async () => {
  const storage = memoryStorage(connected());
  const sync = createGitHubSync({ storage, fetch: fakeGitHub().fetch, clientId: 'x' });
  await sync.handleMessage({ type: 'lc-tutor:github-disconnect' }, page);
  assert.ok(!(GITHUB_AUTH_KEY in storage.data));
  assert.equal(storage.data[GITHUB_SYNC_KEY].enabled, false);
  assert.equal(storage.data[GITHUB_SYNC_KEY].repo, 'student/leetcode');
  assert.equal(await sync.wantsUploads(), false);
});

test('github-set checks what it saves', async () => {
  const storage = memoryStorage(connected());
  const sync = createGitHubSync({ storage, fetch: fakeGitHub().fetch, clientId: 'x' });
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-set', repo: 'nope' }, page)).ok, false);
  assert.equal((await sync.handleMessage({ type: 'lc-tutor:github-set', branch: 'dev', enabled: false }, page)).ok, true);
  assert.deepEqual([storage.data[GITHUB_SYNC_KEY].branch, storage.data[GITHUB_SYNC_KEY].enabled], ['dev', false]);
});
