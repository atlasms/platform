// HTML to plain text (EP-38.5; integration-feeds.md §6.2): a body's words, a blank line between its
// blocks. parse5 reads it as a browser does, so markup that is broken or never closed is still not
// part of the words. What comes out is text, and is text to everything that reads it after.

import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';

/** What parts an element's words from those before; a block's also from those after. */
const BLANK = '\n\n';
const GAPS: ReadonlyMap<string, string> = new Map([
  ...'address article aside blockquote div dl fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr main nav ol p pre section table ul'
    .split(' ')
    .map((name) => [name, BLANK] as const),
  ...'br caption dd dt figcaption li tr'.split(' ').map((name) => [name, '\n'] as const),
  ...'td th'.split(' ').map((name) => [name, ' '] as const),
]);
/** What is in these is not the article's words. */
const UNSAID: ReadonlySet<string> = new Set(
  'iframe math noembed noframes noscript object script style svg template title'.split(' '),
);

export function textOfHtml(html: string): string {
  const words: string[] = [];
  // A stack and not recursion: how deep an outside document nests is not ours to say.
  const ahead: (DefaultTreeAdapterTypes.ChildNode | string)[] = [];
  const queue = (nodes: readonly DefaultTreeAdapterTypes.ChildNode[]): void => {
    for (let i = nodes.length - 1; i >= 0; i--) ahead.push(nodes[i]!);
  };
  queue(parseFragment(html).childNodes);
  for (let next = ahead.pop(); next !== undefined; next = ahead.pop()) {
    if (typeof next === 'string') words.push(next);
    else if ('value' in next) words.push(next.value.replace(/[\t\n\f\r ]+/g, ' '));
    else if ('tagName' in next && !UNSAID.has(next.tagName)) {
      const gap = GAPS.get(next.tagName);
      if (gap !== undefined) {
        words.push(gap);
        if (gap === BLANK) ahead.push(gap);
      }
      queue(next.childNodes);
    }
  }
  return words
    .join('')
    .split('\n')
    .map((line) => line.replace(/ {2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
