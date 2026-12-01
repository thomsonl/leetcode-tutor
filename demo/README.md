# Extension preview

Two separate scripts for screen recordings.
The words to say live in `scenes.mjs`, and each script prints a scene's lines before it plays.

## Product preview: `preview.mjs`

Opens a visible Chrome for Testing window with the unpacked extension, in its own profile (`demo/.profile`, gitignored), and plays six scenes on the real leetcode.com.

```sh
node demo/preview.mjs                       # Enter starts each scene
node demo/preview.mjs --auto                # each scene waits its speaking time
node demo/preview.mjs --scene=optimal,progress
```

One-time setup, in the window it opens:

1. Sign in to LeetCode as the test account (`thomson_test`).
   The script makes real submissions, so never use a real account.
2. Switch the editor to Python3.
3. Open Settings and choose the model the Tutor should use.
   All of this stays in the profile for the next run.

Before a take, clear the problem's old Tutor chat (switch to another problem and back) so the first reply is fresh.

| Scene | On screen | Say |
| --- | --- | --- |
| 1. Brute force | Two Sum, a brute force typed in, Submit | This is Two Sum on LeetCode. I wrote the brute force, two loops, and I am going to submit it. |
| 2. It fails | Wrong Answer, then the Tutor tab with its explanation | Wrong answer. Normally I would stare at this for a while. Instead I open the Tutor tab, which already looked at my submission. It shows me an input that breaks my code, and it does not give the fix away. |
| 3. Ask | "What did I do wrong?", its reply, then "Give me a hint", its reply | I can ask it anything about my code. I ask what I did wrong, and it points at the failing input. Then I ask for a hint, and it gives me a nudge, not the answer. |
| 4. Optimal | The hash map solution, Accepted, the report and the suggested next problem | Now the one-pass version, with a hash map. Accepted. The Tutor reports my time and space, and tells me this is the most optimal complexity. Then it suggests the next problem to practice. |
| 5. Progress | The progress popup, then the full Progress tab | Every accepted problem is tracked here, against the lists people really study, like NeetCode 150. Bars fill in green, orange and red by difficulty. |
| 6. Settings | The Settings tab, scrolled | Settings are short and save by themselves. Use Claude, ChatGPT, an API key, or a model on your own machine. Switch between Tutor and Interviewer, and edit the prompts. Nothing leaves your computer except the call to the model you chose. |

The brute force is wrong on purpose: its inner loop starts at `i`, so one number can be used twice, and `[3, 2, 4]` with target `6` fails.
That gives the Tutor a concrete failing input to point at, which a correct brute force would not (LeetCode accepts O(n^2) for Two Sum).

## Store screenshots from the same run

```sh
node demo/preview.mjs --shots=extension/store-assets/new
```

Saves 1280x800 PNGs (the store's size, scrollbars hidden) at the best moment of each scene: the Tutor's reply to the wrong answer, the hint, the accepted card with the suggested next problem, the progress popup, the Progress page and Settings.
Pick the four to upload and copy them over the old `shot-*.png`.
The Interviewer screenshot is not in the script: switch the Tutor tab to Interviewer by hand and capture it, or take it from the video.
Frames grabbed from a screen recording work too, but they come out at the window's size, not 1280x800.

## Installation preview: `install-preview.mjs`

A teleprompter for recording a fresh install the way a user does it, from the Chrome Web Store, in five scenes: the listing, Add to Chrome, pick a model, the helper command (subscriptions only, shown on both Linux and Windows), open a problem.
The full script is in `install-script.md`.

```sh
node demo/install-preview.mjs            # prints each scene, what to do on screen, and the command to type
node demo/install-preview.mjs --auto
node demo/install-preview.mjs --platform=windows   # or linux: only that platform's helper scene
node demo/install-preview.mjs --scene=store,add,model,first-problem   # without the helper scene
```

It does not drive the browser or install anything.
Store pages and the Add to Chrome dialog cannot be automated, so you do each step by hand on screen.

## Not verified yet

The scenes that touch leetcode.com (1 to 4, and the progress popup in 5) were written from the repo's own selectors and have not been run against the live site, which needs the sign-in above.
Scenes 5 and 6 were smoke tested headless: the extension loads, the options page opens on both tabs and scrolls.
Expect to adjust waits in `preview.mjs` after the first real run.
