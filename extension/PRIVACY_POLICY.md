# Privacy Policy for MyLeet

Last updated: 2026-12-11

## What this extension does

MyLeet helps you practice LeetCode problems: a tutor, a mock interviewer and a progress tracker.
It is an independent project and is not affiliated with or endorsed by LeetCode.
It adds a Tutor tab to `leetcode.com/problems/*` pages, sees your Run and Submit attempts, and lets you message an AI tutor about the problem you are solving.
It also keeps track of the problems you solved, shows your progress through well-known problem lists, and suggests problems to practice a skill.
You choose which AI model provider the tutor uses on the extension's Settings page.
If you connect a GitHub account in Settings, it also saves your LeetCode submissions to a GitHub repository you own.
This is off until you connect.

## What data is read

The extension reads data only on `leetcode.com/problems/*` pages, and only when you click Run or Submit (or use their keyboard shortcuts) or send a message in the Tutor tab:

- The problem's slug, title, description and topic tags, from the page you are viewing.
- The language selected in the editor, and the code currently in the editor.
- The message you type to the tutor.
- The page URL and a timestamp.

When you submit, it also reads LeetCode's verdict for that submission (whether it was accepted) from the page's own result request, to keep track of the problems you solved.
When a LeetCode problem page is open, or when you press "Sync from LeetCode" on the Progress page, it also asks LeetCode, from that page and with your own signed-in session, which problems your account has accepted, and adds them to the solved problems kept in the browser.
That list goes nowhere else.
It reads nothing else from that request, and the verdict is never sent anywhere.

