import type { Rule } from '@atlas/policy';

/**
 * The channels a session may move to (EP-30.4) — IAM's rule (`channelSwitchRefusal`), mirrored so
 * the status bar offers what IAM would grant. UX only: IAM decides, and refuses anything else.
 *
 * - no home channel: a platform principal — any channel (`null`: there is no list to offer);
 * - a rule with no `channelIds` (every role assignment today) would follow the person anywhere, so
 *   only home is offered;
 * - otherwise home and every channel a rule names.
 */
export function switchableChannels(home: string | null, rules: readonly Rule[]): string[] | null {
  if (home === null || home === '') return null;
  if (rules.some((r) => r.scope?.channelIds === undefined)) return [home];
  const named = rules.flatMap((r) => r.scope?.channelIds ?? []);
  return [home, ...[...new Set(named)].filter((c) => c !== home).sort()];
}
