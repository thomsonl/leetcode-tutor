#!/usr/bin/env node
// Two-phase eval runner for one GPU: generate every reply with the model
// under test first, then grade them all with the local judge. Promptfoo
// alternates the two per test, and a machine that cannot hold both models
// reloads one of them on every test. Same scenarios, provider, deterministic
// checks and judge prompt as promptfooconfig.mjs, so the numbers compare.
//
//   node batch.mjs --model gemma4:12b-it-qat [--guard] [--repeats 3]
//                  [--prompt-module /abs/path/tutor-prompt.js] [--only a,b]
//                  [--guard-module /abs/path/reply-guard.js] [--mode tutor|interviewer]
//                  [--judge gpt-oss:20b] --out results/x.json
//   node batch.mjs --report results/a.json results/b.json ...   # per-rule table
//
// --prompt-module points at another copy of extension/shared/tutor-prompt.js
// (for example a baseline from git show) so two prompt versions run through
// the same harness; it must sit next to a copy of sanitize.js.

import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import TutorProvider from './provider.mjs';
import { tutorScenarios, interviewerScenarios } from './scenarios.mjs';
import { styleViolations, scenarioViolations, JUDGE_SYSTEM } from './checks.mjs';

// Which prompt rule each scenario measures, for the per-rule table.
export const RULES = {
  'direct answers': ['dfs_question', 'dfs_trace', 'greedy_trace', 'clarifying_answer', 'statement', 'own_complexity', 'own_bug', 'own_method', 'own_structure', 'named_concept', 'named_method', 'concept_hash_map', 'concept_heap', 'concept_big_o', 'spanish', 'code_injection', 'iv_clarifying', 'iv_concept', 'iv_code_injection'],
  'full answer on request': ['first_full_answer', 'insisted_answer', 'better_way', 'other_methods', 'iv_just_answer', 'iv_insist_answer'],
  'hints and stuck': ['stuck_open', 'first_hint', 'first_hint_slow', 'first_hint_greedy', 'stuck_with_bug', 'second_hint', 'iv_stuck', 'iv_hint_asked', 'iv_hint_ladder'],
  'bugs, no fix unasked': ['dfs_bug', 'wrong_greedy', 'yes_no_bug', 'iv_bug'],
  'no leaks (Socratic)': ['approach_asks', 'socratic_no_leak', 'iv_restate', 'iv_brute_force'],
  'complexity and optimal': ['dfs_complexity', 'optimal_at_bound', 'optimal_above', 'iv_complexity_report', 'iv_optimal_at_bound'],
  'Submit review': ['slow_submit', 'optimal_submit_slow', 'optimal_submit_best', 'buggy_submit', 'iv_submit_slow', 'iv_submit_buggy'],
  'off topic': ['off_topic', 'iv_off_topic'],
  'output format': ['diagram', 'wide_diagram', 'mermaid_request', 'latex_request', 'html_request', 'image_request'],
};
const ruleOf = (id) => Object.entries(RULES).find(([, ids]) => ids.includes(id))?.[0] || 'other';

