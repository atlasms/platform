// The mapping's paths (EP-32.3; integration-feeds.md §6.2, decided 2026-12-04): Atlas's own
// restricted grammar, parsed into steps and walked — never a JSONPath or XPath library, never
// evaluated. A path SELECTS; there are no filters, no functions, no arithmetic.
//
//   JSON   $  then  .name  ['any name']  [n]  [*]
//   XML    items: /a/b/c (absolute)   source: a/b, a/@attr, @attr, . (relative to the item)

import type { XmlElement } from './xml.ts';

export const PATH_MAX = 256;
export const STEPS_MAX = 32;

// --- JSON ----------------------------------------------------------------------------------------

export type JsonStep =
  { kind: 'key'; name: string } | { kind: 'index'; index: number } | { kind: 'all' };

const JSON_NAME = /^[A-Za-z_$][A-Za-z0-9_$-]*/;

/** The steps of a JSON path, or why it is not one. */
export function parseJsonPath(path: string): JsonStep[] | string {
  if (path.length > PATH_MAX) return `is longer than ${PATH_MAX} characters`;
  if (!path.startsWith('$')) return 'must start with $';
  const steps: JsonStep[] = [];
  let i = 1;
  while (i < path.length) {
    if (steps.length >= STEPS_MAX) return `has more than ${STEPS_MAX} steps`;
    const rest = path.slice(i);
    if (rest.startsWith('.')) {
      const name = JSON_NAME.exec(rest.slice(1))?.[0];
      if (!name) return `has no name after the "." at ${i}`;
      steps.push({ kind: 'key', name });
      i += 1 + name.length;
    } else if (rest.startsWith('[*]')) {
      steps.push({ kind: 'all' });
      i += 3;
    } else if (rest.startsWith("['")) {
      const end = rest.indexOf("']", 2);
      if (end < 0) return `has an unclosed ['…'] at ${i}`;
      const name = rest.slice(2, end);
      if (name === '' || name.includes("'")) return `has an empty or quoted name at ${i}`;
      steps.push({ kind: 'key', name });
      i += end + 2;
    } else if (/^\[\d{1,6}\]/.test(rest)) {
      const digits = /^\[(\d{1,6})\]/.exec(rest)![1]!;
      steps.push({ kind: 'index', index: Number(digits) });
      i += digits.length + 2;
    } else {
      return `has an unexpected "${rest[0]}" at ${i} — steps are .name, ['name'], [n] and [*]`;
    }
  }
  return steps;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Every value a path reaches from `root`. An array at the END yields its elements — `$.tags` over
 * `["a","b"]` is two values, as an administrator reading the document would expect. Keys are
 * read as OWN properties only: `$.constructor` reaches nothing, whatever the document is.
 */
export function selectJson(root: unknown, steps: readonly JsonStep[]): unknown[] {
  let current: unknown[] = [root];
  for (const step of steps) {
    const next: unknown[] = [];
    for (const value of current) {
      if (step.kind === 'key') {
        if (isPlainObject(value) && Object.hasOwn(value, step.name)) next.push(value[step.name]);
      } else if (step.kind === 'index') {
        if (Array.isArray(value) && step.index < value.length) next.push(value[step.index]);
      } else if (Array.isArray(value)) {
        next.push(...value);
      } else if (isPlainObject(value)) {
        next.push(...Object.values(value));
      }
    }
    current = next;
  }
  return current.flatMap((v) => (Array.isArray(v) ? v : [v]));
}

// --- XML -----------------------------------------------------------------------------------------

export interface XmlPath {
  /** Element names, each matching every child of that (qualified, as written) name. */
  elements: string[];
  /** A final attribute; absent, the value is the element's text. */
  attribute?: string;
}

const XML_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?$/;

function xmlSteps(path: string, where: string): XmlPath | string {
  const parts = path.split('/');
  if (parts.length > STEPS_MAX) return `has more than ${STEPS_MAX} steps`;
  const last = parts.at(-1)!;
  let attribute: string | undefined;
  if (last.startsWith('@')) {
    attribute = last.slice(1);
    if (!XML_NAME.test(attribute)) return `has an invalid attribute name "${attribute}"`;
    parts.pop();
  }
  for (const part of parts) {
    if (part === '') return `has an empty step ${where}`;
    if (part.startsWith('@')) return 'may name an attribute only as its LAST step';
    if (!XML_NAME.test(part)) {
      return `has "${part}", which is not an element name — steps are names, a final @attr`;
    }
  }
  return { elements: parts, ...(attribute !== undefined ? { attribute } : {}) };
}

/** The items path: absolute, from the root element, elements only. */
export function parseXmlItemsPath(path: string): XmlPath | string {
  if (path.length > PATH_MAX) return `is longer than ${PATH_MAX} characters`;
  if (!path.startsWith('/')) return 'must be absolute, starting with / and the root element';
  const parsed = xmlSteps(path.slice(1), '(two / in a row?)');
  if (typeof parsed === 'string') return parsed;
  if (parsed.attribute !== undefined) return 'selects elements, not an attribute';
  return parsed;
}

/** A row's source: relative to the item — `title`, `enclosure/@url`, `@id`, or `.` itself. */
export function parseXmlSourcePath(path: string): XmlPath | string {
  if (path.length > PATH_MAX) return `is longer than ${PATH_MAX} characters`;
  if (path === '.') return { elements: [] };
  if (path.startsWith('/')) return 'is relative to the item — no leading /';
  return xmlSteps(path, '(two / in a row?)');
}

/** The elements the items path reaches: the first step names the root element itself. */
export function selectXmlItems(root: XmlElement, path: XmlPath): XmlElement[] {
  const [first, ...rest] = path.elements;
  if (first !== root.name) return [];
  return descend([root], rest);
}

/** Every value a source path reaches from one item: texts, or attribute values. */
export function selectXml(item: XmlElement, path: XmlPath): string[] {
  const elements = descend([item], path.elements);
  if (path.attribute !== undefined) {
    const name = path.attribute;
    return elements.flatMap((e) =>
      Object.hasOwn(e.attributes, name) ? [e.attributes[name]!] : [],
    );
  }
  return elements.map(textOf);
}

function descend(from: XmlElement[], names: readonly string[]): XmlElement[] {
  let current = from;
  for (const name of names) {
    current = current.flatMap((e) =>
      e.children.filter((c): c is XmlElement => typeof c !== 'string' && c.name === name),
    );
  }
  return current;
}

/** An element's text: its own and its descendants', in document order (CDATA is text). */
export function textOf(element: XmlElement): string {
  return element.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
}
