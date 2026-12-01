// demo/lib.mjs - the teleprompter and small helpers shared by the two demo
// scripts. No dependencies.

import readline from 'node:readline';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dim = (s) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);
const bold = (s) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);

export function parseArgs(argv) {
  const opts = { pace: 'manual', only: null, platform: 'both', shots: null, headless: false, help: false };
  for (const a of argv) {
    if (a === '--auto') opts.pace = 'auto';
    else if (a === '--headless') opts.headless = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a.startsWith('--shots=')) opts.shots = a.slice('--shots='.length);
    else if (a.startsWith('--platform=')) opts.platform = a.slice('--platform='.length);
    else if (a.startsWith('--scene=')) opts.only = a.slice('--scene='.length).split(',');
    else throw new Error(`unknown option ${a}`);
  }
  if (!['linux', 'windows', 'both'].includes(opts.platform)) throw new Error('--platform is linux, windows or both');
  return opts;
}

let rl = null;
export function ask(prompt) {
  rl ||= readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(prompt, resolve));
}
export function closePrompt() {
  if (rl) rl.close();
  rl = null;
}

// Speaking time for a scene's lines, at about 2.6 words a second, plus a beat.
export function speakingMs(lines) {
  const words = lines.join(' ').split(/\s+/).length;
  return Math.round((words / 2.6) * 1000) + 800;
}

// Prints the scene's narration. In manual pace it waits for Enter first (so
// the recording starts when you are ready); in auto pace it just goes.
export async function announce(scene, { pace }) {
  console.log(`\n${bold(scene.title)}`);
  for (const line of scene.say) console.log(`  "${line}"`);
  if (pace === 'manual') await ask(dim('  Enter to play this scene '));
}

// Holds the scene's end so the narration can finish: auto pace only, since in
// manual pace the next Enter is the cue.
export async function finishScene(scene, { pace }, playedMs) {
  if (pace !== 'auto') return;
  const left = speakingMs(scene.say) - playedMs;
  if (left > 0) await sleep(left);
}
