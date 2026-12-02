// extension/shared/github-sync.js - saves each accepted solution to the
// student's own GitHub repo, if they connected one in Settings.
//
// Sign-in is GitHub's device flow: Settings shows a short code, the student
// enters it on github.com, and the worker receives a user token. Only the
// app's public client id ships in the extension, never a client secret.
// The browser asks for github.com and api.github.com access (optional host
// permissions) when Connect is clicked, so nobody who never connects is asked.
//
// Storage (storage.local):
//   githubAuth:    { token, refreshToken?, expiresAt?, login, avatarUrl } the
//                  token is only ever sent to GitHub, never to a page.
//   githubPending: { deviceCode, userCode, verificationUri, expiresAt, interval }
//                  while a sign-in waits for the student on github.com.
//   githubSync:    { enabled, repo: "owner/name", branch, lastUpload }
//
// What one accepted submission becomes, one commit in the chosen repo:
//   <number>-<slug>/solution.<ext>   the accepted code (one file per language)
//   <number>-<slug>/README.md        title, link, difficulty, topics, runtime,
//                                    memory and the date
// Solving it again (in the same language) updates both files; a submission
// whose files are unchanged makes no commit. The Tutor's notes are never sent.
//
// Messages the worker answers (handleMessage):
//   from the extension's own pages (Settings):
//     lc-tutor:github-state        what the GitHub card shows
//     lc-tutor:github-connect      starts the device flow: { userCode, verificationUri }
//     lc-tutor:github-poll         asks GitHub once whether the code was entered
//     lc-tutor:github-cancel       forgets a waiting sign-in
//     lc-tutor:github-disconnect   forgets the token and the repo choice
//     lc-tutor:github-repos        repos the student can push to
//     lc-tutor:github-set          { enabled?, repo?, branch? }
//   from a problem tab (content.js, after an accepted submission):
//     lc-tutor:github-upload       { slug, submission }
//
// Pure JavaScript with no Node API (extension/shared.test.js checks that).

// Filled in once the MyLeet GitHub App is registered (with device flow on).
export const GITHUB_CLIENT_ID = '';
// The app's slug on github.com, for the "choose which repos" link.
export const GITHUB_APP_SLUG = 'myleet';

export const GITHUB_AUTH_KEY = 'githubAuth';
export const GITHUB_PENDING_KEY = 'githubPending';
export const GITHUB_SYNC_KEY = 'githubSync';
export const GITHUB_ORIGINS = ['https://github.com/*', 'https://api.github.com/*'];
const API = 'https://api.github.com';
const STORE_URL = 'https://chromewebstore.google.com/detail/klolbndoiokcflamiielknjgoojjkbdc';

const MAX_CODE = 200_000;
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// LeetCode's language ids and the file extension each one is saved with.
export const LANGUAGE_EXTENSIONS = {
  cpp: 'cpp', java: 'java', python: 'py', python3: 'py', c: 'c', csharp: 'cs', javascript: 'js',
  typescript: 'ts', php: 'php', swift: 'swift', kotlin: 'kt', dart: 'dart', golang: 'go', ruby: 'rb',
  scala: 'scala', rust: 'rs', racket: 'rkt', erlang: 'erl', elixir: 'ex', mysql: 'sql', mssql: 'sql',
  oraclesql: 'sql', postgresql: 'sql', pythondata: 'py', pandas: 'py', bash: 'sh', cangjie: 'cj',
};

export function isRepoName(value) {
  return typeof value === 'string' && REPO_RE.test(value) && !value.split('/')[1].startsWith('.');
}

export function isBranchName(value) {
  return typeof value === 'string' && BRANCH_RE.test(value) && !value.includes('..') && !value.startsWith('/') && !value.endsWith('/') && !value.endsWith('.lock');
}

