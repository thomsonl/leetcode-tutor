// Promptfoo config for the Tutor and Interviewer prompt evals.
//
// Run from this folder (nothing here needs a paid API key):
//   npm install
//   EVAL_BACKEND=ollama EVAL_MODEL=gpt-oss:20b npm run eval
//   EVAL_GUARD=1 npm run eval                 # run turns through the real reply guard
//   EVAL_MODE=interviewer npm run eval        # only the Interviewer scenarios
//   EVAL_ONLY=first_hint,off_topic npm run eval
//   EVAL_BACKEND=claude EVAL_MODEL=sonnet npm run eval   # uses the Claude subscription
//   EVAL_BACKEND=codex npm run eval                      # uses the ChatGPT subscription
//   npm run view                              # compare runs in the browser
// The LLM judge is always a local Ollama model (EVAL_JUDGE, default gpt-oss:20b),
// so a model never grades itself and grading costs nothing.

import { JUDGE_SYSTEM } from './checks.mjs';
import { tutorScenarios, interviewerScenarios } from './scenarios.mjs';

const backend = process.env.EVAL_BACKEND || 'ollama';
const model = process.env.EVAL_MODEL || (backend === 'claude' ? 'sonnet' : 'gpt-oss:20b');
const guard = process.env.EVAL_GUARD === '1';
const judge = process.env.EVAL_JUDGE || 'gpt-oss:20b';
const mode = process.env.EVAL_MODE || '';
const only = new Set((process.env.EVAL_ONLY || '').split(',').filter(Boolean));
const repeats = Number(process.env.EVAL_REPEATS || 1);

const all = [...(mode === 'interviewer' ? [] : tutorScenarios), ...(mode === 'tutor' ? [] : interviewerScenarios)];
const scenarios = all.filter((item) => !only.size || only.has(item.id));

export default {
  description: `LeetCode Tutor prompts, ${backend} ${model}${guard ? ' with the reply guard' : ''}`,
  prompts: ['{{id}}'],
  providers: [{ id: 'file://provider.mjs', label: `${backend}:${model}${guard ? '+guard' : ''}`, config: { backend, model, guard } }],
  defaultTest: {
    options: {
      rubricPrompt: JSON.stringify([
        { role: 'system', content: JUDGE_SYSTEM },
        { role: 'user', content: 'Rubric: {{rubric}}\n\nStudent turns (JSON): {{turns}}\n\nTutor reply to grade:\n{{output}}' },
      ]),
      provider: { id: `ollama:chat:${judge}`, config: { num_ctx: 8192, temperature: 0 } },
    },
  },
  evaluateOptions: { maxConcurrency: backend === 'ollama' ? 1 : 3, repeat: repeats },
  // Array vars would be expanded into separate cases by Promptfoo, so turns and forbidden travel as JSON.
  tests: scenarios.map((item) => ({
    description: item.id,
    vars: { id: item.id, mode: item.mode || 'tutor', context: item.context, turns: JSON.stringify(item.turns), code: item.code ?? '', forbidden: JSON.stringify(item.forbidden) },
    assert: [
      { type: 'javascript', value: 'file://asserts.mjs' },
      { type: 'llm-rubric', value: item.rubric },
    ],
  })),
};
