// extension/shared/api-keys.js - which provider an API key belongs to, judged
// only from how the key begins, on this computer. The key is never sent
// anywhere to find out, and never tried against several providers: that would
// hand it to the wrong company.
//
// These prefixes are conventions, not guarantees. A key with no known prefix
// (or one that borrows another's, such as an OpenRouter key, which starts
// "sk-or-") is not guessed at: the options page then asks which provider it is.
//
// Pure JavaScript with no Node API (extension/shared.test.js checks that).

// The providers an API key can be for, in the order the options page lists them.
export const API_PROVIDERS = ['anthropic', 'openai', 'gemini', 'grok'];

// 'anthropic' | 'openai' | 'gemini' | 'grok', or null when the key is not recognised.
export function detectApiProvider(key) {
  const k = typeof key === 'string' ? key.trim() : '';
  if (!k) return null;
  if (/^sk-ant-/.test(k)) return 'anthropic';
  if (/^xai-/.test(k)) return 'grok';
  if (/^AIza[0-9A-Za-z_-]{20,}$/.test(k)) return 'gemini';
  // OpenAI's own forms: sk-..., sk-proj-..., sk-svcacct-.... Other services that
  // reuse "sk-" with their own second part are left unrecognised.
  if (/^sk-(?!or-|ant-|kimi-)[A-Za-z0-9_-]{16,}$/.test(k)) return 'openai';
  return null;
}
