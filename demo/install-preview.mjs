#!/usr/bin/env node
// demo/install-preview.mjs - the installation preview, separate from the
// product preview (preview.mjs). It is a teleprompter for a screen recording of
// installing the way a user does: from the Chrome Web Store, not from the repo.
//
//   node demo/install-preview.mjs          show the script, scene by scene
//   node demo/install-preview.mjs --auto   timed, no Enter between scenes
//   node demo/install-preview.mjs --platform=windows   only Windows scenes
//   node demo/install-preview.mjs --scene=store,add
//
// It does not touch the browser or install anything: you do each step by hand
// on screen while it prints what to say and what to do.

import { INSTALL_SCENES } from './scenes.mjs';
import { announce, closePrompt, finishScene, parseArgs, sleep } from './lib.mjs';

const opts = parseArgs(process.argv.slice(2));

try {
  for (const scene of INSTALL_SCENES) {
    if (opts.only && !opts.only.includes(scene.id)) continue;
    if (scene.platform && opts.platform !== 'both' && scene.platform !== opts.platform) continue;
    await announce(scene, opts);
    const t0 = Date.now();
    if (scene.onScreen) console.log(`  [on screen] ${scene.onScreen}`);
    if (scene.command) console.log(`\n  $ ${scene.command}\n`);
    if (opts.pace === 'auto') await sleep(500);
    await finishScene(scene, opts, Date.now() - t0);
  }
} finally {
  closePrompt();
}
