# Chrome Web Store submission checklist

The Web Store already has this extension published as "LeetCode Capture" 1.0.0 (item ID klolbndoiokcflamiielknjgoojjkbdc, seen in the dashboard on 2026-11-05).
This release is an update to that item: upload the zip on its Package tab, then update the Store listing, Privacy and Distribution tabs.
Every dashboard field below has final text ready to paste.
The listing text, single purpose and permission justifications are shared with Firefox, so `AMO_SUBMISSION_CHECKLIST.md` points back here for them.

## Version

`manifest.json` is at `1.5.1`, and that is the version for this upload.
The store only needs each upload to carry a higher version than the one live there, and 1.5.1 is higher than the 1.4.0 that is live (1.4.1 and 1.5.0 were never uploaded).
The store only requires each upload to carry a higher version than the last one; bump before any later upload.

## Must be done before you press Submit

1. Done 2026-12-11: `main` is pushed (c16ad70), so the privacy policy URL below serves the current policy, including the company-list check.
2. Done 2026-12-11: helper 0.1.7 is on npm (MyLeet 1.5.1 asks for 0.1.7 or newer), so the full description, with the subscription line, is the one to paste.
3. Done 2026-12-11: `npm test` (505 pass), `npm run lint:amo` (0 errors) and all 19 e2e scripts in `extension/e2e/`.
4. Run `npm run build:chrome` in `extension/` and upload `extension/web-ext-artifacts/leetcode_capture-chrome-1.5.1.zip`.
   That is the chrome build of `scripts/build.mjs` (no `background.scripts`, which Chrome warns about), zipped with `manifest.json` at the root.
   `npm run build:amo` makes the Firefox package and is not the one to upload here.

## What changed since the store-prep version

The earlier store drafts described a capture-only extension that sent Run and Submit attempts to a relay on `localhost:8135`.
This release is a tutor:

- A Tutor tab on every LeetCode problem page, next to Description and Submissions, where replies stream in and the student can type to the tutor.
- An options page (Settings) to pick the provider and where the tutor runs.
- An in-browser runtime: the extension's background worker talks directly to a local model server, or to the OpenAI, Claude, Gemini or Grok API with the student's own key.
- An optional helper runtime for the Claude and ChatGPT subscriptions, through a separately installed Native Messaging helper that starts the local companion and relay.
- New optional permissions, requested at runtime only: host access to the one model server the student configures, and `nativeMessaging` for the helper.
- The `storage` permission, for the settings, API keys and solved problems.
- Progress tracking and "Practice a skill" suggestions, built from lists and LeetCode's public problem metadata bundled in the package (`shared/catalog.js`, `shared/roadmap.js`, `shared/problem-index.js`); no new permission and no network use for them.
- A new manifest description.
- Optional GitHub sync (Settings): signs in with GitHub's device flow for the "MyLeet for LeetCode" GitHub App and commits the user's submissions to a repository they own. It uses the existing optional host permissions, asked for `https://github.com/*` and `https://api.github.com/*` only when the user presses Connect GitHub.
- A Companies tab with company problem lists. A copy ships in the package; each time the tab opens it fetches one small public file (`version.json`) from the project's public GitHub data branch on `raw.githubusercontent.com`, and downloads `companies.json` only when newer lists exist. Plain data, never run as code, no user data sent, and no permission needed (GitHub serves these files to any origin).
- The `alarms` permission (no install warning), so a GitHub commit that failed is tried again later, with backoff, even after the background worker stopped.

## Files to upload

