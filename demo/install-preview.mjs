#!/usr/bin/env node
// demo/install-preview.mjs - the installation preview, separate from the
// product preview (preview.mjs). It is a teleprompter for a screen recording of
// a fresh install: it prints each scene's narration and the command to type.
//
//   node demo/install-preview.mjs          show the script, scene by scene
//   node demo/install-preview.mjs --auto   timed, no Enter between scenes
//   node demo/install-preview.mjs --run    also run the real install script
//
// With --run it runs install.sh (or install.ps1 on Windows) for real, which
// adds the extension to Chrome and installs the helper on THIS machine. Record
// it on a fresh profile or a spare machine, and uninstall afterwards with the
// steps in the README.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTALL_SCENES } from './scenes.mjs';
import { announce, closePrompt, finishScene, parseArgs, sleep } from './lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const opts = parseArgs(process.argv.slice(2));

try {
  for (const scene of INSTALL_SCENES) {
    if (opts.only && !opts.only.includes(scene.id)) continue;
    await announce(scene, opts);
    const t0 = Date.now();
    if (scene.command) {
      const win = process.platform === 'win32';
      const command = win ? scene.windows : scene.command;
      console.log(`\n  $ ${command}\n`);
      if (opts.run) {
        const result = win
          ? spawnSync('powershell', ['-ExecutionPolicy', 'Bypass', '-File', 'install.ps1'], { cwd: root, stdio: 'inherit' })
          : spawnSync('sh', ['install.sh'], { cwd: root, stdio: 'inherit' });
        if (result.status !== 0) throw new Error(`the install script exited with ${result.status}`);
      } else {
        await sleep(1500);
      }
    }
    await finishScene(scene, opts, Date.now() - t0);
  }
} finally {
  closePrompt();
}
