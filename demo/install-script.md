# Installation preview script

The recording for a fresh install, about one minute.
It installs the way a user does, from the Chrome Web Store, not from the repo.
Separate from the product preview (`README.md`).
The same lines are in `scenes.mjs`, and `node demo/install-preview.mjs` prints them scene by scene, with what to do on screen.

Record on a fresh Chrome profile with the extension not installed.
Store listing: https://chromewebstore.google.com/detail/klolbndoiokcflamiielknjgoojjkbdc

| Scene | On screen | Say |
| --- | --- | --- |
| 1. The Web Store | The listing: name, screenshots, the Add to Chrome button. | Installing is the same as any Chrome extension. Find it in the Chrome Web Store. |
| 2. Add it | Add to Chrome, the confirmation dialog, then the toolbar icon (pin it from the puzzle menu). | I click Add to Chrome, and then Add extension. It is installed. |
| 3. Pick a model | The Settings tab, Claude subscription chosen, the Helper card showing the install command with the extension id filled in. | The first thing to do is choose a model in Settings. A local model or an API key works right away. For my Claude subscription, it needs a small helper, and Settings shows me the one command to run. |
| 4a. The helper, Linux and Mac | A terminal running `npx leetcode-capture-helper install --chrome-id <id>`, then the Helper card going from yellow to green with "Running". | On Linux or Mac, I paste the command into a terminal. Back in Settings, the Helper light turns green, and my choice saves by itself. |
| 4b. The helper, Windows | PowerShell running the same command (red progress text is expected), then the Helper card going green. | On Windows, I paste the same command into PowerShell. PowerShell prints some progress in red, which is normal, not an error. Back in Settings, the Helper light turns green. |
| 5. Open a problem | leetcode.com/problems/two-sum, the Chrome Allow prompt, the Tutor tab selected. | Open any LeetCode problem. If Chrome asks about local network access, choose Allow. The tutor only runs on your own computer. The Tutor tab sits next to Description. That is the whole setup. |

## Both platforms

Record the whole flow once on Linux (or Mac) and once on Windows.
Only scene 4 differs: the terminal.
Chrome, the store, Settings and LeetCode look the same on both, so the other scenes can be reused from either take.

```sh
node demo/install-preview.mjs --platform=linux     # scenes 1 to 3, 4a, 5
node demo/install-preview.mjs --platform=windows   # scenes 1 to 3, 4b, 5
```

## Notes for the take

- Scenes 4a and 4b are only for a Claude or ChatGPT subscription.
  It needs Node, and a signed-in `claude` or `codex` in a terminal first, otherwise the Helper light shows "Sign-in needed".
  Skip them (`--scene=store,add,model,first-problem`) if the recording uses an API key or a local model.
- The helper command in Settings has the extension id filled in, so show that command rather than typing it from memory.
- The store serves 1.4.0, so the install shows the current Settings page, the progress popup and the Changelog tab.
- To redo a take, remove the extension in `chrome://extensions`, and run `npx leetcode-capture-helper uninstall` if the helper was installed.
