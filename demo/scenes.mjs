// demo/scenes.mjs - what is said in each scene, and the code that is typed.
// Narration is for a roughly two minute screen recording: short lines, one
// idea each. preview.mjs prints a scene's lines before it plays, so you can
// read them aloud over the recording.

// A brute force that is wrong in a realistic way: j starts at i, so one
// element can be used twice. [3, 2, 4] with target 6 returns [0, 0].
export const BRUTE_FORCE = `class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        for i in range(len(nums)):
            for j in range(i, len(nums)):
                if nums[i] + nums[j] == target:
                    return [i, j]
        return []
`;

export const OPTIMAL = `class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        seen = {}
        for i, n in enumerate(nums):
            if target - n in seen:
                return [seen[target - n], i]
            seen[n] = i
        return []
`;

// Plain questions on purpose: the Tutor already knows not to give the answer.
export const QUESTIONS = ['What did I do wrong?', 'Give me a hint'];

export const SCENES = [
  {
    id: 'brute-force',
    title: 'Scene 1: a brute force solution',
    say: [
      'This is Two Sum on LeetCode.',
      'I wrote the brute force, two loops, and I am going to submit it.',
    ],
  },
  {
    id: 'wrong-answer',
    title: 'Scene 2: it fails, the Tutor explains',
    say: [
      'Wrong answer.',
      'Normally I would stare at this for a while.',
      'Instead I open the Tutor tab, which already looked at my submission.',
      'It shows me an input that breaks my code, and it does not give the fix away.',
    ],
  },
  {
    id: 'ask',
    title: 'Scene 3: ask a question',
    say: [
      'I can ask it anything about my code.',
      'I ask what I did wrong, and it points at the failing input.',
      'Then I ask for a hint, and it gives me a nudge, not the answer.',
    ],
  },
  {
    id: 'optimal',
    title: 'Scene 4: the optimal solution, the report',
    say: [
      'Now the one-pass version, with a hash map.',
      'Accepted.',
      'The Tutor reports my time and space, and tells me this is the most optimal complexity.',
      'Then it suggests the next problem to practice.',
    ],
  },
  {
    id: 'progress',
    title: 'Scene 5: progress',
    say: [
      'Every accepted problem is tracked here, against the lists people really study, like NeetCode 150.',
      'Bars fill in green, orange and red by difficulty.',
    ],
  },
  {
    id: 'settings',
    title: 'Scene 6: settings',
    say: [
      'Settings are short and save by themselves.',
      'Use Claude, ChatGPT, an API key, or a model on your own machine.',
      'Switch between Tutor and Interviewer, and edit the prompts.',
      'Nothing leaves your computer except the call to the model you chose.',
    ],
  },
];

// The installation preview, a separate recording from the product preview.
// It installs the way a user does, from the Chrome Web Store, not from the
// repo: find the listing, Add to Chrome, choose a model in Settings, run the
// helper command Settings shows (only for a Claude or ChatGPT subscription, in
// a terminal on Linux and Mac, in PowerShell on Windows),
// open a problem. `command` is what install-preview.mjs shows to type.
export const STORE_URL = 'https://chromewebstore.google.com/detail/klolbndoiokcflamiielknjgoojjkbdc';

const HELPER_COMMAND = 'npx leetcode-capture-helper install --chrome-id klolbndoiokcflamiielknjgoojjkbdc';

// A scene with a `platform` is recorded only on that platform; the rest are
// the same everywhere (Chrome looks alike on Linux, Mac and Windows).
export const INSTALL_SCENES = [
  {
    id: 'store',
    title: 'Install 1: the Chrome Web Store',
    say: [
      'Installing is the same as any Chrome extension.',
      'Find it in the Chrome Web Store.',
    ],
    onScreen: `The Web Store listing (${STORE_URL}): name, screenshots, the Add to Chrome button.`,
  },
  {
    id: 'add',
    title: 'Install 2: add it',
    say: [
      'I click Add to Chrome, and then Add extension.',
      'It is installed.',
    ],
    onScreen: 'Add to Chrome, the confirmation dialog, then the toolbar icon (pin it from the puzzle menu).',
  },
  {
    id: 'model',
    title: 'Install 3: pick a model',
    say: [
      'The first thing to do is choose a model in Settings.',
      'A local model or an API key works right away.',
      'For my Claude subscription, it needs a small helper, and Settings shows me the one command to run.',
    ],
    onScreen: 'The Settings tab, Claude subscription chosen, the Helper card showing the install command with the extension id filled in.',
  },
  {
    id: 'helper-linux',
    platform: 'linux',
    title: 'Install 4 (Linux and Mac): the helper, subscriptions only',
    say: [
      'On Linux or Mac, I paste the command into a terminal.',
      'Back in Settings, the Helper light turns green, and my choice saves by itself.',
    ],
    onScreen: 'A terminal (bash, zsh or fish) running the command below, then the Helper card going from yellow to green with "Running".',
    command: HELPER_COMMAND,
  },
  {
    id: 'helper-windows',
    platform: 'windows',
    title: 'Install 4 (Windows): the helper, subscriptions only',
    say: [
      'On Windows, I paste the same command into PowerShell.',
      'PowerShell prints some progress in red, which is normal, not an error.',
      'Back in Settings, the Helper light turns green.',
    ],
    onScreen: 'PowerShell running the command below (red progress text is expected), then the Helper card going from yellow to green with "Running".',
    command: HELPER_COMMAND,
  },
  {
    id: 'first-problem',
    title: 'Install 5: open a problem',
    say: [
      'Open any LeetCode problem.',
      'If Chrome asks about local network access, choose Allow. The tutor only runs on your own computer.',
      'The Tutor tab sits next to Description.',
      'That is the whole setup.',
    ],
    onScreen: 'leetcode.com/problems/two-sum, the Chrome Allow prompt, the Tutor tab selected.',
  },
];
