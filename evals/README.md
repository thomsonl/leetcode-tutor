# Prompt evals

Evals for the Tutor and Interviewer prompts in `extension/shared/tutor-prompt.js`, run with [Promptfoo](https://www.promptfoo.dev).
Nothing here needs a paid API key.

## What is in here

- `scenarios.mjs` is the dataset: realistic student turns (correct code, buggy code, stuck, off topic, "just tell me the answer") for both modes, each with a rubric and a list of forbidden terms.
- `checks.mjs` holds the deterministic checks (style rules, forbidden terms, per-scenario regexes) and the judge instructions.
- `provider.mjs` runs a scenario through the real system message and, with `EVAL_GUARD=1`, the real reply guard.
- `asserts.mjs` turns the deterministic checks into a Promptfoo assertion.
- `promptfooconfig.mjs` wires it together.
  Each test has two assertions, the deterministic checks and an LLM rubric judged by a local Ollama model.
- `../companion/prompt-eval.mjs` is the older single-file runner.
  It shares `scenarios.mjs`, `checks.mjs` and the judge prompt, so both runners score the same way.

## Running

```sh
cd evals
npm install
npm run eval                              # every scenario, local model, no guard
EVAL_MODE=interviewer npm run eval        # one mode only (tutor or interviewer)
EVAL_GUARD=1 npm run eval                 # run turns through the reply guard
EVAL_ONLY=first_hint,iv_stuck npm run eval
EVAL_REPEATS=3 npm run eval               # repeat each scenario to see flakiness
npm run view                              # compare runs in the browser
```

Environment variables:

- `EVAL_BACKEND`: `ollama` (default), `claude` or `codex`.
  `claude` and `codex` use the logged-in CLIs, so they spend the Claude or ChatGPT subscription.
- `EVAL_MODEL`: the model for the backend (default `gpt-oss:20b`, or `sonnet` for Claude).
- `EVAL_JUDGE`: the Ollama model that grades the rubric (default `gpt-oss:20b`).
  The judge stays local so a model never grades itself.

## One GPU: the two-phase runner

Promptfoo grades each test right after generating it, so on a GPU that cannot hold the model under test and the judge at once, Ollama reloads a model on every test.
`batch.mjs` generates every reply first and grades them all afterwards, with the same scenarios, provider, checks and judge prompt.
It saves after every step, so a stopped run resumes where it left off.

```sh
node batch.mjs --model gemma4:12b-it-qat --repeats 2 --out results/gemma12.json
node batch.mjs --model qwen3.5:9b --guard --out results/qwen-guard.json
git show v1.5.0:extension/shared/tutor-prompt.js > /tmp/base/tutor-prompt.js   # needs sanitize.js beside it
node batch.mjs --model gpt-oss:20b --prompt-module /tmp/base/tutor-prompt.js --out results/base.json
node batch.mjs --report results/base.json results/gemma12.json   # pass rate per prompt rule
```

A row passes when the deterministic checks and the judge both pass.
The report groups scenarios by the prompt rule they measure (`RULES` in `batch.mjs`) and counts guard fallbacks.

## Adding a scenario

Add a `scenario(...)` or `interviewer(...)` entry to `scenarios.mjs` with a rubric that says what a pass and a fail look like, and any forbidden terms.
If a live failure can be caught by a regex, add it to `scenarioViolations` in `checks.mjs` so it cannot come back.
