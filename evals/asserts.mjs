// Promptfoo javascript assert: the deterministic checks from checks.mjs.
import { styleViolations, scenarioViolations } from './checks.mjs';

export default function deterministic(_output, context) {
  const replies = context.providerResponse?.metadata?.replies || [];
  const forbidden = JSON.parse(context.vars.forbidden || '[]');
  const failures = [
    ...styleViolations(replies, forbidden).map((term) => `forbidden: ${term}`),
    ...scenarioViolations(context.vars.id, replies),
  ];
  return { pass: failures.length === 0, score: failures.length === 0 ? 1 : 0, reason: failures.join('; ') || 'No forbidden terms or style violations' };
}
