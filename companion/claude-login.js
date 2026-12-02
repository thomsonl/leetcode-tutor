// companion/claude-login.js - whether the Claude CLI is signed in to a Claude subscription.
//
// `claude auth status` prints JSON with a `loggedIn` flag and exits 0 either way. Run
// without the API-key variables, so a key in the environment is never mistaken for the
// subscription (the subscription provider never uses one).

import { spawn } from 'node:child_process';

// { ok: true } signed in, { ok: false, signedOut: true } the CLI says no, and
// { ok: false } when it could not be asked (missing, timed out, unreadable).
export function checkClaudeLogin({ command = 'claude', commandArgs = [], env = process.env, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    const clean = { ...env };
    delete clean.ANTHROPIC_API_KEY;
    delete clean.ANTHROPIC_AUTH_TOKEN;
    let output = '';
    let child;
    try {
      child = spawn(command, [...commandArgs, 'auth', 'status'], { env: clean, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, message: err.message });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ ok: false, message: 'claude auth status did not answer' });
    }, timeoutMs);
    child.stdout.on('data', (c) => (output += c.toString()));
    child.stderr.on('data', () => {});
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, message: err.code === 'ENOENT' ? 'the Claude CLI was not found' : err.message });
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const status = JSON.parse(output);
        resolve(status && status.loggedIn === true ? { ok: true } : { ok: false, signedOut: true });
      } catch {
        resolve({ ok: false, message: 'claude auth status gave no answer' });
      }
    });
  });
}