If you connected GitHub, the extension also reads, with your own signed-in LeetCode session, the details of each submission it saves (the code, language, verdict, runtime, memory and date, and the problem's number, title, difficulty and topic tags).
By default that is your accepted submissions only; you can choose all submissions in Settings.
When you press "Sync all now" in Settings, an open LeetCode problem page reads your past submissions for each problem you solved, about one request a second, so they can be saved too.
Nothing is read for GitHub until you connect it.

The Tutor tab also reads the problem's slug from the page address, to show that problem's conversation and suggestions.

It does not read your LeetCode account details, cookies, passwords or any other page.
It does not read your browsing history.

The extension also ships, inside its package, a fixed copy of LeetCode's public problem metadata (each problem's title, difficulty, topic tags and public like and submission counts, taken from LeetCode's public problem data) and the problem lists the Progress tab shows (such as NeetCode 150 and Blind 75).
The Tutor tab's "Practice a skill" suggestions and the Progress tab are computed from that copy inside your browser.
It holds nothing about you and is never fetched or updated over the network.
Suggestions leave out the problems you solved by looking at the solved problems kept in the browser (below); neither the suggestions nor your progress are ever sent anywhere, including to the tutor.

## Where that data goes

What you send the tutor goes to exactly one place: the provider you chose in Settings.

- **A local model** (Ollama, LM Studio, llama.cpp or another OpenAI-compatible server): the extension sends it to the server address you entered, usually on your own computer.
- **The OpenAI, Claude, Gemini or Grok API with your own API key**: the extension sends it directly from your browser to `api.openai.com` (or the OpenAI-compatible address you entered), `api.anthropic.com`, `generativelanguage.googleapis.com` (Gemini) or `api.x.ai` (Grok).
  That provider's own privacy policy and terms then apply to it.
- **Your Claude or ChatGPT subscription**: the extension sends it to the optional helper you installed on your computer, through a relay server at `http://localhost:8135` on that same computer.
  The helper runs the tutor, which uses your existing Claude or ChatGPT sign-in on that computer to reach Anthropic or OpenAI.
  That provider's own privacy policy and terms then apply to it.

Requests to the OpenAI, Claude, Gemini and Grok APIs use HTTPS.
A local model server is reached at the address you entered, which is usually plain HTTP on your own computer or network.

The browser asks your permission before the extension may reach your model server or a provider's API, one address at a time, and before it may start the helper.
While no provider is chosen yet, the Tutor tab checks whether a tutor you started yourself from a terminal answers at `http://localhost:8135` on your computer; that check sends none of your code or messages.
The extension sends nothing to the developer.
There are no analytics, no telemetry, no tracking and no ads, and no third-party service is used beyond the provider you chose, GitHub if you connect it, and the public company-list address described below.
All of the extension's code ships in the package; it loads and runs no remote code.

### GitHub sync (optional)

If you connect GitHub in Settings, the extension saves your submissions to one repository on your own GitHub account, which you pick or create in Settings (new ones are private).
For each problem it commits a folder with your code, a short README (the problem's number, title, difficulty, topic tags and a link to it on LeetCode, and each saved submission's language, verdict, runtime, memory and date), and it keeps an index README at the top of the repository.
Those files go from your browser to GitHub's API (`api.github.com`) over HTTPS; nothing goes through the developer.
Your tutor conversations, prompts, API keys and settings are never sent to GitHub.
Whoever can see the repository can see what is in it: if you make it public, so is your code.

Signing in uses GitHub's device flow for the "MyLeet for LeetCode" GitHub App: you enter a short code on github.com, and GitHub gives the extension a token that lets it reach only the repositories you allowed the app to reach.
The extension asks GitHub for your account name and picture (to show them in Settings), the list of your repositories (to offer them in Settings), and that repository's files (to know which problems it already holds).
The browser asks your permission before the extension may reach `github.com` and `api.github.com`.
GitHub's own privacy policy and terms apply to what you store there.

The optional helper is a separate npm package, not part of the extension.
The first time it runs in each browser session, and otherwise at most once a day while it runs, it asks the public npm registry (`registry.npmjs.org`) for the newest version of that package; the request carries no data of yours.
Unless you turn it off in Settings, it installs a newer version of the helper from npm at a moment nothing is using it, as the command `npx leetcode-capture-helper@latest update` would.
Your saved helper settings are kept.

Company problem lists are the one thing the extension downloads other than your model's reply.
The extension ships with a copy of every company list.
Each time you open the Companies tab, it fetches one small public file, `version.json`, from `raw.githubusercontent.com/thomsonl/leetcode-tutor/company-data/`, a branch of the project's public GitHub repository that is rebuilt once a day; that file holds only the date of the newest lists.
Only when that date is newer than the copy the extension already has does it download the newest lists, as one public file (`companies.json`).
These requests are the same for every user and carry none of your code, messages, solved problems or which company you look at; GitHub sees your IP address and the file name, as it would for any public web page.
The data is only read as a list of problems and is never run as code.

## API keys

If you enter an OpenAI, Claude, Gemini or Grok API key, it is stored only in your browser's local extension storage, on your computer.
If you save a key through the helper instead, it is stored only in `~/.config/leetcode-capture/settings.json` on your computer.
A key is never sent anywhere except to its own provider, as the credential for your requests.
The extension never shows a saved key back on the Settings page or the Tutor tab.

If you connect GitHub, its sign-in token (and the token GitHub gives to renew it) is stored only in your browser's local extension storage, is sent only to GitHub, and is never shown on any page.

## What is kept, and for how long

- **Settings and keys**: kept in the browser's local extension storage (and, for the helper, in `~/.config/leetcode-capture/settings.json`) until you remove them.
- **Solved problems and progress**: which problems you solved (the problem's slug, when, how many accepted submissions, and whether you marked it by hand or it came from LeetCode), the problems you starred and which problem list you chose to work on, kept in the browser's local extension storage until you unmark them or uninstall the extension.
  They are never sent anywhere, including to the tutor; if you connected GitHub, the problems you saved there are of course visible in your repository.
- **GitHub sync**: if you connected GitHub, the sign-in token, your account name and picture address, the repository you chose and its visibility, whether you save accepted or all submissions, the last commit, which problems are already in the repository, submissions waiting to be saved again after a failed attempt, and the progress of a "Sync all now" run, kept in the browser's local extension storage.
  Disconnect removes the token, the waiting submissions and the run; uninstalling removes all of it.
- **Company lists**: the newest company lists downloaded (all companies, with their date), kept in the browser's local extension storage and replaced only when newer lists exist, and which company you opened last.
- **Layout preferences**: where you moved the Tutor tab in LeetCode's layout (kept in the browser's local extension storage) and how the Progress tab groups a list (kept in the Settings page's local storage).
- **Tutor conversations**: kept in memory only, per problem, and forgotten when the tutor stops, the browser ends the extension's background worker, or the conversation is reset on a problem switch.
  In the helper runtime, the local relay keeps a short queue of your Run and Submit attempts in `relay-server/data/captures.jsonl`, cleared as the tutor reads it, and the helper writes a log (`helper.log`) in its data folder.
- **Optional notes**: if you turn on the separate vault feature, the tutor writes notes into the Obsidian vault folder you configured.
  This is off by default.

The developer stores nothing, because nothing reaches the developer.

## Data sale and use

The developer does not collect, sell or transfer your data to anyone.
Your data is not used for advertising, for creditworthiness or lending, or for any purpose other than tutoring you on the problem you are solving and, if you connect GitHub, saving your submissions to your own repository.

## Deleting your data

- To remove a saved API key, use the key's Remove button on the Settings page (settings save as you change them).
- To stop GitHub sync and remove its token, press Disconnect in Settings.
  To revoke the app's access on GitHub as well, open GitHub's Settings, then Applications, and remove "MyLeet for LeetCode" from both Installed GitHub Apps and Authorized GitHub Apps.
  What was already committed stays in your repository until you delete it on GitHub.
- To remove all settings, keys, solved problems and preferences the extension stored, uninstall the extension; the browser deletes its extension storage.
- When you remove the extension, the browser opens the project's Uninstall page on GitHub (https://github.com/thomsonl/leetcode-tutor#uninstall) in a new tab.
  The extension sends nothing with that visit; the address has no identifier or version in it.
- To remove the helper and what it wrote, run `npx leetcode-capture-helper uninstall`.
  It removes the helper's files, its browser registration and its saved settings, including `~/.config/leetcode-capture/settings.json`.
  Delete `relay-server/data/captures.jsonl` too if it exists.
- Any notes the optional vault feature wrote are ordinary files in your vault; delete them like any other file.
- Data already sent to a provider you chose is held under that provider's own retention policy; see your account settings with that provider.

## Changes

Source code is available at https://github.com/thomsonl/leetcode-capture, so any change to what is read or where it is sent is visible in its history.
This page is updated with each such change.

## Contact

Questions about this policy can be raised as an issue at https://github.com/thomsonl/leetcode-capture/issues.
