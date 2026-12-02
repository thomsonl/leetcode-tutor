// extension/shared/profiles.js - saved model profiles, the entries of the
// Tutor panel's model switcher. Shared by the extension's settings
// (extension-settings.js) and the companion's (companion/settings.js), so both
// stores keep them the same way.
//
// A profile is { id, provider, model, label }: which provider, which model of
// it (null means the provider's own default) and an optional name. Everything
// else a provider needs (its server URL, its API key, where it runs) stays in
// that provider's saved fields, shared by all of its profiles. A profile never
// carries a secret, so the whole list may be shown to the panel.
//
// Settings that predate profiles hold one provider and its model; they become
// one profile with the id DEFAULT_PROFILE_ID (see migrateProfiles).
//
// Pure JavaScript with no Node API (extension/shared.test.js checks that).

import { canonicalModel, openaiModelName, tierLabel, tierOf } from './model-aliases.js';

export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_PROFILES = 30;
export const MAX_PROFILE_LABEL = 60;
export const DEFAULT_PROFILE_ID = 'default';

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

function cleanText(value, max) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max || CONTROL_RE.test(trimmed)) return undefined;
  return trimmed;
}

// One profile made safe, or null when it cannot be kept. `providers` is the
// catalog (providers.js's PROVIDERS).
export function cleanProfile(raw, providers) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || !PROFILE_ID_RE.test(raw.id)) return null;
  if (typeof raw.provider !== 'string' || !Object.prototype.hasOwnProperty.call(providers, raw.provider)) return null;
  const typed = cleanText(raw.model, 200);
  const model = typed ? canonicalModel(raw.provider, typed) : typed;
  const label = cleanText(raw.label, MAX_PROFILE_LABEL);
  if (model === undefined || label === undefined) return null;
  return { id: raw.id, provider: raw.provider, model, label };
}

// A list of profiles made safe: malformed entries, repeated ids and anything
// past MAX_PROFILES are left out. With `strict`, a bad entry throws a
// ProfileError instead (an options-page save is refused rather than quietly
// changed).
export class ProfileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProfileError';
  }
}

export function cleanProfiles(raw, providers, { strict = false } = {}) {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    if (strict) throw new ProfileError('profiles must be a list');
    return [];
  }
  if (strict && raw.length > MAX_PROFILES) throw new ProfileError(`at most ${MAX_PROFILES} models can be saved`);
  const out = [];
  const ids = new Set();
  for (const entry of raw) {
    const profile = cleanProfile(entry, providers);
    if (!profile || ids.has(profile.id)) {
      if (strict) throw new ProfileError(profile ? `two saved models share the id "${profile.id}"` : 'a saved model is not valid');
      continue;
    }
    ids.add(profile.id);
    out.push(profile);
    if (out.length >= MAX_PROFILES) break;
  }
  return out;
}

export function findProfile(profiles, id) {
  if (typeof id !== 'string' || !Array.isArray(profiles)) return null;
  return profiles.find((p) => p.id === id) || null;
}

// The id kept as active: `id` when it names a profile, else null.
export function cleanActiveProfile(profiles, id) {
  return findProfile(profiles, id) ? id : null;
}

// Settings from before profiles: one profile for the provider (and model)
// they chose, made the active one. `model` is that provider's saved model,
// or null. Returns { profiles, activeProfile }.
export function migrateProfiles({ profiles, activeProfile, provider, model }) {
  if (Array.isArray(profiles) && profiles.length) {
    return { profiles, activeProfile: cleanActiveProfile(profiles, activeProfile) };
  }
  if (!provider) return { profiles: [], activeProfile: null };
  const profile = { id: DEFAULT_PROFILE_ID, provider, model: model || null, label: null };
  return { profiles: [profile], activeProfile: profile.id };
}

// The Claude subscription's models are Claude Code aliases that always mean
// the newest of that kind; they are shown with the version that is newest in this release.
export const CLAUDE_LATEST = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };

// The name of a model as people read it: the friendly name of a Claude alias,
// the tier of an OpenAI model ("luna" -> "Luna", whatever tiers exist), else
// the model as saved.
// A Claude API model id as people read it, the way the other providers' models are named ("claude-opus-5-5" ->
// "Opus 5.5"). An id that does not look like that is left as it is.
// Gemini and Grok ids the same way: "gemini-3.8-flash" -> "Flash 3.8", "gemini-4-carbon" -> "Carbon 4",
// "gemini-3.1-pro-preview" -> "Pro 3.1 Preview", "grok-4.7" -> "Grok 4.7". Other ids stay as they are.
const titleWords = (text) => text.split('-').filter((w) => w && !/^\d{4}$/.test(w)).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('-');
export function geminiName(model) {
  const m = /^gemini-(\d+(?:\.\d+)*)-([a-z]+(?:-[a-z]+)*?)(-preview)?$/.exec(String(model));
  return m ? `${titleWords(m[2])} ${m[1]}${m[3] ? ' Preview' : ''}` : model;
}
export function grokName(model) {
  const m = /^grok-(\d+(?:\.\d+)*)((?:-[a-z0-9]+)*)$/.exec(String(model));
  if (!m) return model;
  const rest = m[2].split('-').filter((w) => w && !/^\d{4}$/.test(w)).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return `Grok ${m[1]}${rest ? ` ${rest}` : ''}`;
}

export function claudeApiName(model) {
  const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)$/.exec(String(model));
  return m ? `${m[1].charAt(0).toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : model;
}

export function modelName(provider, model) {
  // Every Claude model, on the subscription or the API, reads family and version ("Opus 5.5"); an alias is named by
  // the newest version it means in this release.
  if (provider === 'claude' && Object.prototype.hasOwnProperty.call(CLAUDE_LATEST, model)) return claudeApiName(CLAUDE_LATEST[model]);
  if (provider === 'claude') return claudeApiName(model);
  if (provider === 'openai' || provider === 'chatgpt') return openaiModelName(model);
  if (provider === 'gemini') return geminiName(model);
  if (provider === 'grok') return grokName(model);
  if (provider === 'anthropic') return claudeApiName(model);
  return model;
}

// What a profile is called in the switcher and the options page: its own
// label, else its model (a Claude alias by its friendly name), else its
// provider's label.
export function profileName(profile, providers) {
  if (!profile) return '';
  return profile.label || (profile.model && modelName(profile.provider, profile.model)) || (providers[profile.provider] && providers[profile.provider].label) || profile.provider;
}
