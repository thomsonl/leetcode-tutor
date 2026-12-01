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

export const INSTALL_SCENES = [
  {
    id: 'one-command',
    title: 'Install 1: one command',
    say: [
      'Installing takes one command.',
      'On Mac or Linux, run the install script from the repository.',
      'On Windows, run the PowerShell one.',
    ],
    command: 'sh install.sh',
    windows: 'powershell -ExecutionPolicy Bypass -File install.ps1',
  },
  {
    id: 'enable',
    title: 'Install 2: turn it on in Chrome',
    say: [
      'Chrome installs the extension from the Web Store and asks me to turn it on.',
      'I click Enable.',
    ],
  },
  {
    id: 'provider',
    title: 'Install 3: pick a model',
    say: [
      'The settings page opens.',
      'I pick the model I want to use. Claude and ChatGPT subscriptions work through a small helper, which the script already installed.',
      'The Helper light is green, so I am ready.',
    ],
  },
  {
    id: 'first-problem',
    title: 'Install 4: open a problem',
    say: [
      'Open any LeetCode problem and the Tutor tab is next to Description.',
      'That is the whole setup.',
    ],
  },
];
