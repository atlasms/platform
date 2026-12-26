import axe from 'axe-core';
import { expect } from 'vitest';

/**
 * WCAG 2.0 and 2.1, levels A and AA (NFR-USE-3, EP-45.1): the rules axe-core checks for them.
 * Some it cannot judge in a spec. Colour contrast needs layout and paint, which jsdom does not do,
 * so it stays with the browser walk; the four palettes are checked there. The page-level rules
 * (a document title, the page's language, a way past repeated blocks) are about the whole page,
 * not the one component a spec renders.
 */
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const NOT_IN_A_SPEC = [
  'color-contrast',
  'document-title',
  'html-has-lang',
  'html-lang-valid',
  'bypass',
];

/** A violation the spec knows of, named by its axe rule, with the story that fixes it. */
export interface KnownViolation {
  rule: string;
  story: string;
}

/**
 * Asserts that what a spec rendered breaks none of the WCAG A/AA rules axe can check in jsdom.
 *
 * `known` is the baseline (the audit of 2026-12-26, doc 21 EP-45): violations a later story
 * fixes. A known violation that no longer occurs fails too, so the story that fixes it also
 * removes it from the baseline. Nothing outside the baseline may be added.
 */
export async function expectAccessible(
  root: Element,
  known: readonly KnownViolation[] = [],
): Promise<void> {
  const result = await axe.run(root, {
    runOnly: { type: 'tag', values: TAGS },
    rules: Object.fromEntries(NOT_IN_A_SPEC.map((id) => [id, { enabled: false }])),
    resultTypes: ['violations'],
  });
  const found = result.violations.map((v) => ({
    rule: v.id,
    where: v.nodes.slice(0, 3).map((n) => n.target.join(' ')),
    help: v.help,
  }));
  const knownRules = new Set(known.map((k) => k.rule));
  const unexpected = found.filter((v) => !knownRules.has(v.rule));
  const fixed = known.filter((k) => !found.some((v) => v.rule === k.rule));
  expect(unexpected, 'accessibility violations (axe, WCAG 2.1 A/AA)').toEqual([]);
  expect(
    fixed.map((k) => `${k.rule} (${k.story}) no longer occurs — take it out of the baseline`),
  ).toEqual([]);
}