export function normalizeSyncSettings(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {
    enabled: r.enabled === true,
    repo: isRepoName(r.repo) ? r.repo : '',
    branch: isBranchName(r.branch) ? r.branch : '',
    lastUpload: null,
  };
  const last = r.lastUpload;
  if (last && typeof last === 'object' && typeof last.at === 'string' && typeof last.title === 'string') {
    out.lastUpload = {
      at: last.at,
      title: last.title.slice(0, 200),
      ok: last.ok === true,
      unchanged: last.unchanged === true,
      url: typeof last.url === 'string' && last.url.startsWith('https://github.com/') ? last.url : '',
      error: typeof last.error === 'string' ? last.error.slice(0, 300) : '',
    };
  }
  return out;
}

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

// LeetCode's submissionDetails answer, checked and trimmed to what is saved.
// Returns null when something needed is missing.
export function normalizeSubmission(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const q = raw.question;
  const lang = raw.lang && typeof raw.lang === 'object' ? raw.lang : {};
  if (!q || typeof q !== 'object' || typeof q.titleSlug !== 'string' || !SLUG_RE.test(q.titleSlug) || q.titleSlug.length > 120) return null;
  if (typeof raw.code !== 'string' || !raw.code.trim() || raw.code.length > MAX_CODE) return null;
  const langId = typeof lang.name === 'string' ? lang.name.toLowerCase() : '';
  if (!Object.hasOwn(LANGUAGE_EXTENSIONS, langId)) return null;
  const number = text(q.questionFrontendId, 20).trim();
  const pct = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? Math.round(v * 100) / 100 : null);
  const ts = Number(raw.timestamp);
  return {
    slug: q.titleSlug,
    number,
    title: text(q.title, 200).trim() || q.titleSlug,
    difficulty: ['Easy', 'Medium', 'Hard'].includes(q.difficulty) ? q.difficulty : '',
    topics: Array.isArray(q.topicTags) ? q.topicTags.map((t) => text(t && t.name, 60).trim()).filter(Boolean).slice(0, 20) : [],
    lang: langId,
    langName: text(lang.verboseName, 40).trim() || langId,
    code: raw.code,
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

export function solutionFiles(sub, now = new Date()) {
  const folder = folderName(sub);
  return [
    { path: `${folder}/solution.${LANGUAGE_EXTENSIONS[sub.lang]}`, content: sub.code.endsWith('\n') ? sub.code : `${sub.code}\n` },
    { path: `${folder}/README.md`, content: renderReadme(sub, now) },
  ];
}

const mdEscape = (s) => s.replace(/([\\`*_[\]|<>#])/g, '\\$1');

export function renderReadme(sub, now = new Date()) {
  const date = new Date(sub.timestamp ? sub.timestamp * 1000 : now).toISOString().slice(0, 10);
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
    '| Language | Runtime | Memory | Accepted |',
    '| --- | --- | --- | --- |',
    `| ${mdEscape(sub.langName)} | ${stat(sub.runtime, sub.runtimePercentile)} | ${stat(sub.memory, sub.memoryPercentile)} | ${date} |`,
    '',
    `Saved by [MyLeet](${STORE_URL}).`,
    ''
  );
  return lines.join('\n');
}

export function commitMessage(sub, updated) {
  const name = sub.number ? `${sub.number}. ${sub.title}` : sub.title;
  return `${updated ? 'Updated' : 'Solved'} ${name} (${sub.langName})`;
}

// UTF-8 text as base64, for the contents API.
export function toBase64(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// The worker's side. `storage` is { get(keys), set(items), remove(keys) },
// `fetch` the browser's fetch, `hasAccess()` whether github.com and
// api.github.com may be reached.
export function createGitHubSync({ storage, fetch, hasAccess = async () => true, clientId = GITHUB_CLIENT_ID, now = () => new Date(), log = () => {} }) {
  let chain = Promise.resolve();
  const queued = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };

  async function read() {
    const stored = (await storage.get([GITHUB_AUTH_KEY, GITHUB_PENDING_KEY, GITHUB_SYNC_KEY])) || {};
    const auth = stored[GITHUB_AUTH_KEY];
    return {
      auth: auth && typeof auth === 'object' && typeof auth.token === 'string' && auth.token ? auth : null,
      pending: stored[GITHUB_PENDING_KEY] && typeof stored[GITHUB_PENDING_KEY] === 'object' ? stored[GITHUB_PENDING_KEY] : null,
      sync: normalizeSyncSettings(stored[GITHUB_SYNC_KEY]),
    };
  }

  async function oauth(path, params) {
    const response = await fetch(`https://github.com/login/${path}`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const body = await response.json().catch(() => null);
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

  // A token that is about to expire is refreshed first (GitHub App user
  // tokens last 8 hours unless the app turns expiry off).
  async function token() {
    const { auth } = await read();
    if (!auth) throw new GitHubError('Not connected to GitHub', 401);
    if (!auth.expiresAt || Date.parse(auth.expiresAt) - now().getTime() > 5 * 60 * 1000) return auth.token;
    if (!auth.refreshToken) throw new GitHubError('GitHub sign-in expired. Connect again.', 401);
    const body = await oauth('oauth/access_token', { client_id: clientId, grant_type: 'refresh_token', refresh_token: auth.refreshToken });
    if (!body.access_token) {
      await storage.set({ [GITHUB_AUTH_KEY]: { ...auth, expired: true } });
      throw new GitHubError('GitHub sign-in expired. Connect again.', 401);
    }
    await storage.set({ [GITHUB_AUTH_KEY]: tokenRecord(body, auth) });
    return body.access_token;
  }

  async function gh(path, { method = 'GET', body, allow = [] } = {}) {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${await token()}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (allow.includes(response.status)) return { status: response.status, body: null };
    const data = response.status === 204 ? {} : await response.json().catch(() => null);
    if (!response.ok) {
      const reason = data && typeof data.message === 'string' ? data.message : `status ${response.status}`;
      throw new GitHubError(`GitHub: ${reason}`, response.status);
    }
    return { status: response.status, body: data };
  }

  async function state() {
    const { auth, pending, sync } = await read();
    const at = now().getTime();
    return {
      ok: true,
      configured: Boolean(clientId),
      appSlug: GITHUB_APP_SLUG,
      origins: GITHUB_ORIGINS,
      connected: Boolean(auth) && !auth.expired,
      expired: Boolean(auth && auth.expired),
      login: auth ? auth.login || '' : '',
      avatarUrl: auth && typeof auth.avatarUrl === 'string' && auth.avatarUrl.startsWith('https://') ? auth.avatarUrl : '',
      pending: pending && Date.parse(pending.expiresAt) > at ? { userCode: pending.userCode, verificationUri: pending.verificationUri, expiresAt: pending.expiresAt } : null,
      ...sync,
    };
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
      await storage.set({ [GITHUB_AUTH_KEY]: { ...auth, login: text(user.login, 39), avatarUrl: text(user.avatar_url, 300) } });
    } catch (err) {
      log(`could not read the GitHub account: ${err.message}`);
    }
    return { ok: true, done: true };
  }

  async function cancel() {
    await storage.remove([GITHUB_PENDING_KEY]);
    return { ok: true };
  }

  async function disconnect() {
    await storage.remove([GITHUB_AUTH_KEY, GITHUB_PENDING_KEY]);
    const { sync } = await read();
    await storage.set({ [GITHUB_SYNC_KEY]: { ...sync, enabled: false } });
    return { ok: true };
  }

  async function repos() {
    const { body } = await gh('/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member');
    const list = (Array.isArray(body) ? body : [])
      .filter((r) => r && isRepoName(r.full_name) && (!r.permissions || r.permissions.push))
      .map((r) => ({ name: r.full_name, private: r.private === true, defaultBranch: isBranchName(r.default_branch) ? r.default_branch : 'main' }));
    return { ok: true, repos: list };
  }

  async function set(message) {
    const { sync } = await read();
    const next = { ...sync };
    if (typeof message.enabled === 'boolean') next.enabled = message.enabled;
    if (message.repo !== undefined) {
      if (message.repo !== '' && !isRepoName(message.repo)) return { ok: false, error: 'Not a repo name.' };
      next.repo = message.repo;
    }
    if (message.branch !== undefined) {
      if (message.branch !== '' && !isBranchName(message.branch)) return { ok: false, error: 'Not a branch name.' };
      next.branch = message.branch;
    }
    await storage.set({ [GITHUB_SYNC_KEY]: next });
    return { ok: true };
  }

  // Whether an accepted submission should be read and sent here.
  async function wantsUploads() {
    const { auth, sync } = await read();
    return Boolean(auth && !auth.expired && sync.enabled && sync.repo);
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

  async function commitFiles(repo, branch, files, message) {
    const ref = await gh(`/repos/${repo}/git/ref/heads/${encodePath(branch)}`, { allow: [404, 409] });
    if (!ref.body) return putFiles(repo, branch, files, message);
    const parent = ref.body.object.sha;
    const { body: parentCommit } = await gh(`/repos/${repo}/git/commits/${parent}`);
    const { body: tree } = await gh(`/repos/${repo}/git/trees`, {
      method: 'POST',
      body: { base_tree: parentCommit.tree.sha, tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })) },
    });
    if (tree.sha === parentCommit.tree.sha) return { url: '', unchanged: true };
    const { body: commit } = await gh(`/repos/${repo}/git/commits`, { method: 'POST', body: { message, tree: tree.sha, parents: [parent] } });
    await gh(`/repos/${repo}/git/refs/heads/${encodePath(branch)}`, { method: 'PATCH', body: { sha: commit.sha } });
    return { url: commit.html_url || `https://github.com/${repo}/commit/${commit.sha}`, unchanged: false };
  }

  async function upload(raw, pageSlug) {
    const sub = normalizeSubmission(raw);
    if (!sub || sub.slug !== pageSlug) return { ok: false, error: 'Not a submission for this problem.' };
    return queued(async () => {
      const { sync } = await read();
      if (!(await wantsUploads())) return { ok: false, error: 'GitHub sync is off.' };
      const title = sub.number ? `${sub.number}. ${sub.title}` : sub.title;
      const record = (fields) => storage.set({ [GITHUB_SYNC_KEY]: { ...sync, lastUpload: { at: now().toISOString(), title, ...fields } } });
      try {
        let branch = sync.branch;
        if (!branch) {
          const { body: info } = await gh(`/repos/${sync.repo}`);
          branch = isBranchName(info.default_branch) ? info.default_branch : 'main';
        }
        const files = solutionFiles(sub, now());
        const existed = await gh(`/repos/${sync.repo}/contents/${encodePath(files[0].path)}?ref=${encodeURIComponent(branch)}`, { allow: [404, 409] });
        const result = await commitFiles(sync.repo, branch, files, commitMessage(sub, Boolean(existed.body)));
        await record({ ok: true, unchanged: result.unchanged, url: result.url, error: '' });
        return { ok: true, ...result };
      } catch (err) {
        const error = err.status === 404 ? `MyLeet cannot see ${sync.repo}. Give it access on GitHub.` : err.message;
        log(`GitHub upload failed: ${err.message}`);
        await record({ ok: false, unchanged: false, url: '', error });
        return { ok: false, error };
      }
    });
  }

  async function handleMessage(message, { fromPage, pageSlug }) {
    if (!message || typeof message !== 'object' || typeof message.type !== 'string' || !message.type.startsWith('lc-tutor:github-')) return undefined;
    try {
      if (message.type === 'lc-tutor:github-upload') return pageSlug ? await upload(message.submission, pageSlug) : { ok: false };
      if (!fromPage) return { ok: false };
      switch (message.type) {
        case 'lc-tutor:github-state': return await state();
        case 'lc-tutor:github-connect': return await connect();
        case 'lc-tutor:github-poll': return await poll();
        case 'lc-tutor:github-cancel': return await cancel();
        case 'lc-tutor:github-disconnect': return await disconnect();
        case 'lc-tutor:github-repos': return await repos();
        case 'lc-tutor:github-set': return await set(message);
        default: return { ok: false };
      }
    } catch (err) {
      log(`GitHub: ${err && err.message}`);
      return { ok: false, error: err && err.status === 401 ? 'GitHub sign-in expired. Connect again.' : 'Could not reach GitHub.' };
    }
  }

  return { handleMessage, wantsUploads, upload, state };
}
