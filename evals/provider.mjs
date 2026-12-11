// Promptfoo provider: runs one scenario (one or more student turns) through the
// real Tutor or Interviewer system message and, optionally, the real reply
// guard, the way the extension and the companion do.
//
// config: { backend: 'ollama' | 'claude' | 'codex', model, guard: true|false,
//           url (ollama), think, prompts: { tutor, interviewer } (prompt under test),
//           promptModule: path of another copy of tutor-prompt.js (a whole prompt version),
//           guardModule: path of another copy of reply-guard.js }
// vars:   { turns (JSON string array), forbidden (JSON string array), mode, context, code, id }

import { spawnSync } from 'node:child_process';
import { systemMessageFor, SUBMIT_ADDENDUM } from '../extension/shared/tutor-prompt.js';
import { createReplyGuard, guardedSend } from '../extension/shared/reply-guard.js';

function transcript(messages) {
  return messages.filter((m) => m.role !== 'system')
    .map((m) => `${m.role === 'user' ? 'Student' : 'Tutor'}: ${m.content}`).join('\n\n');
}

function viaCli(bin, args, input) {
  const result = spawnSync(bin, args, { input, encoding: 'utf8', timeout: 240000 });
  if (result.status !== 0) throw new Error(`${bin} failed: ${result.error?.message || `${result.status} ${result.stderr}`}`);
  return result.stdout.trim();
}

function makeChat(config) {
  const backend = config.backend || 'ollama';
  const model = config.model || 'gpt-oss:20b';
  return async function chat(messages) {
    const system = messages.find((m) => m.role === 'system')?.content || '';
    const prompt = `${transcript(messages)}\n\nReply as the interviewer or tutor to the last Student message. Output only the reply.`;
    if (backend === 'claude') {
      return viaCli(config.bin || 'claude', ['-p', '--model', model, '--system-prompt', system, '--tools', '',
        '--no-session-persistence', '--disable-slash-commands', '--setting-sources', ''], prompt);
    }
    if (backend === 'codex') {
      return viaCli(config.bin || 'codex', ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', ...(config.model ? ['--model', model] : [])], `${system}\n\n${prompt}`);
    }
    const response = await fetch(config.url || 'http://localhost:11434/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: false, ...(config.think === undefined ? {} : { think: config.think }), options: { num_ctx: 8192 }, messages }),
      signal: AbortSignal.timeout(config.timeoutMs || 180000),
    });
    if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`);
    return (await response.json()).message?.content || '';
  };
}

export default class TutorProvider {
  constructor(options = {}) {
    this.config = options.config || {};
    this.providerId = options.id || `tutor:${this.config.backend || 'ollama'}:${this.config.model || 'gpt-oss:20b'}${this.config.guard ? ':guard' : ''}`;
  }

  id() { return this.providerId; }

  async callApi(_prompt, context) {
    const { mode = 'tutor' } = context.vars;
    const code = context.vars.code || null;
    const turns = JSON.parse(context.vars.turns);
    const chat = makeChat(this.config);
    const messageFor = this.config.promptModule ? (await import(this.config.promptModule)).systemMessageFor : systemMessageFor;
    const conversation = [{ role: 'system', content: messageFor(mode, this.config.prompts || null) }];
    // guardModule: another copy of reply-guard.js, to compare a release's guard.
    const guardApi = this.config.guardModule ? await import(this.config.guardModule) : { createReplyGuard, guardedSend };
    const guard = this.config.guard ? guardApi.createReplyGuard() : null;
    const guardLog = [];
    let reasks = 0;
    const backend = {
      async sendMessage(content) {
        conversation.push({ role: 'user', content });
        let answer = await chat(conversation);
        if (!answer) answer = await chat(conversation);
        conversation.push({ role: 'assistant', content: answer });
        return answer;
      },
      async reviseLastReply(instruction) { reasks += 1; return chat([...conversation, { role: 'user', content: instruction }]); },
      replaceLastReply(text) { conversation[conversation.length - 1].content = text; },
    };
    try {
      const replies = [];
      for (const [index, raw] of turns.entries()) {
        const isSubmit = raw === SUBMIT_ADDENDUM;
        const text = index === 0 ? `${context.vars.context}\n\n${raw}` : raw;
        replies.push(await guardApi.guardedSend({
          backend, text,
          turn: guard ? guard.begin({ text: isSubmit ? null : raw, trigger: isSubmit ? 'submit' : null, code }) : null,
          log: (line) => guardLog.push(line),
        }));
      }
      // The judge sees every reply of a multi-turn scenario: a rubric about a
      // second hint cannot be graded from that hint alone.
      const output = replies.length > 1 ? replies.map((reply, index) => `Tutor reply ${index + 1}:\n${reply}`).join('\n\n') : replies[0];
      return { output, metadata: { replies, reasks, guardLog, conversation: conversation.slice(1) } };
    } catch (err) {
      return { error: err.message };
    }
  }
}
