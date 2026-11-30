import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BundleError,
  canonical,
  checkBundle,
  generateKeys,
  makeBundle,
  mergeAreas,
  serialize,
  signBundle,
} from '../src/bundle.ts';
import { changedFields, driftMarkdown, hasDrift, planArea } from '../src/plan.ts';

const AREAS = { vocabularies: { 'genre/drama': { labels: { en: 'Drama' }, sortOrder: 1 } } };
const meta = { exportedAt: '2026-11-30T00:00:00.000Z' };

test('canonical form ignores key order, so equal values have one digest', () => {
  assert.equal(
    canonical({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 3 } }),
    '{"a":{"c":3,"d":[2,{"y":2,"z":1}]},"b":1}',
  );
  const reordered = { vocabularies: { 'genre/drama': { sortOrder: 1, labels: { en: 'Drama' } } } };
  assert.equal(makeBundle(AREAS, meta).digest, makeBundle(reordered, meta).digest);
});

test('a bundle written and read back is accepted; serialized with sorted keys and a final newline', () => {
  const text = serialize(makeBundle(AREAS, meta));
  assert.ok(text.endsWith('}\n'));
  assert.ok(text.indexOf('"areas"') < text.indexOf('"digest"'));
  assert.deepEqual(checkBundle(JSON.parse(text)).bundle.areas, AREAS);
});

test('an edit after export is refused by the digest', () => {
  const bundle = makeBundle(AREAS, meta);
  const edited = structuredClone(bundle);
  (edited.areas['vocabularies']!['genre/drama'] as { sortOrder: number }).sortOrder = 2;
  assert.throws(() => checkBundle(edited), /digest mismatch/);
});

test('a hand-written seed may omit the digest — unless it is signed', () => {
  assert.doesNotThrow(() =>
    checkBundle({ format: 'atlas.reference-bundle', formatVersion: 1, areas: AREAS }),
  );
  assert.throws(() => checkBundle({ format: 'nope', formatVersion: 1, areas: {} }), BundleError);
  assert.throws(
    () => checkBundle({ format: 'atlas.reference-bundle', formatVersion: 2, areas: {} }),
    /formatVersion/,
  );
  assert.throws(
    () => checkBundle({ format: 'atlas.reference-bundle', formatVersion: 1, areas: { a: [] } }),
    /object of entries/,
  );
});

test('signed: verifies with its key, refuses another key, and refuses an unsigned bundle when a key is given', () => {
  const mine = generateKeys();
  const theirs = generateKeys();
  const signed = signBundle(makeBundle(AREAS, meta), mine.privateKeyPem);
  const ok = checkBundle(signed, { publicKeyPem: mine.publicKeyPem });
  assert.equal(ok.verifiedKeyId, signed.signature!.keyId);
  assert.throws(
    () => checkBundle(signed, { publicKeyPem: theirs.publicKeyPem }),
    /does not verify/,
  );
  assert.throws(
    () => checkBundle(makeBundle(AREAS, meta), { publicKeyPem: mine.publicKeyPem }),
    /not signed/,
  );
  // Without a key the signature is reported, not trusted.
  assert.equal(checkBundle(signed).unverifiedKeyId, signed.signature!.keyId);
  // Re-signing after an edit is the only way to change a signed bundle: a forged digest fails.
  const tampered = { ...signed, areas: { vocabularies: {} } };
  assert.throws(
    () => checkBundle(tampered, { publicKeyPem: mine.publicKeyPem }),
    /digest mismatch/,
  );
});

test('a seed directory merges; one id defined two ways is refused, not decided', () => {
  const merged = mergeAreas([
    { name: 'a.json', areas: { vocabularies: { 'genre/drama': 1 } } },
    {
      name: 'b.json',
      areas: { vocabularies: { 'genre/drama': 1, 'genre/news': 2 }, 'notification-types': {} },
    },
  ]);
  assert.deepEqual(merged, {
    vocabularies: { 'genre/drama': 1, 'genre/news': 2 },
    'notification-types': {},
  });
  assert.throws(
    () =>
      mergeAreas([
        { name: 'a.json', areas: { v: { x: 1 } } },
        { name: 'b.json', areas: { v: { x: 2 } } },
      ]),
    /differs between a.json and b.json/,
  );
});

test('the plan: missing live, differs, same, and live only — sorted', () => {
  const plan = planArea('v', { b: 1, a: { x: 1 }, c: 3 }, { a: { x: 1 }, b: 2, z: 9 });
  assert.deepEqual(plan, {
    area: 'v',
    create: ['c'],
    update: ['b'],
    unchanged: ['a'],
    liveOnly: ['z'],
  });
  assert.equal(hasDrift([plan]), true);
  assert.equal(hasDrift([planArea('v', { a: 1 }, { a: 1 })]), false);
});

test('the drift report names each differing field with both values', () => {
  assert.deepEqual(changedFields({ a: 1, b: 2, c: 3 }, { a: 1, b: 5, d: 4 }), [
    { field: 'b', seed: 2, live: 5 },
    { field: 'c', seed: 3 },
    { field: 'd', live: 4 },
  ]);
  const seed = { 'genre/drama': { sortOrder: 1 }, 'genre/news': { sortOrder: 2 } };
  const live = { 'genre/drama': { sortOrder: 7 }, 'genre/sport': { sortOrder: 3 } };
  const md = driftMarkdown([planArea('vocabularies', seed, live)], {
    seed: 'seed/reference',
    target: 'http://prod',
    seedAreas: [seed],
    liveAreas: [live],
  });
  assert.match(md, /\| `vocabularies` \| 1 \| 1 \| 1 \| 0 \|/);
  assert.match(md, /\| `genre\/drama` \| sortOrder \| `1` \| `7` \|/);
  assert.match(md, /\| `genre\/news` \| missing live \|/);
  assert.match(md, /\| `genre\/sport` \| not in the seed \|/);
  assert.match(
    driftMarkdown([planArea('v', {}, {})], {
      seed: 's',
      target: 't',
      seedAreas: [{}],
      liveAreas: [{}],
    }),
    /No drift/,
  );
});