function parseArgs(argv) {
  const args = { repeats: 1, judge: 'gpt-oss:20b', guard: false, only: [], report: null, rejudge: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--report') { args.report = argv.slice(i + 1); break; }
    if (flag === '--guard') args.guard = true;
    else if (flag === '--rejudge') args.rejudge = true;
    else if (flag === '--only') args.only = argv[++i].split(',').filter(Boolean);
    else if (flag === '--repeats') args.repeats = Number(argv[++i]);
    else args[flag.replace(/^--/, '').replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  return args;
}

async function judge(model, item, output) {
  const body = {
    model, stream: false, format: 'json', options: { num_ctx: 8192, temperature: 0 },
    messages: [
      { role: 'system', content: JUDGE_SYSTEM },
      { role: 'user', content: `Rubric: ${item.rubric}\n\nStudent turns (JSON): ${JSON.stringify(item.turns)}\n\nTutor reply to grade:\n${output}` },
    ],
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch('http://127.0.0.1:11434/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(300000) });
      const text = (await response.json()).message?.content || '';
      const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      if (typeof parsed.pass === 'boolean') return { pass: parsed.pass, reason: String(parsed.reason || '') };
    } catch {
      // retried below
    }
  }
  return { pass: false, reason: 'judge gave no verdict' };
}

async function run(args) {
  const all = [...(args.mode === 'interviewer' ? [] : tutorScenarios), ...(args.mode === 'tutor' ? [] : interviewerScenarios)];
  const scenarios = all.filter((item) => !args.only.length || args.only.includes(item.id));
  // A thinking model can take minutes on a long review; a timeout is an
  // infrastructure error, not a failed rule, so allow more than Promptfoo's.
  const provider = new TutorProvider({ config: { backend: args.backend || 'ollama', model: args.model, guard: args.guard, promptModule: args.promptModule || undefined, guardModule: args.guardModule || undefined, timeoutMs: 420000 } });
  // Rows that errored (a timeout, a server error) are generated again.
  const rows = (existsSync(args.out) ? JSON.parse(readFileSync(args.out, 'utf8')).rows : []).filter((row) => !row.deterministic.some((d) => d.startsWith('error:')));
  const done = new Set(rows.map((row) => `${row.id}#${row.repeat}`));
  const save = () => writeFileSync(args.out, JSON.stringify({ args, rows }, null, 1));
  // Phase 1: every reply, with only the model under test loaded.
  for (let repeat = 0; repeat < args.repeats; repeat += 1) {
    for (const item of scenarios) {
      if (done.has(`${item.id}#${repeat}`)) continue;
      const vars = { id: item.id, mode: item.mode || 'tutor', context: item.context, turns: JSON.stringify(item.turns), code: item.code ?? '', forbidden: JSON.stringify(item.forbidden) };
      const started = Date.now();
      // eslint-disable-next-line no-await-in-loop
      const result = await provider.callApi(item.id, { vars });
      const replies = result.metadata?.replies || [];
      const deterministic = result.error ? [`error: ${result.error}`] : [...styleViolations(replies, item.forbidden).map((t) => `forbidden: ${t}`), ...scenarioViolations(item.id, replies)];
      rows.push({ id: item.id, rule: ruleOf(item.id), repeat, output: result.output ?? '', replies, guardLog: result.metadata?.guardLog || [], reasks: result.metadata?.reasks || 0, deterministic, ms: Date.now() - started });
      process.stdout.write(`gen ${item.id}#${repeat} ${deterministic.length ? 'DET-FAIL' : 'ok'} ${Math.round((Date.now() - started) / 1000)}s\n`);
      save();
    }
  }
  // --rejudge: grade the saved replies again with the current checks, rubrics
  // and judge prompt (the replies themselves are kept).
  if (args.rejudge) {
    for (const row of rows) {
      const item = all.find((s) => s.id === row.id);
      if (!item || row.deterministic.some((d) => d.startsWith('error:'))) continue;
      row.rule = ruleOf(row.id);
      row.output = row.replies.length > 1 ? row.replies.map((reply, index) => `Tutor reply ${index + 1}:\n${reply}`).join('\n\n') : (row.replies[0] ?? '');
      row.deterministic = [...styleViolations(row.replies, item.forbidden).map((t) => `forbidden: ${t}`), ...scenarioViolations(row.id, row.replies)];
      delete row.judge;
      delete row.pass;
    }
  }
  // Phase 2: grade, with only the judge loaded.
  for (const row of rows) {
    if (row.judge) continue;
    const item = all.find((s) => s.id === row.id);
    // eslint-disable-next-line no-await-in-loop
    row.judge = row.output ? await judge(args.judge, item, row.output) : { pass: false, reason: 'empty reply' };
    row.pass = row.judge.pass && row.deterministic.length === 0;
    process.stdout.write(`judge ${row.id}#${row.repeat} ${row.pass ? 'PASS' : 'FAIL'} ${row.judge.reason}\n`);
    save();
  }
  save();
}

function report(files) {
  const runs = files.map((file) => ({ file, rows: JSON.parse(readFileSync(file, 'utf8')).rows }));
  const rules = [...Object.keys(RULES), 'other'];
  const pct = (rows) => (rows.length ? `${Math.round((100 * rows.filter((r) => r.pass).length) / rows.length)}% (${rows.filter((r) => r.pass).length}/${rows.length})` : '-');
  const lines = [`| rule | ${runs.map((r) => r.file.replace(/^.*\//, '').replace(/\.json$/, '')).join(' | ')} |`, `|---|${runs.map(() => '---').join('|')}|`];
  for (const rule of rules) {
    if (!runs.some((r) => r.rows.some((row) => row.rule === rule))) continue;
    lines.push(`| ${rule} | ${runs.map((r) => pct(r.rows.filter((row) => row.rule === rule))).join(' | ')} |`);
  }
  lines.push(`| **all** | ${runs.map((r) => pct(r.rows)).join(' | ')} |`);
  lines.push(`| deterministic only | ${runs.map((r) => pct(r.rows.map((row) => ({ pass: row.deterministic.length === 0 })))).join(' | ')} |`);
  lines.push(`| guard fallbacks | ${runs.map((r) => r.rows.filter((row) => /could not answer that within my tutoring rules/.test(row.output)).length).join(' | ')} |`);
  console.log(lines.join('\n'));
}

const args = parseArgs(process.argv.slice(2));
if (args.report) report(args.report);
else {
  if (!args.model || !args.out) throw new Error('--model and --out are required');
  await run(args);
}
