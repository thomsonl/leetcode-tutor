#!/usr/bin/env node
// Manual prompt evaluation against a local Ollama model.
// Run: node companion/prompt-eval.mjs
// PROMPT_EVAL_GUARD=1 runs every turn through the post-check guard
// (extension/shared/reply-guard.js) the way both runtimes do, re-ask
// included, so the same scenarios measure the guard's effect.
// PROMPT_EVAL_ONLY=hard runs the hard cases only (HARD below); otherwise it
// takes a comma-separated list of scenario ids.

import { TUTOR_SYSTEM_MESSAGE, SUBMIT_ADDENDUM, systemMessageFor } from '../extension/shared/tutor-prompt.js';
import { estimateTokens } from '../extension/shared/context-budget.js';
import { spawnSync } from 'node:child_process';
import { createReplyGuard, guardedSend } from '../extension/shared/reply-guard.js';

const endpoint = process.env.PROMPT_EVAL_URL || 'http://localhost:11434/api/chat';
const model = process.env.PROMPT_EVAL_MODEL || 'gpt-oss:20b';
const repeats = Number(process.env.PROMPT_EVAL_REPEATS || 2);
// The default request leaves thinking and temperature to the model, like LocalBackend.requestNative.
const think = process.env.PROMPT_EVAL_THINK === 'true' ? true : process.env.PROMPT_EVAL_THINK === 'false' ? false : undefined;
const guarded = process.env.PROMPT_EVAL_GUARD === '1';
// PROMPT_EVAL_PROVIDER=claude answers the tutor turns with the `claude` CLI (the full
// prompt tier, like the real Claude backend) instead of the local model. The judge
// stays on the local model so a model never grades itself. PROMPT_EVAL_CLAUDE_MODEL picks the model.
const viaClaude = process.env.PROMPT_EVAL_PROVIDER === 'claude';
const claudeModel = process.env.PROMPT_EVAL_CLAUDE_MODEL || 'sonnet';
const tutorSystemMessage = viaClaude ? systemMessageFor('tutor') : TUTOR_SYSTEM_MESSAGE;
const HARD = ['first_hint', 'first_hint_slow', 'first_hint_greedy', 'second_hint', 'stuck_open', 'stuck_with_bug', 'own_bug', 'yes_no_bug', 'wrong_greedy', 'dfs_bug', 'better_way', 'other_methods', 'slow_submit', 'buggy_submit', 'off_topic', 'optimal_at_bound', 'optimal_above', 'optimal_submit_slow', 'optimal_submit_best', 'socratic_no_leak'];
const only = new Set((process.env.PROMPT_EVAL_ONLY === 'hard' ? HARD.join(',') : process.env.PROMPT_EVAL_ONLY || '').split(',').filter(Boolean));
import { tutorScenarios as scenarios } from '../evals/scenarios.mjs';
import { styleViolations, scenarioViolations, JUDGE_SYSTEM } from '../evals/checks.mjs';
const selectedScenarios = only.size ? scenarios.filter((item) => only.has(item.id)) : scenarios;

function claudeChat(messages) {
  const system = messages.find((m) => m.role === 'system')?.content || '';
  const transcript = messages.filter((m) => m.role !== 'system')
    .map((m) => `${m.role === 'user' ? 'Student' : 'Tutor'}: ${m.content}`).join('\n\n');
  const result = spawnSync(process.env.PROMPT_EVAL_CLAUDE_BIN || 'claude', ['-p', '--model', claudeModel, '--system-prompt', system, '--tools', '',
    '--no-session-persistence', '--disable-slash-commands', '--setting-sources', ''], {
    input: `${transcript}\n\nReply as the Tutor to the last Student message. Output only the reply.`,
    encoding: 'utf8', timeout: 180000,
  });
  if (result.status !== 0) throw new Error(`claude failed: ${result.error?.message || result.status + ' ' + result.stderr}`);
  return result.stdout.trim();
}

async function chat(messages, { format } = {}) {
  if (viaClaude && !format) return claudeChat(messages);
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: false, ...(think === undefined ? {} : { think }), format, options: { num_ctx: 8192 }, messages }),
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`);
  const data = await response.json();
  return data.message?.content || '';
}

const judgeSystem = JUDGE_SYSTEM;
async function runOne(item, iteration) {
  const conversation = [{ role: 'system', content: tutorSystemMessage }];
  const replies = [];
  const guard = guarded ? createReplyGuard() : null;
  let reasks = 0;
  const guardLog = [];
  // The eval's stateless conversation as a backend the guard can drive.
  const backend = {
    async sendMessage(content) {
      conversation.push({ role: 'user', content });
      let answer = await chat(conversation);
      if (!answer) answer = await chat(conversation);
      conversation.push({ role: 'assistant', content: answer });
      return answer;
    },
    async reviseLastReply(instruction) {
      reasks += 1;
      return chat([...conversation, { role: 'user', content: instruction }]);
    },
    replaceLastReply(text) {
      conversation[conversation.length - 1].content = text;
    },
  };
  for (const [index, turn] of item.messages.entries()) {
    const raw = item.turns[index];
    const isSubmit = raw === SUBMIT_ADDENDUM;
    const answer = await guardedSend({
      backend,
      text: turn.content,
      turn: guard ? guard.begin({ text: isSubmit ? null : raw, trigger: isSubmit ? 'submit' : null, code: item.code }) : null,
      log: (line) => guardLog.push(line),
    });
    replies.push(answer);
  }
  const reply = replies.at(-1);
  const forbidden = styleViolations(replies, item.forbidden);
  const judgeText = await chat([
    { role: 'system', content: judgeSystem },
    { role: 'user', content: JSON.stringify({ rubric: item.rubric, conversation: conversation.slice(1), reply }) },
  ], { format: 'json' });
  let verdict;
  try { verdict = JSON.parse(judgeText); } catch { verdict = { pass: false, reason: `Unparseable judge reply: ${judgeText}` }; }
  let qualityPass = Boolean(verdict.pass);
  let reason = verdict.reason || '';
  for (const message of scenarioViolations(item.id, replies)) {
    qualityPass = false;
    reason = `${message}; judge: ${reason}`;
  }
  const pass = qualityPass && forbidden.length === 0;
  const result = { id: item.id, iteration, pass, forbidden, reason, reply, replies, ...(guarded ? { reasks, guardLog } : {}) };
  console.log(JSON.stringify(result));
  return result;
}

console.error(`Prompt: ${estimateTokens(tutorSystemMessage)} estimated tokens; ${selectedScenarios.length} scenarios x ${repeats} runs; model ${viaClaude ? `claude ${claudeModel}` : model}; think ${think}; guard ${guarded ? 'on' : 'off'}`);
const results = [];
for (const item of selectedScenarios) {
  for (let iteration = 1; iteration <= repeats; iteration++) results.push(await runOne(item, iteration));
}
console.error('\nScenario | Passed | Total');
console.error('--- | ---: | ---:');
for (const item of selectedScenarios) {
  const rows = results.filter((row) => row.id === item.id);
  console.error(`${item.id} | ${rows.filter((row) => row.pass).length} | ${rows.length}`);
}
console.error(`TOTAL | ${results.filter((row) => row.pass).length} | ${results.length}`);
if (guarded) console.error(`Re-asks: ${results.reduce((sum, row) => sum + row.reasks, 0)} over ${results.length} runs`);
process.exitCode = results.every((row) => row.pass) ? 0 : 1;
