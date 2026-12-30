// What changed between two revisions (EP-41.2): the fold over the deltas, the line diff, and the
// endpoint's answers. A property test holds the line diff to the shortest there is.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, diffRevisions, hasEvery, hunks } from '../src/index.ts';

const rev = (revision: number, delta: Record<string, { before?: unknown; after?: unknown }>) => ({
  revision,
  delta,
});

test('the first before and the last after; a field changed back is not a change', () => {
  const entries = [
    rev(3, { title: { before: 'b', after: 'c' }, rating: { before: 'PG', after: 'G' } }),
    rev(1, { title: { after: 'a' }, rating: { after: 'G' } }),
    rev(2, { title: { before: 'a', after: 'b' }, rating: { before: 'G', after: 'PG' } }),
  ];
  assert.deepEqual(diffRevisions(entries, 1, 3), [
    { field: 'title', change: 'changed', before: 'a', after: 'c' },
  ]);
  assert.deepEqual(diffRevisions(entries, 0, 1), [
    { field: 'rating', change: 'added', after: 'G' },
    { field: 'title', change: 'added', after: 'a' },
  ]);
});

test('a field set and removed again between the two never shows; one removed says what it was', () => {
  const entries = [
    rev(2, { note: { after: 'x' }, tag: { before: 'news' } }),
    rev(3, { note: { before: 'x' } }),
  ];
  assert.deepEqual(diffRevisions(entries, 1, 3), [
    { field: 'tag', change: 'removed', before: 'news' },
  ]);
});

test('null is a value, not an absence', () => {
  assert.deepEqual(diffRevisions([rev(2, { a: { before: null, after: 0 } })], 1, 2), [
    { field: 'a', change: 'changed', before: null, after: 0 },
  ]);
});

test('a structured field is compared key by key, whatever order its keys come in', () => {
  const before = { web: { title: 'a', tags: 1 }, same: { x: 1, y: 2 }, gone: true };
  const after = { same: { y: 2, x: 1 }, web: { tags: 1, title: 'b' }, come: true };
  assert.deepEqual(diffRevisions([rev(2, { profile: { before, after } })], 1, 2), [
    { field: 'profile.come', change: 'added', after: true },
    { field: 'profile.gone', change: 'removed', before: true },
    { field: 'profile.web.title', change: 'changed', before: 'a', after: 'b' },
  ]);
});

test('a key named like something every object has is only there when it is', () => {
  const change = { before: { a: 1 }, after: { a: 1, constructor: 'x' } };
  assert.deepEqual(diffRevisions([rev(2, { meta: change })], 1, 2), [
    { field: 'meta.constructor', change: 'added', after: 'x' },
  ]);
});

test('long text and lists come as lines, with the unchanged ones between counted', () => {
  const text = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const [diff] = diffRevisions(
    [rev(2, { script: { before: text.join('\n'), after: text.with(9, 'LINE 10').join('\n') } })],
    1,
    2,
  );
  assert.deepEqual(diff, {
    field: 'script',
    change: 'changed',
    lines: [
      { op: 'skip', count: 6 },
      ...[7, 8, 9].map((n) => ({ op: 'same', text: `line ${n}` })),
      { op: 'remove', text: 'line 10' },
      { op: 'add', text: 'LINE 10' },
      ...[11, 12, 13].map((n) => ({ op: 'same', text: `line ${n}` })),
      { op: 'skip', count: 7 },
    ],
  });
  const [tags] = diffRevisions([rev(2, { tags: { before: ['a'], after: ['a', 'b'] } })], 1, 2);
  assert.deepEqual(
    tags?.lines?.filter((l) => l.op !== 'same'),
    [
      { op: 'remove', text: '  "a"' },
      { op: 'add', text: '  "a",' },
      { op: 'add', text: '  "b"' },
    ],
  );
});

test('one unchanged line is shown rather than counted', () => {
  const same = (n: number) => Array.from({ length: n }, () => ({ op: 'same' as const, text: 's' }));
  const add = { op: 'add' as const, text: 'n' };
  assert.equal(
    hunks([add, ...same(7), add]).some((l) => l.op === 'skip'),
    false,
  );
  assert.deepEqual(hunks([add, ...same(8), add])[4], { op: 'skip', count: 2 });
  assert.deepEqual(hunks([]), []);
});

test('the line diff rebuilds both sides, and no shorter one exists', () => {
  // A fixed sequence, so a failure is the same failure again.
  let seed = 41;
  const next = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
  const lines = (): string[] => Array.from({ length: next(10) }, () => 'abc'[next(3)]!);
  const common = (a: string[], b: string[]): number => {
    const best = Array.from({ length: a.length + 1 }, () =>
      new Array<number>(b.length + 1).fill(0),
    );
    a.forEach((x, i) =>
      b.forEach((y, j) => {
        best[i + 1]![j + 1] =
          x === y ? best[i]![j]! + 1 : Math.max(best[i]![j + 1]!, best[i + 1]![j]!);
      }),
    );
    return best[a.length]![b.length]!;
  };
  for (let n = 0; n < 2000; n++) {
    const [a, b] = [lines(), lines()];
    const diff = diffLines(a, b);
    const side = (not: string): string[] => diff.filter((l) => l.op !== not).map((l) => l.text);
    assert.deepEqual([side('add'), side('remove')], [a, b]);
    assert.equal(
      diff.filter((l) => l.op !== 'same').length,
      a.length + b.length - 2 * common(a, b),
      `${a.join('')} → ${b.join('')}`,
    );
  }
});

test('two texts with nothing in common are still answered, bluntly', () => {
  const text = (word: string): string[] => Array.from({ length: 5000 }, (_, i) => `${word} ${i}`);
  const diff = diffLines(['same', ...text('a')], ['same', ...text('b')]);
  assert.equal(diff.length, 10_001);
  assert.deepEqual(
    [diff[0]?.op, diff[1]?.op, diff[5000]?.op, diff[5001]?.op],
    ['same', 'remove', 'remove', 'add'],
  );
});

test('a revision missing from the log is told, not passed over', () => {
  const entries = [rev(1, {}), rev(3, {})];
  assert.equal(hasEvery(entries, 0, 1), true);
  assert.equal(hasEvery(entries, 1, 3), false);
});