| What | Where | Notes |
|---|---|---|
| Extension zip | Package tab | `extension/web-ext-artifacts/leetcode_capture-chrome-1.5.1.zip` after `npm run build:chrome` |
| Store icon, 128x128 PNG | Store listing tab | `extension/store-assets/store-icon-128.png` (96x96 artwork with 16 px of transparent padding, as the store's image guidelines ask) |
| Screenshots, 1280x800 | Store listing tab | The four `extension/store-assets/shot-*.png`, in order (captions below; made on 2026-11-25 from the real extension on a real problem page) |
| Small promo tile, 440x280 | Store listing tab | `extension/store-assets/promo-small-440x280.png` |

`extension/icons/icon-128.png` (in the zip) is a valid 128x128 RGBA PNG, full bleed, used by Chrome itself; the padded copy is only for the listing.
Both come from `design/icon.svg`; the 16x16 toolbar size comes from `design/icon-small.svg` (heavier lines and larger dots, which the full design loses at 16 pixels).
The store's guidelines ask promo tiles to avoid text; the tile carries only the name and three short feature labels (Tutoring, Mock Interviews, Progress Tracking), on charcoal with the logo mark and orange dividers.

## Screenshots and captions

The dashboard shows screenshots in upload order.
If it offers a caption or description field for a screenshot, paste these; otherwise they only fix the order.

1. `shot-1-tutor-hint.png`:
   `Ask for a hint in the Tutor tab and get a question that points the way, not the answer.`
2. `shot-2-interviewer.png`:
   `Switch to Interviewer mode for a mock interview on the same problem.`
3. `shot-3-progress.png`:
   `See your progress through a problem list of your choice, with the next problem to work on.`
4. `shot-4-settings.png`:
   `Choose the model: a local model, your own OpenAI, Claude, Gemini or Grok key, or your Claude or ChatGPT subscription.`

## Store listing tab

**Name (6 characters, max 75; it is the manifest `name`):** `MyLeet`

"Name" under "Decisions" at the end records why this wording was chosen.

**Summary (129 characters, max 132; it is the manifest `description`):**

```
A tutor for LeetCode problems: hints and Submit reviews from a local model, your API key or subscription, plus progress tracking.
```

**Description:**

```
MyLeet adds a Tutor tab to each problem page on leetcode.com. It sees your Runs, Submits and the code in your editor, and coaches you with hints and questions instead of handing you the answer. It gives a full solution only when you ask for one.

This is an independent project by one developer. It is not affiliated with or endorsed by LeetCode.

Tutor
- Click the Tutor tab next to Description and Submissions.
- Ask for a hint, ask why your code fails, or ask about its complexity. The tutor already has your code, so you never paste it.
- When you Submit, the tutor reviews that attempt.
- Switch to Interviewer mode for a mock interview.

Progress and practice
- See how far you are through a well-known problem list, with the next problem to try.
- Pick a skill and get three problems near your level.
- Optional: connect GitHub to save your accepted solutions (or every submission) to a repo of your own, one folder per problem.

Choose your model in Settings
- A local model, such as Ollama. Your code stays on your computer.
- Your own OpenAI, Claude, Gemini or Grok API key.
- Your Claude or ChatGPT subscription, through a free helper program you install (needs Node.js).
The newest version of the model you pick is always used.

Privacy
- Your code, the problem text and your messages go only to the provider you choose.
- Keys and progress stay in your browser. No analytics, no ads, no tracking, and nothing is sent to the developer.
- GitHub sync is off until you connect it, and then sends your solutions only to the repo you pick.
- The first time the Tutor tab starts, Chrome may ask whether leetcode.com may "access other apps and services on this device". Choose Allow: it only talks to the tutor at localhost:8135.

Source code, setup help and the privacy policy: https://github.com/thomsonl/leetcode-capture
```

"LeetCode" appears twice above as a word (the product name and the "not affiliated" line), plus leetcode.com and the repository address (the store counts more than five repeats of a keyword as spam).
The "not affiliated" line sits in the first lines on purpose, right after the name that carries the trademark.

**Description without the subscription line** (only if the helper is not yet on npm): paste the block above with the third bullet under "Choose your model in Settings" removed.

**Category:** Education

**Language:** English

## Additional fields (Store listing tab)

**Homepage URL:** https://github.com/thomsonl/leetcode-capture

**Support URL:** https://github.com/thomsonl/leetcode-capture/issues

**Mature content:** No

## Test instructions (Access, Test instructions; no credentials needed)

**Additional instructions (440 characters, max 500):**

```
Open any problem on leetcode.com, for example /problems/two-sum/, and click the Tutor tab next to Description. The tutor needs a model: click the gear in the Tutor tab header and add one. The easiest to test is an OpenAI, Claude, Gemini or Grok API key (nothing to install). The Claude and ChatGPT subscription options need the optional helper (npx leetcode-capture-helper install, requires Node). The progress popup (bar graph button) needs no setup.
```

## Privacy practices tab

**Single purpose description:**

```
Tutor the user on the LeetCode problem they are solving: read the problem and their code when they Run, Submit or message the tutor and send it only to the AI model provider they chose, and track which problems they solved so it can show their progress, suggest what to practice next and, if they connect GitHub, keep their solutions in a repository of their own.
```

**Permission justifications:**

- `storage`:

  ```
  Saves the user's tutor settings (chosen provider, model, server address), their own OpenAI, Claude, Gemini or Grok API key if they enter one, the problems they solved or starred, the problem list they work on, where they placed the Tutor tab and, if they connect GitHub, their GitHub sign-in token and chosen repository, in the browser's local extension storage. Nothing in storage is sent anywhere except a key or token to its own service.
  ```

- `alarms`:

  ```
  Only used by the optional GitHub sync: when committing a solution to the user's own repository fails (GitHub down, no connection), one alarm tries again in a few minutes, waiting longer after each failure, and is cleared once the commit goes through or the user disconnects GitHub.
  ```

- `nativeMessaging` (optional, never granted at install):

  ```
  Only requested when the user chooses a Claude or ChatGPT subscription and presses "Allow starting the helper" in Settings. It lets the extension start and stop a helper program the user installed themselves, which runs the tutor on their own computer with their own sign-in.
  ```

- Host permission `http://localhost:8135/*`:

  ```
  The optional helper runs a relay server on the user's own computer at localhost:8135. In the helper runtime the extension sends Run and Submit attempts and Tutor messages to it and reads the tutor's replies and settings from it. While no provider is chosen, the Tutor tab only checks whether a tutor the user started from a terminal answers there. It is a fixed loopback address, never a remote server.
  ```

- Optional host permissions `http://*/*` and `https://*/*`:

  ```
  Never granted at install. When the user saves or tests a provider in Settings, the extension asks for exactly one origin: their local model server's address (for example localhost:11434 or a machine on their network), https://api.openai.com or a custom OpenAI-compatible address, https://api.anthropic.com, https://generativelanguage.googleapis.com (Gemini) or https://api.x.ai (Grok). When the user presses Connect GitHub in Settings, it asks for https://github.com and https://api.github.com, to sign in and to commit their submissions to their own repository. The broad pattern exists only because the model server's address is whatever the user types.
  ```

- Content scripts on `https://leetcode.com/problems/*` (if asked):

  ```
  The extension's purpose is tutoring on LeetCode problem pages: it adds the Tutor tab there, reads the problem and the user's editor code when they Run, Submit or message the tutor, and notices when LeetCode accepts their submission. It runs on no other pages.
  ```

- Web accessible resources `inject.js`, `layout-bridge.js` and `progress-card.html` (matches `https://leetcode.com/*`, if asked):

  ```
  Both run in the LeetCode page's own context. inject.js reads the full text of the Monaco editor (the rendered editor only holds the lines on screen) and reads only the accepted or not verdict of the user's own submission. layout-bridge.js places the Tutor tab in LeetCode's tab layout. progress-card.html is the extension's own progress page, shown in a frame inside the Tutor tab's progress popup; it holds no data of its own and reads the same local progress storage. The pattern is broader than the content script's because Chrome rejects the extension when the two are identical.
  ```

**Are you using remote code?** No, I am not using remote code.

```
All JavaScript ships in the package. Model replies are shown as text and never executed, and the bundled problem data and the company lists it fetches from the project's public GitHub data branch are plain JSON data, never run.
```

**Data usage, what the extension collects or handles** (the store counts data kept only in the browser too):

- [x] **Website content**: the problem text and the user's code in the editor, sent to the provider they chose; with GitHub sync on, the user's own submissions, committed to their own repository.
- [x] **Personal communications**: the messages the user types to the tutor.
- [x] **Authentication information**: the user's own OpenAI, Claude, Gemini or Grok API key, kept in local extension storage and sent only to that provider; with GitHub sync on, their GitHub sign-in token, sent only to GitHub.
- [x] **User activity**: the extension notices Run and Submit clicks and their keyboard shortcuts on problem pages, and reads LeetCode's accepted verdict from the page's own result request to record solved problems locally.
- [x] **Personally identifiable information**: with GitHub sync on, the user's GitHub account name and avatar address, shown in Settings and never sent anywhere else.
- [ ] Health information
- [ ] Financial and payment information
- [ ] Location
- [ ] Web history (it keeps which problems were solved and when, never which pages were visited; see "Decisions")

**Certifications (check all three):**

- [x] I do not sell or transfer user data to third parties, outside of the approved use cases.
- [x] I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- [x] I do not use or transfer user data to determine creditworthiness or for lending purposes.

**Privacy policy URL:**
https://raw.githubusercontent.com/thomsonl/leetcode-capture/main/extension/PRIVACY_POLICY.md

It must serve the current policy (dated 2026-12-02) before you submit, so merge first (step 1 above).
The rendered page https://github.com/thomsonl/leetcode-capture/blob/main/extension/PRIVACY_POLICY.md works too, if you prefer it.

## Distribution tab

- **Visibility:** Public works for the browser runtime, which needs nothing else installed.
  Unlisted is a safe first pass if the helper is not on npm yet.
- **Regions:** All regions.

## Policies this was checked against (2026-11-05)

- Program policies: https://developer.chrome.com/docs/webstore/program-policies/policies
- Limited use: https://developer.chrome.com/docs/webstore/program-policies/limited-use
- User data FAQ (local-only data still counts; data exchanged with a native program on the same computer or a user-specified server is exempt from the secure-transmission rule): https://developer.chrome.com/docs/webstore/program-policies/user-data-faq
- Impersonation and intellectual property: https://developer.chrome.com/docs/webstore/program-policies/impersonation-and-intellectual-property
- Keyword spam: https://developer.chrome.com/docs/webstore/program-policies/spam-faq
- Privacy practices tab: https://developer.chrome.com/docs/webstore/cws-dashboard-privacy
- Images: https://developer.chrome.com/docs/webstore/images

## Decisions for you

- **Name (decided: `MyLeet`, renamed 2026-12-01 from `Thomson's LeetCode Tutor`).** The impersonation policy forbids representing that the product is "authorized by, endorsed by, or produced by" another company, and forbids trademark infringement; it gives no rule on wording.
  `MyLeet` does not contain "LeetCode" and does not say "official": "Leet" is an ordinary word (leetspeak) and "My" marks it as the user's own tool.
  It still echoes LeetCode's name, so the listing must keep saying what it is and what it is not.
  "LeetCode" keeps its official capitalization and is used only to say what the extension works with.
  The description states in its first lines that the project is independent and not affiliated with or endorsed by LeetCode, and the privacy policy says the same.
  If a reviewer objects, the fallback is a descriptive title such as `MyLeet: Tutor for LeetCode`.
  Earlier names: `LeetCode Capture` (started with the trademark), then `Thomson's LeetCode Tutor` (led with the developer's name).
  Only the store-facing name changes: the repository, the npm package `leetcode-capture-helper`, the native messaging host `dev.thomsonklee.leetcode_capture`, the Firefox add-on id, storage keys and file names keep `leetcode-capture`.
  The e2e harness (`cdp.mjs`) finds the extension by the name in the loaded `manifest.json`, so a rename needs no harness change.
  The icon is a loose graph (a hub with uneven spokes, one lit) in orange on charcoal; the orange (`#ffa116`) is LeetCode's brand orange, which is the part most likely to draw a comment.
- **Company logos.** The Companies tab shows each company's logo on its tile, all bundled as files so nothing loads from the internet (`extension/company-icons/`).
  Each logo is its owner's trademark, used only to name that company's problem list, and the listing already says the project is not affiliated with LeetCode or any company.
  Several brands' own guidelines say logos may not be used without a license (Microsoft, Oracle and Adobe state this), and recoloured ones may break "do not alter" rules.
  That is a policy and store-review risk, not a certainty of a problem.
  If a reviewer objects, delete `extension/company-icons/` and set the maps in `shared/company-*-icons.js` and `shared/company-icon-map.js` to empty, and the tiles fall back to letters.
- **Web history.** Left unchecked: the extension stores problem slugs with the time they were solved, not pages visited.
  Check it too if you prefer to disclose more than strictly needed.
- **Plain HTTP to a local server.** The secure-transmission rule exempts user-specified servers and native programs on the same computer, which covers the local model server and the helper's relay.

## After approval

1. Copy the store extension id from the dashboard into `helper/config.js` (`CHROME_EXTENSION_IDS`), so `npx leetcode-capture-helper install` works without `--chrome-id`, and publish a new helper version.
2. Point the README's Chrome install steps at the store listing.
3. Bump `version` before the next upload.

Expect a few days for review, longer for a first submission or for the broad optional host pattern.
If a reviewer asks about it, the justification above is the answer: nothing is granted at install, and the user approves one origin at a time.
