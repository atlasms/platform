// What a bundle would change in a live environment — the import plan and the drift report are the
// same comparison read two ways (configuration-and-reference-data.md §6).

import { canonical, sameJson } from './bundle.ts';
import type { AreaEntries, Json } from './bundle.ts';

export interface AreaPlan {
  area: string;
  /** In the bundle, not live. An import creates these. */
  create: string[];
  /** In both, different. An import changes these only with `--update`. */
  update: string[];
  unchanged: string[];
  /** Live, not in the bundle. Never touched by an import — it is additive (§6). */
  liveOnly: string[];
}

export function planArea(area: string, wanted: AreaEntries, live: AreaEntries): AreaPlan {
  const plan: AreaPlan = { area, create: [], update: [], unchanged: [], liveOnly: [] };
  for (const id of Object.keys(wanted).sort()) {
    if (!(id in live)) plan.create.push(id);
    else if (sameJson(wanted[id], live[id])) plan.unchanged.push(id);
    else plan.update.push(id);
  }
  for (const id of Object.keys(live).sort()) if (!(id in wanted)) plan.liveOnly.push(id);
  return plan;
}

export function hasDrift(plans: readonly AreaPlan[]): boolean {
  return plans.some((p) => p.create.length + p.update.length + p.liveOnly.length > 0);
}

/** The fields of two values that differ — top level of an object, or the whole value. */
export function changedFields(
  seed: Json | undefined,
  live: Json | undefined,
): { field: string; seed?: Json; live?: Json }[] {
  const isObject = (v: Json | undefined): v is { [key: string]: Json } =>
    v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(seed) || !isObject(live)) {
    return [{ field: '(value)', ...opt('seed', seed), ...opt('live', live) }];
  }
  const out: { field: string; seed?: Json; live?: Json }[] = [];
  for (const field of [...new Set([...Object.keys(seed), ...Object.keys(live)])].sort()) {
    if (!sameJson(seed[field], live[field])) {
      out.push({ field, ...opt('seed', seed[field]), ...opt('live', live[field]) });
    }
  }
  return out;
}

const opt = <K extends string>(k: K, v: Json | undefined): Partial<Record<K, Json>> =>
  v === undefined ? {} : ({ [k]: v } as Record<K, Json>);

const show = (v: Json | undefined): string => {
  if (v === undefined) return '—';
  const text = canonical(v);
  return `\`${(text.length > 80 ? `${text.slice(0, 77)}...` : text).replaceAll('|', '\\|').replaceAll('`', "'")}\``;
};

/**
 * The drift report as Markdown — for a CI job summary, or a reviewer. Seed vs live: what the seed
 * has that live lacks, what differs (field by field), and what live has that the seed does not.
 */
export function driftMarkdown(
  plans: readonly AreaPlan[],
  context: { seed: string; target: string; seedAreas: AreaEntries[]; liveAreas: AreaEntries[] },
): string {
  const lines = [`## Reference drift — \`${context.seed}\` vs ${context.target}`, ''];
  if (!hasDrift(plans)) {
    lines.push(
      `No drift: every area the seed declares (${plans.map((p) => `\`${p.area}\``).join(', ') || 'none'}) matches.`,
    );
    return `${lines.join('\n')}\n`;
  }
  lines.push(
    '| Area | Missing live | Differs | Live only | Same |',
    '| --- | ---: | ---: | ---: | ---: |',
  );
  for (const p of plans) {
    lines.push(
      `| \`${p.area}\` | ${p.create.length} | ${p.update.length} | ${p.liveOnly.length} | ${p.unchanged.length} |`,
    );
  }
  plans.forEach((p, i) => {
    if (p.create.length + p.update.length + p.liveOnly.length === 0) return;
    const seed = context.seedAreas[i] ?? {};
    const live = context.liveAreas[i] ?? {};
    lines.push(
      '',
      `### \`${p.area}\``,
      '',
      '| Entry | Field | Seed | Live |',
      '| --- | --- | --- | --- |',
    );
    for (const id of p.create) lines.push(`| \`${id}\` | missing live | ${show(seed[id])} | — |`);
    for (const id of p.update) {
      for (const f of changedFields(seed[id], live[id])) {
        lines.push(`| \`${id}\` | ${f.field} | ${show(f.seed)} | ${show(f.live)} |`);
      }
    }
    for (const id of p.liveOnly)
      lines.push(`| \`${id}\` | not in the seed | — | ${show(live[id])} |`);
  });
  return `${lines.join('\n')}\n`;
}
