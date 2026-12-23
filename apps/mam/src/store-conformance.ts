// The behaviour suite every AssetStore must pass.
//
// MAM's whole safety argument rests on two things being true of the store: a channel cannot read
// another channel's catalogue, and an asset never persists without the event announcing it. Both
// are properties of the ADAPTER, so asserting them once against sqlite proves nothing about the
// Postgres deployment — this suite is run against both.
//
// Test-support entry point: `@atlas/mam/store-conformance`.

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Asset } from './asset.ts';
import type { Verdict } from './verdict.ts';
import type { Category } from './category.ts';
import {
  CategoryPathTaken,
  StaleCategory,
  StaleEditProject,
  StaleFile,
  StalePerson,
  StaleTerm,
  StaleWrite,
  TermKeyTaken,
  type AssetStore,
} from './store.ts';
import type { VocabularyTerm } from './vocabulary.ts';
import type { EditProject } from './edit-project.ts';
import type { MediaTypeRow } from './media-types.ts';

export interface StoreHarness {
  /** A clean, empty store. */
  setup: () => Promise<StoreFixture>;
}

export interface StoreFixture {
  store: AssetStore;
  /** Rows sitting in the outbox, unsent. Proves the event committed — or didn't. */
  unsentCount: () => Promise<number>;
  /**
   * Run raw SQL on the store's own database — for the cases that must prove the DATABASE refuses
   * something (an edit to the verdict history), not merely that this code never asks.
   */
  raw: (sql: string) => Promise<void>;
  cleanup: () => Promise<void>;
}

let seq = 0;

function asset(overrides: Partial<Asset> = {}): Asset {
  const id = `A${(seq++).toString().padStart(24, '0')}`;
  return {
    id,
    channelId: 'ch12',
    title: 'Clip',
    mediaType: 'video',
    fileType: 'mxf',
    state: 'created',
    version: 1,
    hasRenditions: false,
    createdBy: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function editProjectFixture(overrides: Partial<EditProject> = {}): EditProject {
  const id = `E${(seq++).toString().padStart(24, '0')}`;
  return {
    id,
    channelId: 'ch12',
    sourceAssetId: 'A-src',
    mediaKind: 'video',
    state: 'draft',
    timeline: { clips: [] },
    version: 1,
    createdBy: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const event = (id: string, channelId = 'ch12') => ({
  id,
  message: {
    id,
    subject: `atlas.${channelId}.asset.created`,
    body: { assetId: id, nested: { ok: true } },
  },
});

export function assetStoreConformance(name: string, harness: StoreHarness): void {
  async function withFixture(fn: (f: StoreFixture) => Promise<void>): Promise<void> {
    const fixture = await harness.setup();
    try {
      await fn(fixture);
    } finally {
      await fixture.cleanup();
    }
  }

  test(`${name}: an asset round-trips unchanged`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset({
        description: 'notes',
        episodeNo: 3,
        expiresAt: '2027-01-01T00:00:00.000Z',
      });
      await store.transaction(async (tx) => tx.put(a));

      assert.deepEqual(await store.get(a.id), a);
    });
  });

  test(`${name}: absent optional fields stay absent, never null`, async () => {
    // `exactOptionalPropertyTypes` is on: `{ description: null }` is not the same value as `{}`,
    // and a store that resurrects dropped keys as null makes every optional field a lie.
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => tx.put(a));

      const read = (await store.get(a.id)) as Asset;
      assert.equal('description' in read, false);
      assert.equal('expiresAt' in read, false);
    });
  });

  test(`${name}: put is compare-and-set — a new asset is inserted, a replacement names the version it read`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => tx.put(a));
      await assert.rejects(
        store.transaction(async (tx) => tx.put({ ...a, title: 'Again' })),
        StaleWrite,
        'an insert over an existing id is refused, never an overwrite',
      );
      await store.transaction(async (tx) => tx.put({ ...a, title: 'Renamed', version: 2 }, 1));
      await assert.rejects(
        store.transaction(async (tx) => tx.put({ ...a, title: 'Stale', version: 2 }, 1)),
        StaleWrite,
        'a write computed from version 1 lands on nothing once version 2 is stored',
      );

      assert.deepEqual(
        [(await store.get(a.id))?.title, (await store.get(a.id))?.version],
        ['Renamed', 2],
      );
      assert.equal(
        (await store.listByChannel('ch12')).length,
        1,
        'must not have duplicated the row',
      );
    });
  });

  const category = (id: string, path: string, over: Partial<Category> = {}): Category => ({
    id,
    channelId: 'ch12',
    key: path.split('/').filter(Boolean).at(-1)!,
    path,
    depth: path.split('/').filter(Boolean).length,
    labels: { en: id },
    sortOrder: 0,
    mediaAddable: true,
    version: 1,
    createdBy: 'u1',
    createdAt: '2026-10-09T00:00:00.000Z',
    updatedAt: '2026-10-09T00:00:00.000Z',
    ...over,
  });

  test(`${name}: CATEGORIES (#260) — the tree in path order, a path unique per channel, writes compare-and-set`, async () => {
    await withFixture(async ({ store }) => {
      await store.transaction(async (tx) => {
        await tx.putCategory(category('S', '/sports/'));
        await tx.putCategory(category('F', '/sports/football/', { parentId: 'S' }));
        await tx.putCategory(category('N', '/news/'));
        await tx.putCategory(category('X', '/news/', { channelId: 'ch99' }));
      });
      assert.deepEqual(
        (await store.categories('ch12')).map((c) => c.path),
        ['/news/', '/sports/', '/sports/football/'],
      );
      assert.equal((await store.category('F'))?.parentId, 'S');
      // A sibling with the same key is the same path: refused, and nothing else of the
      // transaction lands.
      await assert.rejects(
        store.transaction((tx) => tx.putCategory(category('S2', '/sports/'))),
        CategoryPathTaken,
      );
      await assert.rejects(
        store.transaction((tx) => tx.putCategory({ ...category('S', '/sports/'), version: 2 }, 7)),
        StaleCategory,
      );
      await store.transaction((tx) =>
        tx.putCategory({ ...category('S', '/sport/'), labels: { en: 'Sport' }, version: 2 }, 1),
      );
      assert.deepEqual(
        [(await store.category('S'))?.path, (await store.category('S'))?.version],
        ['/sport/', 2],
      );
      // The paths an authorizer resolves, one query; an unknown id is simply absent.
      const paths = await store.categoryPaths(['F', 'N', 'nope', 'F']);
      assert.deepEqual([...paths.entries()].sort(), [
        ['F', '/sports/football/'],
        ['N', '/news/'],
      ]);
    });
  });

  test(`${name}: EDIT PROJECTS (EP-26.2) — a timeline round-trips by id, writes compare-and-set`, async () => {
    await withFixture(async ({ store }) => {
      const clip = { renditionRef: 'r1', inSec: 0, outSec: 5 };
      const p = editProjectFixture({ id: 'EP1', sourceAssetId: 'A1' });
      await store.transaction((tx) => tx.putEditProject(p));
      assert.deepEqual(
        [
          (await store.editProject('EP1'))?.sourceAssetId,
          (await store.editProject('EP1'))?.version,
        ],
        ['A1', 1],
      );
      // A duplicate id is a StaleEditProject (the insert conflicts), and nothing of the tx lands.
      await assert.rejects(
        store.transaction((tx) => tx.putEditProject(editProjectFixture({ id: 'EP1' }))),
        StaleEditProject,
      );
      // CAS: a stale base is rejected; the version the writer read commits and bumps.
      await assert.rejects(
        store.transaction((tx) =>
          tx.putEditProject({ ...p, version: 3, timeline: { clips: [clip] } }, 7),
        ),
        StaleEditProject,
      );
      await store.transaction((tx) =>
        tx.putEditProject({ ...p, version: 2, state: 'rendering', timeline: { clips: [clip] } }, 1),
      );
      const after = await store.editProject('EP1');
      assert.deepEqual(
        [after?.version, after?.state, after?.timeline.clips.length],
        [2, 'rendering', 1],
      );
      assert.equal(await store.editProject('nope'), undefined);
    });
  });

  test(`${name}: EDIT PROJECTS (EP-26.3) — an asset's projects, newest first, never another channel's`, async () => {
    await withFixture(async ({ store }) => {
      const older = editProjectFixture({ sourceAssetId: 'A9' });
      const newer = editProjectFixture({ sourceAssetId: 'A9' });
      await store.transaction(async (tx) => {
        await tx.putEditProject(older);
        await tx.putEditProject(newer);
        await tx.putEditProject(editProjectFixture({ sourceAssetId: 'A8' }));
        await tx.putEditProject(editProjectFixture({ sourceAssetId: 'A9', channelId: 'ch99' }));
      });
      assert.deepEqual(
        (await store.editProjectsOf('ch12', 'A9')).map((p) => p.id),
        [newer.id, older.id],
      );
      assert.deepEqual(await store.editProjectsOf('ch12', 'nope'), []);
    });
  });

  test(`${name}: VOCABULARIES (EP-28.3) — terms by sortOrder then key, a key unique per vocabulary and channel, writes compare-and-set`, async () => {
    const term = (id: string, key: string, over: Partial<VocabularyTerm> = {}): VocabularyTerm => ({
      id,
      vocabulary: 'genre',
      channelId: 'ch12',
      key,
      labels: { en: key },
      sortOrder: 0,
      version: 1,
      createdBy: 'u1',
      createdAt: '2026-10-09T00:00:00.000Z',
      updatedAt: '2026-10-09T00:00:00.000Z',
      ...over,
    });
    await withFixture(async ({ store }) => {
      const before = await store.configVersion();
      await store.transaction(async (tx) => {
        await tx.putTerm(term('D', 'drama'));
        await tx.putTerm(term('C', 'comedy'));
        await tx.putTerm(term('A', 'action', { sortOrder: 5 }));
        // The same key in another vocabulary, or another channel, is another term.
        await tx.putTerm(term('S', 'drama', { vocabulary: 'structure' }));
        await tx.putTerm(term('X', 'drama', { channelId: 'ch99' }));
      });
      assert.ok((await store.configVersion()) > before, 'terms are in the reference snapshot');
      assert.deepEqual(
        (await store.terms('ch12', 'genre')).map((t) => t.key),
        ['comedy', 'drama', 'action'],
      );
      assert.equal((await store.term('S'))?.vocabulary, 'structure');
      await assert.rejects(
        store.transaction((tx) => tx.putTerm(term('D2', 'drama'))),
        TermKeyTaken,
      );
      await assert.rejects(
        store.transaction((tx) => tx.putTerm({ ...term('D', 'drama'), version: 2 }, 7)),
        StaleTerm,
      );
      await store.transaction((tx) =>
        tx.putTerm({ ...term('D', 'drama'), labels: { en: 'Drama' }, version: 2 }, 1),
      );
      assert.deepEqual(
        [(await store.term('D'))?.labels, (await store.term('D'))?.version],
        [{ en: 'Drama' }, 2],
      );
      assert.equal(await store.term('nope'), undefined);
    });
  });

  test(`${name}: FACETS (EP-28.6) — AND across facets, OR within one, newest first, narrowed by ids`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      const b = asset();
      const c = asset();
      const other = asset({ channelId: 'ch99' });
      await store.transaction(async (tx) => {
        for (const x of [a, b, c, other]) await tx.put(x);
        await tx.indexFacets(a.id, 'ch12', [
          { facet: 'genre', value: 'drama' },
          { facet: 'subject', value: 'war' },
        ]);
        await tx.indexFacets(b.id, 'ch12', [
          { facet: 'genre', value: 'drama' },
          { facet: 'subject', value: 'love' },
        ]);
        await tx.indexFacets(c.id, 'ch12', [{ facet: 'genre', value: 'news' }]);
        await tx.indexFacets(other.id, 'ch99', [{ facet: 'genre', value: 'drama' }]);
      });
      const newestFirst = [a.id, b.id, c.id].sort().reverse();
      assert.deepEqual(
        await store.facetSearch('ch12', [{ facet: 'genre', values: ['drama', 'news'] }], 10),
        newestFirst,
      );
      assert.deepEqual(
        await store.facetSearch(
          'ch12',
          [
            { facet: 'genre', values: ['drama'] },
            { facet: 'subject', values: ['love'] },
          ],
          10,
        ),
        [b.id],
      );
      assert.deepEqual(
        await store.facetSearch('ch12', [{ facet: 'genre', values: ['drama'] }], 10, [a.id]),
        [a.id],
      );
      assert.deepEqual(await store.facetSearch('ch12', [], 10, []), []);
      // Replaced whole: re-projecting drops what the asset no longer carries.
      await store.transaction((tx) =>
        tx.indexFacets(a.id, 'ch12', [{ facet: 'genre', value: 'news' }]),
      );
      assert.deepEqual(
        (await store.facetsOf([a.id])).map((f) => [f.facet, f.value]),
        [['genre', 'news']],
      );
    });
  });

  test(`${name}: PEOPLE (EP-28.5) — the register by name, channel-scoped, writes compare-and-set`, async () => {
    const person = (id: string, name: string, channelId = 'ch12') => ({
      id,
      channelId,
      name,
      version: 1,
      createdBy: 'u1',
      createdAt: '2026-10-10T00:00:00.000Z',
      updatedAt: '2026-10-10T00:00:00.000Z',
    });
    await withFixture(async ({ store }) => {
      await store.transaction(async (tx) => {
        await tx.putPerson(person('B', 'Bea'));
        await tx.putPerson(person('A', 'Ana'));
        await tx.putPerson(person('X', 'Xia', 'ch99'));
      });
      assert.deepEqual(
        (await store.people('ch12')).map((p) => p.name),
        ['Ana', 'Bea'],
      );
      await assert.rejects(
        store.transaction((tx) => tx.putPerson({ ...person('A', 'Ana'), version: 2 }, 7)),
        StalePerson,
      );
      await store.transaction((tx) => tx.putPerson({ ...person('A', 'Ana Silva'), version: 2 }, 1));
      assert.equal((await store.person('A'))?.name, 'Ana Silva');
      assert.equal(await store.person('nope'), undefined);
    });
  });

  test(`${name}: CATEGORIES (#260) — a listing filtered by category ids; an empty set matches nothing`, async () => {
    await withFixture(async ({ store }) => {
      const inNews = asset({ categoryId: 'N' });
      const inSports = asset({ categoryId: 'S' });
      const none = asset();
      await store.transaction(async (tx) => {
        await tx.put(inNews);
        await tx.put(inSports);
        await tx.put(none);
      });
      assert.deepEqual(
        (await store.listByChannel('ch12', { categoryIds: ['N'] })).map((a) => a.id),
        [inNews.id],
      );
      assert.deepEqual(
        (await store.listByChannel('ch12', { categoryIds: ['N', 'S'] })).map((a) => a.id).sort(),
        [inNews.id, inSports.id].sort(),
      );
      assert.deepEqual(await store.listByChannel('ch12', { categoryIds: [] }), []);
    });
  });

  test(`${name}: RACE — two writers on one base: exactly one commits, the other is a StaleWrite (#385)`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => tx.put(a));
      // The mirror and an editor, both computed from version 1. Before #385 both committed
      // version 2, the second over the first — a lost update with a valid-looking version.
      const results = await Promise.allSettled(
        ['From the mirror', 'From the editor'].map((title) =>
          store.transaction(async (tx) => tx.put({ ...a, title, version: 2 }, 1)),
        ),
      );
      assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
      const refused = results.find((r) => r.status === 'rejected');
      assert.ok(refused?.status === 'rejected' && refused.reason instanceof StaleWrite);
      assert.equal((await store.get(a.id))?.version, 2);
    });
  });

  test(`${name}: RACE — two mirrors write one new file row: exactly one commits, the other is a StaleFile (#751)`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => tx.put(a));
      // MTS's transcode.completed and HSM's file.placed for one proxy, each having read "no row".
      // Before #751 both committed, the placement over the transcode — and its fileType was lost.
      const row = (over: Record<string, unknown>) => ({
        id: `F${(seq++).toString().padStart(24, '0')}`,
        channelId: a.channelId,
        assetId: a.id,
        kind: 'proxy' as const,
        variant: 'edit',
        storage: { path: '/p', tier: 'online' as const, status: 'available' as const },
        checksum: { algorithm: 'sha256', value: 'x' },
        sourceMessageId: `M${(seq++).toString().padStart(24, '0')}`,
        version: 1,
        updatedAt: '2026-12-22T00:00:00.000Z',
        ...over,
      });
      const results = await Promise.allSettled(
        [row({ fileType: 'mp4' }), row({})].map((f) => store.transaction((tx) => tx.putFile(f))),
      );
      assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
      const refused = results.find((r) => r.status === 'rejected');
      assert.ok(refused?.status === 'rejected' && refused.reason instanceof StaleFile);
      const [stored] = await store.filesOf(a.id);
      assert.equal(stored?.version, 1);
      // Two replacements on that one base: again exactly one.
      const next = await Promise.allSettled(
        ['/q1', '/q2'].map((path) =>
          store.transaction((tx) =>
            tx.putFile(
              { ...stored!, storage: { ...stored!.storage, path }, version: 2 },
              stored!.version,
            ),
          ),
        ),
      );
      assert.deepEqual(next.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
      assert.equal((await store.filesOf(a.id))[0]?.version, 2);
    });
  });

  test(`${name}: an unknown id reads as undefined`, async () => {
    await withFixture(async ({ store }) => {
      assert.equal(await store.get('nope'), undefined);
    });
  });

  test(`${name}: listByChannel is a tenant boundary`, async () => {
    await withFixture(async ({ store }) => {
      const mine = asset({ channelId: 'ch12' });
      const theirs = asset({ channelId: 'ch99' });
      await store.transaction(async (tx) => {
        await tx.put(mine);
        await tx.put(theirs);
      });

      const listed = await store.listByChannel('ch12');
      assert.deepEqual(
        listed.map((a) => a.id),
        [mine.id],
      );
      assert.equal((await store.listByChannel('ch404')).length, 0);
    });
  });

  test(`${name}: lapsed — approved and past expiresAt, every channel, longest-lapsed first, as times`, async () => {
    // EP-24.5's sweep reads this. Text order would put an offset-bearing time in the wrong place.
    await withFixture(async ({ store }) => {
      const a = asset({
        channelId: 'ch12',
        state: 'approved',
        expiresAt: '2026-08-05T12:00:40.000Z',
      });
      const b = asset({
        channelId: 'ch99',
        state: 'approved',
        expiresAt: '2026-08-05T14:00:10+02:00',
      });
      const notYet = asset({
        channelId: 'ch12',
        state: 'approved',
        expiresAt: '2026-08-06T00:00:00Z',
      });
      const forever = asset({ channelId: 'ch12', state: 'approved' });
      const already = asset({
        channelId: 'ch12',
        state: 'expired',
        expiresAt: '2026-08-01T00:00:00Z',
      });
      await store.transaction(async (tx) => {
        for (const x of [a, b, notYet, forever, already]) await tx.put(x);
      });
      const now = '2026-08-05T12:01:00.000Z';
      assert.deepEqual(
        (await store.lapsed(now, 10)).map((x) => x.id),
        [b.id, a.id],
      );
      assert.deepEqual(
        (await store.lapsed(now, 1)).map((x) => x.id),
        [b.id],
      );
    });
  });

  test(`${name}: retentionLapsed — rejects past retainUntil in every channel, read as a TIME, oldest first`, async () => {
    // EP-24.6's purge sweep reads this; the same offset trap as `lapsed`.
    await withFixture(async ({ store }) => {
      const a = asset({
        channelId: 'ch12',
        state: 'rejected',
        retainUntil: '2026-08-05T12:00:40.000Z',
      });
      const b = asset({
        channelId: 'ch99',
        state: 'rejected',
        retainUntil: '2026-08-05T14:00:10+02:00',
      });
      const notYet = asset({
        channelId: 'ch12',
        state: 'rejected',
        retainUntil: '2026-08-06T00:00:00Z',
      });
      const keptForever = asset({ channelId: 'ch12', state: 'rejected' });
      const purged = asset({
        channelId: 'ch12',
        state: 'purged',
        retainUntil: '2026-08-01T00:00:00Z',
      });
      await store.transaction(async (tx) => {
        for (const x of [a, b, notYet, keptForever, purged]) await tx.put(x);
      });
      const now = '2026-08-05T12:01:00.000Z';
      assert.deepEqual(
        (await store.retentionLapsed(now, 10)).map((x) => x.id),
        [b.id, a.id],
      );
      assert.deepEqual(
        (await store.retentionLapsed(now, 1)).map((x) => x.id),
        [b.id],
      );
    });
  });

  test(`${name}: countByState counts the CHANNEL, not a page of it`, async () => {
    // The bug this replaces: Studio's dashboard paged the catalogue to a 1000-asset cap and
    // labelled the total "System State". A count derived from a page is a count of that page — it
    // is right until a channel is big enough to matter, then quietly wrong.
    await withFixture(async ({ store }) => {
      await store.transaction(async (tx) => {
        await tx.put(asset({ channelId: 'ch12', state: 'created' }));
        await tx.put(asset({ channelId: 'ch12', state: 'created' }));
        await tx.put(asset({ channelId: 'ch12', state: 'ready' }));
      });

      assert.deepEqual(await store.countByState('ch12'), { created: 2, ready: 1 });
    });
  });

  test(`${name}: SECURITY — countByState is a tenant boundary`, async () => {
    // An aggregate leaks more cheaply than a listing: it does not name a single asset, so it looks
    // harmless, and "how much material does that broadcaster hold" is exactly the question a
    // competitor would like answered.
    await withFixture(async ({ store }) => {
      await store.transaction(async (tx) => {
        await tx.put(asset({ channelId: 'ch12', state: 'ready' }));
        await tx.put(asset({ channelId: 'ch99', state: 'ready' }));
        await tx.put(asset({ channelId: 'ch99', state: 'approved' }));
      });

      assert.deepEqual(await store.countByState('ch12'), { ready: 1 });
      assert.deepEqual(await store.countByState('ch404'), {});
    });
  });

  test(`${name}: countByState reports only states that HAVE assets`, async () => {
    // Zero-filling is the caller's job — it knows which states it wants to render. A store that
    // invented rows for empty states would be asserting something about the lifecycle it has no
    // business knowing, and would have to be edited every time the lifecycle grew a state.
    await withFixture(async ({ store }) => {
      await store.transaction(async (tx) => {
        await tx.put(asset({ channelId: 'ch12', state: 'approved' }));
      });

      const counts = await store.countByState('ch12');
      assert.deepEqual(counts, { approved: 1 });
      assert.equal(Object.keys(counts).includes('created'), false);
    });
  });

  test(`${name}: a commit persists the asset AND its event`, async () => {
    await withFixture(async ({ store, unsentCount }) => {
      const a = asset();
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.enqueue(event(a.id));
      });

      assert.ok(await store.get(a.id));
      assert.equal(await unsentCount(), 1);
    });
  });

  test(`${name}: DANGER — a rollback drops BOTH, never one`, async () => {
    // This is the outbox's entire reason for existing. An adapter that commits the row and loses
    // the event leaves the rest of the platform permanently unaware the asset exists; one that
    // commits the event and loses the row has every consumer react to something that never
    // happened. Either way the failure is silent, and shows up as drift days later.
    await withFixture(async ({ store, unsentCount }) => {
      const a = asset();

      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.put(a);
          await tx.enqueue(event(a.id));
          throw new Error('boom');
        }),
        /boom/,
      );

      assert.equal(await store.get(a.id), undefined, 'the asset must not have committed');
      assert.equal(await unsentCount(), 0, 'the event must not have committed');
    });
  });

  // --- the extensible document (EP-17.2) -------------------------------------

  test(`${name}: the config version is MONOTONIC and moves when the vocabulary does`, async () => {
    // EP-04.8. Both stores keep this counter themselves, so both have to be held to it: a store
    // that never bumps serves a snapshot every holder revalidates to 304 forever, and validation
    // then rejects a tag somebody just created. A content hash would pass a "does it change?" test
    // and fail this one, which is the point of asserting the ORDER.
    await withFixture(async ({ store }) => {
      const start = await store.configVersion();
      assert.ok(Number.isInteger(start) && start >= 1, `expected an integer version, got ${start}`);

      const versions: number[] = [];
      for (const label of ['alpha', 'beta', 'alpha']) {
        await store.transaction(async (tx) => {
          await tx.setTags('asset-cv', 'ch12', [{ id: `tag-${label}`, label, normalized: label }]);
        });
        versions.push(await store.configVersion());
      }

      assert.ok(versions[0]! > start, 'the first tag write did not move the version');
      for (let i = 1; i < versions.length; i += 1) {
        assert.ok(
          versions[i]! > versions[i - 1]!,
          `not monotonic: ${start}, ${versions.join(', ')} — re-adding an earlier tag must not reuse a version`,
        );
      }
    });
  });

  test(`${name}: a settings write moves the snapshot WITH it, answers the new version, and is compare-and-set`, async () => {
    // EP-33.2. The version the write answers is the one its config.changed names, so it must be
    // the bump THIS transaction made — and roll back with it when the write does not commit.
    await withFixture(async ({ store }) => {
      const row = {
        area: 'mam',
        key: 'review.rejectedRetention',
        level: 'channel',
        scopeId: 'ch12',
        channelId: 'ch12',
        value: 'P30D',
        set: true,
        version: 1,
        updatedBy: 'u1',
        updatedAt: '2026-11-27T10:00:00.000Z',
      };
      const start = await store.configVersion();
      const answered = await store.transaction((tx) => tx.putSetting(row));
      assert.equal(answered, start + 1);
      assert.equal(await store.configVersion(), start + 1);
      assert.deepEqual(await store.setting('review.rejectedRetention', 'channel', 'ch12'), row);
      assert.deepEqual(await store.settings({ channelId: 'ch12' }), [row]);
      assert.deepEqual(await store.settings({ channelId: 'ch99' }), []);

      // A stale write: refused, and neither the row nor the version moves.
      await assert.rejects(
        store.transaction((tx) => tx.putSetting({ ...row, value: 'P1D', version: 2 }, 7)),
        (e: Error) => e.name === 'StaleSetting',
      );
      // A write whose transaction fails after it: the bump rolls back with the row.
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.putSetting({ ...row, value: 'P2D', version: 2 }, 1);
          throw new Error('boom');
        }),
        /boom/,
      );
      assert.equal(await store.configVersion(), start + 1);
      assert.equal(
        (await store.setting('review.rejectedRetention', 'channel', 'ch12'))?.value,
        'P30D',
      );
    });
  });

  test(`${name}: DANGER — a descending page is newest-first, and its cursor pages the same way`, async () => {
    // EP-20.1 needs "recent", and sorting a PAGE client-side cannot produce it: page one of an
    // ascending list is the OLDEST assets in the channel, so a Recent heading over it is exactly
    // wrong at any real catalogue size.
    //
    // The cursor is the part that breaks quietly. A keyset cursor only means "the next page"
    // relative to the direction it was produced in, so keeping `id > after` under DESC pages
    // BACKWARDS into rows the caller has already seen — an infinite scroll that repeats itself.
    await withFixture(async ({ store }) => {
      const ids = ['01AAA', '01BBB', '01CCC', '01DDD'];
      for (const id of ids) {
        await store.transaction(async (tx) => {
          await tx.put(asset({ id, channelId: 'ch12', title: id }));
        });
      }

      const desc = await store.listByChannel('ch12', { order: 'desc' });
      assert.deepEqual(
        desc.map((a) => a.id),
        [...ids].reverse(),
        'newest first',
      );

      const firstPage = await store.listByChannel('ch12', { order: 'desc', limit: 2 });
      assert.deepEqual(
        firstPage.map((a) => a.id),
        ['01DDD', '01CCC'],
      );

      const last = firstPage[firstPage.length - 1]?.id;
      assert.ok(last, 'the first page must carry a cursor to continue from');
      const secondPage = await store.listByChannel('ch12', {
        order: 'desc',
        limit: 2,
        after: last,
      });
      assert.deepEqual(
        secondPage.map((a) => a.id),
        ['01BBB', '01AAA'],
        'the cursor continued DOWNWARD rather than repeating the first page',
      );

      // And the default is untouched, because every existing caller depends on it.
      const ascending = await store.listByChannel('ch12');
      assert.deepEqual(
        ascending.map((a) => a.id),
        ids,
        'asc is still the default',
      );
    });
  });

  test(`${name}: an extended document round-trips, and upserts`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.putExtended(a.id, a.channelId, { genre: 'drama', rating: 4.5, live: false });
      });

      assert.deepEqual(await store.extended(a.id), { genre: 'drama', rating: 4.5, live: false });

      await store.transaction(async (tx) => tx.putExtended(a.id, a.channelId, { genre: 'news' }));
      assert.deepEqual(
        await store.extended(a.id),
        { genre: 'news' },
        'putExtended replaces the document; it must not merge',
      );
    });
  });

  test(`${name}: an asset with no extended document reads as undefined`, async () => {
    // Distinct from an empty one. "Never filled in" and "filled in then cleared" are different
    // facts, and only one of them means the operator has looked at it.
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => tx.put(a));
      assert.equal(await store.extended(a.id), undefined);
    });
  });

  test(`${name}: extended values keep their JSON types`, async () => {
    // A number that comes back as a string passes every `if (value)` check and fails every
    // comparison. Both stores serialize to a document column, so this is worth pinning.
    await withFixture(async ({ store }) => {
      const a = asset();
      const values = { n: 42, f: 1.5, b: true, s: 'x', nested: { deep: [1, 'two'] } };
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.putExtended(a.id, a.channelId, values);
      });
      assert.deepEqual(await store.extended(a.id), values);
    });
  });

  test(`${name}: field schemas are per channel, and categoryPath stays ABSENT when unset`, async () => {
    // `categoryPath: null` is not the same value as absent, and absent is what "applies
    // channel-wide" means — a null would make the schema match nothing at all.
    await withFixture(async ({ store }) => {
      await store.transaction(async (tx) => {
        await tx.putSchema({
          id: 'wide',
          channelId: 'ch12',
          mediaType: 'video',
          fields: [{ name: 'genre', label: 'Genre', type: 'string' }],
        });
        await tx.putSchema({
          id: 'narrow',
          channelId: 'ch12',
          mediaType: 'video',
          categoryPath: '/sports/',
          fields: [{ name: 'competition', label: 'Competition', type: 'string' }],
        });
        await tx.putSchema({
          id: 'other-tenant',
          channelId: 'ch99',
          mediaType: 'video',
          fields: [{ name: 'secret', label: 'Secret', type: 'string' }],
        });
      });

      const mine = await store.schemas('ch12');
      assert.deepEqual(
        mine.map((s) => s.id),
        ['narrow', 'wide'],
      );
      const wide = mine.find((s) => s.id === 'wide');
      assert.equal('categoryPath' in (wide ?? {}), false, 'must be absent, not null');
      assert.equal(mine.find((s) => s.id === 'narrow')?.categoryPath, '/sports/');
      assert.deepEqual(wide?.fields, [{ name: 'genre', label: 'Genre', type: 'string' }]);
    });
  });

  test(`${name}: DANGER — a rollback drops the extended document too`, async () => {
    await withFixture(async ({ store, unsentCount }) => {
      const a = asset();
      await store.transaction(async (tx) => tx.put(a));

      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.putExtended(a.id, a.channelId, { genre: 'drama' });
          await tx.enqueue(event(a.id));
          throw new Error('boom');
        }),
        /boom/,
      );

      assert.equal(await store.extended(a.id), undefined, 'the document must not have committed');
      assert.equal(await unsentCount(), 0, 'the event must not have committed');
    });
  });

  // --- the shot list (EP-27.3) -------------------------------------------------

  test(`${name}: a shot list is replaced whole and read in timeline order, per asset`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      const b = asset();
      const item = (id: string, startMs: number, endMs: number) => ({
        id,
        startMs,
        endMs,
        description: `shot ${id}`,
      });
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.put(b);
        // Given out of order: the store answers in start, then end, then id order.
        await tx.setShotlist(a.id, a.channelId, [
          item('S3', 5000, 9000),
          item('S1', 0, 4000),
          item('S2', 0, 2000),
        ]);
        await tx.setShotlist(b.id, b.channelId, [item('S9', 1, 2)]);
      });
      assert.deepEqual(
        (await store.shotlistOf(a.id)).map((i) => i.id),
        ['S2', 'S1', 'S3'],
      );
      // Replaced, not merged — and another asset's list is untouched.
      await store.transaction((tx) => tx.setShotlist(a.id, a.channelId, [item('S4', 100, 200)]));
      assert.deepEqual(await store.shotlistOf(a.id), [item('S4', 100, 200)]);
      assert.deepEqual(
        (await store.shotlistOf(b.id)).map((i) => i.id),
        ['S9'],
      );
      await store.transaction((tx) => tx.setShotlist(a.id, a.channelId, []));
      assert.deepEqual(await store.shotlistOf(a.id), []);
    });
  });

  // --- free-form tags (EP-17.3) ----------------------------------------------

  test(`${name}: tags round-trip, ordered by normalized label`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.setTags(a.id, a.channelId, [
          { id: 'T1', label: 'Zebra', normalized: 'zebra' },
          { id: 'T2', label: 'Apple', normalized: 'apple' },
        ]);
      });

      const tags = await store.tagsOf(a.id);
      assert.deepEqual(
        tags.map((t) => t.label),
        ['Apple', 'Zebra'],
        'a store that returns insertion order makes the set order-dependent',
      );
      assert.deepEqual(
        tags.map((t) => t.channelId),
        ['ch12', 'ch12'],
      );
    });
  });

  test(`${name}: a candidate whose label exists REUSES the existing id`, async () => {
    // The point of the whole mint-or-reuse dance. If a second asset minted its own row for
    // `football`, one keyword would be two tags, the unique index would eventually reject one of
    // them, and a facet count would be wrong long before anybody noticed.
    await withFixture(async ({ store }) => {
      const first = asset();
      const second = asset();
      await store.transaction(async (tx) => {
        await tx.put(first);
        await tx.put(second);
        await tx.setTags(first.id, 'ch12', [
          { id: 'T1', label: 'Football', normalized: 'football' },
        ]);
      });

      const resolved = await store.transaction(async (tx) =>
        // A DIFFERENT candidate id for the same normalized label.
        tx.setTags(second.id, 'ch12', [
          { id: 'T-OTHER', label: 'football', normalized: 'football' },
        ]),
      );

      assert.equal(resolved[0]?.id, 'T1', 'must return the id the tag already had');
      assert.equal(
        resolved[0]?.label,
        'Football',
        'the FIRST spelling wins — a later one must not rewrite the display label',
      );
      assert.equal((await store.listTags('ch12')).length, 1, 'must not have minted a second row');
    });
  });

  test(`${name}: setTags REPLACES the set, it does not merge`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.setTags(a.id, a.channelId, [
          { id: 'T1', label: 'one', normalized: 'one' },
          { id: 'T2', label: 'two', normalized: 'two' },
        ]);
      });

      await store.transaction(async (tx) =>
        tx.setTags(a.id, a.channelId, [{ id: 'T3', label: 'three', normalized: 'three' }]),
      );
      assert.deepEqual(
        (await store.tagsOf(a.id)).map((t) => t.label),
        ['three'],
      );

      // Clearing is expressible, and is not the same as never having tagged.
      await store.transaction(async (tx) => tx.setTags(a.id, a.channelId, []));
      assert.deepEqual(await store.tagsOf(a.id), []);
    });
  });

  test(`${name}: untagging leaves the tag in the channel's vocabulary`, async () => {
    // Deliberate. The tag cloud is the channel's keyword list, not a reference count — deleting a
    // term the moment its last asset drops it would erase an operator's vocabulary as a side effect
    // of an edit, and would race with anyone typing it at that instant.
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.setTags(a.id, a.channelId, [{ id: 'T1', label: 'rare', normalized: 'rare' }]);
      });
      await store.transaction(async (tx) => tx.setTags(a.id, a.channelId, []));

      assert.deepEqual(
        (await store.listTags('ch12')).map((t) => t.label),
        ['rare'],
      );
    });
  });

  test(`${name}: listTags is a tenant boundary`, async () => {
    // One channel's keywords must not surface in another's autocomplete, and the same label in two
    // channels is two independent tags.
    await withFixture(async ({ store }) => {
      const mine = asset({ channelId: 'ch12' });
      const theirs = asset({ channelId: 'ch99' });
      await store.transaction(async (tx) => {
        await tx.put(mine);
        await tx.put(theirs);
        await tx.setTags(mine.id, 'ch12', [{ id: 'T1', label: 'shared', normalized: 'shared' }]);
        await tx.setTags(theirs.id, 'ch99', [{ id: 'T2', label: 'shared', normalized: 'shared' }]);
      });

      assert.deepEqual(
        (await store.listTags('ch12')).map((t) => t.id),
        ['T1'],
      );
      assert.deepEqual(
        (await store.listTags('ch99')).map((t) => t.id),
        ['T2'],
      );
      assert.equal((await store.listTags('ch404')).length, 0);
    });
  });

  test(`${name}: DANGER — a rollback drops the tags too`, async () => {
    await withFixture(async ({ store, unsentCount }) => {
      const a = asset();
      await store.transaction(async (tx) => tx.put(a));

      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.setTags(a.id, a.channelId, [{ id: 'T1', label: 'x', normalized: 'x' }]);
          await tx.enqueue(event(a.id));
          throw new Error('boom');
        }),
        /boom/,
      );

      assert.deepEqual(await store.tagsOf(a.id), [], 'the join must not have committed');
      assert.deepEqual(await store.listTags('ch12'), [], 'the minted tag must not have committed');
      assert.equal(await unsentCount(), 0, 'the event must not have committed');
    });
  });

  test(`${name}: an untagged asset reads as an empty list`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => tx.put(a));
      assert.deepEqual(await store.tagsOf(a.id), []);
    });
  });

  // --- the search index (EP-17.4) --------------------------------------------

  test(`${name}: search matches every term, not any of them`, async () => {
    // OR semantics would return the whole library for any two-word query, which is not what typing
    // two words means. This is the single behaviour most likely to differ between two hand-written
    // SQL statements — the sqlite adapter counts a range, Postgres counts a FILTER — so it is
    // asserted rather than assumed.
    await withFixture(async ({ store }) => {
      const both = asset();
      const one = asset();
      await store.transaction(async (tx) => {
        await tx.put(both);
        await tx.put(one);
        await tx.indexTerms(both.id, 'ch12', ['match', 'highlights']);
        await tx.indexTerms(one.id, 'ch12', ['match']);
      });

      const hits = await store.search('ch12', { exact: ['match', 'highlights'] }, 10);
      assert.deepEqual(
        hits.map((h) => h.assetId),
        [both.id],
        'an asset carrying only one of the two terms must not match',
      );
      assert.equal((await store.search('ch12', { exact: ['match'] }, 10)).length, 2);
    });
  });

  test(`${name}: the last term matches as a PREFIX`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.indexTerms(a.id, 'ch12', ['football']);
      });

      assert.equal((await store.search('ch12', { exact: [], prefix: 'foot' }, 10)).length, 1);
      assert.equal((await store.search('ch12', { exact: [], prefix: 'football' }, 10)).length, 1);
      assert.equal((await store.search('ch12', { exact: [], prefix: 'foots' }, 10)).length, 0);
      // A completed word is NOT a prefix: `foot` as an exact term must not find `football`.
      assert.equal((await store.search('ch12', { exact: ['foot'] }, 10)).length, 0);
    });
  });

  test(`${name}: a prefix range does not run off the end of the alphabet`, async () => {
    // The bound is the last code point incremented. A term that sorts immediately after the prefix
    // range is the case a naive `prefix + high-sentinel` gets wrong.
    await withFixture(async ({ store }) => {
      const inside = asset();
      const outside = asset();
      await store.transaction(async (tx) => {
        await tx.put(inside);
        await tx.put(outside);
        await tx.indexTerms(inside.id, 'ch12', ['abz']);
        await tx.indexTerms(outside.id, 'ch12', ['ac']);
      });

      const hits = await store.search('ch12', { exact: [], prefix: 'ab' }, 10);
      assert.deepEqual(
        hits.map((h) => h.assetId),
        [inside.id],
      );
    });
  });

  test(`${name}: score counts matched terms, and ordering is deterministic`, async () => {
    await withFixture(async ({ store }) => {
      const strong = asset();
      const weak = asset();
      await store.transaction(async (tx) => {
        await tx.put(strong);
        await tx.put(weak);
        await tx.indexTerms(strong.id, 'ch12', ['cup', 'final', 'goal']);
        await tx.indexTerms(weak.id, 'ch12', ['cup']);
      });

      const hits = await store.search('ch12', { exact: ['cup'] }, 10);
      // Both match one term, so the tiebreak is what is being pinned: newest id first, and the
      // same order every time. An unordered result makes a paginated UI duplicate and drop rows.
      assert.equal(hits.length, 2);
      assert.deepEqual(
        hits.map((h) => h.score),
        [1, 1],
      );
      assert.deepEqual(
        hits.map((h) => h.assetId),
        [strong.id, weak.id].sort().reverse(),
      );
    });
  });

  test(`${name}: search is a tenant boundary`, async () => {
    await withFixture(async ({ store }) => {
      const mine = asset({ channelId: 'ch12' });
      const theirs = asset({ channelId: 'ch99' });
      await store.transaction(async (tx) => {
        await tx.put(mine);
        await tx.put(theirs);
        await tx.indexTerms(mine.id, 'ch12', ['secret']);
        await tx.indexTerms(theirs.id, 'ch99', ['secret']);
      });

      assert.deepEqual(
        (await store.search('ch12', { exact: ['secret'] }, 10)).map((h) => h.assetId),
        [mine.id],
      );
      assert.equal((await store.search('ch404', { exact: ['secret'] }, 10)).length, 0);
    });
  });

  test(`${name}: indexTerms REPLACES, so a renamed asset stops matching its old title`, async () => {
    // The failure this guards against is the quiet one: an asset that keeps answering to a word
    // nobody can see on it any more.
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.indexTerms(a.id, 'ch12', ['original']);
      });
      await store.transaction(async (tx) => tx.indexTerms(a.id, 'ch12', ['renamed']));

      assert.equal((await store.search('ch12', { exact: ['original'] }, 10)).length, 0);
      assert.equal((await store.search('ch12', { exact: ['renamed'] }, 10)).length, 1);

      await store.transaction(async (tx) => tx.indexTerms(a.id, 'ch12', []));
      assert.equal((await store.search('ch12', { exact: ['renamed'] }, 10)).length, 0);
    });
  });

  test(`${name}: an empty query matches nothing rather than everything`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.indexTerms(a.id, 'ch12', ['anything']);
      });
      assert.deepEqual(await store.search('ch12', { exact: [] }, 10), []);
    });
  });

  test(`${name}: search honours its limit`, async () => {
    await withFixture(async ({ store }) => {
      await store.transaction(async (tx) => {
        for (let i = 0; i < 5; i++) {
          const a = asset();
          await tx.put(a);
          await tx.indexTerms(a.id, 'ch12', ['common']);
        }
      });
      assert.equal((await store.search('ch12', { exact: ['common'] }, 3)).length, 3);
    });
  });

  test(`${name}: DANGER — a rollback drops the index entries too`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => tx.put(a));

      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.indexTerms(a.id, 'ch12', ['ghost']);
          throw new Error('boom');
        }),
        /boom/,
      );

      assert.equal((await store.search('ch12', { exact: ['ghost'] }, 10)).length, 0);
    });
  });

  // --- keyset pagination (#233) ----------------------------------------------

  test(`${name}: listByChannel pages by KEYSET, and the pages tile exactly`, async () => {
    // Every asset exactly once, in order, across page boundaries. An off-by-one in the cursor
    // comparison (`>=` instead of `>`) duplicates a row per page, which a reader sees as the
    // catalogue repeating itself rather than as an error.
    await withFixture(async ({ store }) => {
      const ids: string[] = [];
      await store.transaction(async (tx) => {
        for (let i = 0; i < 7; i++) {
          const a = asset();
          ids.push(a.id);
          await tx.put(a);
        }
      });
      ids.sort();

      const seen: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await store.listByChannel('ch12', {
          limit: 3,
          ...(cursor === undefined ? {} : { after: cursor }),
        });
        if (page.length === 0) break;
        seen.push(...page.map((a) => a.id));
        cursor = page[page.length - 1]?.id;
        if (page.length < 3) break;
      }

      assert.deepEqual(seen, ids, 'must tile the channel exactly: no gaps, no repeats');
    });
  });

  test(`${name}: a cursor is EXCLUSIVE`, async () => {
    await withFixture(async ({ store }) => {
      const first = asset();
      const second = asset();
      const [lo, hi] = [first.id, second.id].sort() as [string, string];
      await store.transaction(async (tx) => {
        await tx.put(first);
        await tx.put(second);
      });

      const after = await store.listByChannel('ch12', { after: lo });
      assert.deepEqual(
        after.map((a) => a.id),
        [hi],
        'the cursor row itself must not come back — that is how a page repeats its last item',
      );
      assert.deepEqual(await store.listByChannel('ch12', { after: hi }), []);
    });
  });

  test(`${name}: pagination stays inside the tenant boundary`, async () => {
    // A cursor from another channel must not become a way to walk into it.
    await withFixture(async ({ store }) => {
      const mine = asset({ channelId: 'ch12' });
      const theirs = asset({ channelId: 'ch99' });
      await store.transaction(async (tx) => {
        await tx.put(mine);
        await tx.put(theirs);
      });

      const page = await store.listByChannel('ch12', { limit: 10 });
      assert.deepEqual(
        page.map((a) => a.id),
        [mine.id],
      );
    });
  });

  test(`${name}: an omitted limit returns the whole channel`, async () => {
    // The unbounded form is what internal walks use. It has to keep working, and it has to be the
    // caller's explicit choice rather than a default a request path can fall into.
    await withFixture(async ({ store }) => {
      await store.transaction(async (tx) => {
        for (let i = 0; i < 4; i++) await tx.put(asset());
      });
      assert.equal((await store.listByChannel('ch12')).length, 4);
      assert.equal((await store.listByChannel('ch12', { limit: 2 })).length, 2);
    });
  });

  test(`${name}: files are one row per (asset, kind, variant), replaced whole; a message id is claimed once`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await store.transaction(async (tx) => tx.put(a));
      const file = (over: Record<string, unknown>) => ({
        id: '01H0000000000000000000000F',
        channelId: a.channelId,
        assetId: a.id,
        kind: 'proxy' as const,
        storage: { path: '/p', tier: 'online' as const, status: 'available' as const },
        checksum: { algorithm: 'sha256', value: 'x' },
        sourceMessageId: '01H0000000000000000000000M',
        version: 1,
        updatedAt: '2026-09-21T00:00:00.000Z',
        ...over,
      });
      await store.transaction(async (tx) => {
        await tx.putFile(file({}));
        await tx.putFile(
          file({ id: '01H0000000000000000000000G', kind: 'thumbnail', variant: '01' }),
        );
        await tx.putFile(
          file({ id: '01H0000000000000000000000H', kind: 'thumbnail', variant: '02' }),
        );
      });
      assert.deepEqual(
        (await store.filesOf(a.id)).map((f) => [f.kind, f.variant ?? '']),
        [
          ['proxy', ''],
          ['thumbnail', '01'],
          ['thumbnail', '02'],
        ],
      );
      // The same (kind, variant) again replaces the row — same identity, new content — on the
      // version it was read at (#751). A second insert, or a stale base, writes nothing.
      const moved = file({
        version: 2,
        storage: { path: '/p2', tier: 'near-line', status: 'available' },
      });
      await assert.rejects(
        store.transaction((tx) => tx.putFile(moved)),
        StaleFile,
      );
      await assert.rejects(
        store.transaction((tx) => tx.putFile(moved, 7)),
        StaleFile,
      );
      await store.transaction(async (tx) => tx.putFile(moved, 1));
      const proxy = (await store.filesOf(a.id)).find((f) => f.kind === 'proxy');
      assert.equal(proxy?.version, 2);
      assert.equal(proxy?.storage.tier, 'near-line');
      assert.deepEqual(await store.filesOf('01H000000000000000000000NO'), []);

      // The seen-mark: the first claim wins, inside the transaction it is part of.
      assert.equal(await store.transaction((tx) => tx.markSeen('msg-1')), true);
      assert.equal(await store.transaction((tx) => tx.markSeen('msg-1')), false);
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.markSeen('msg-2');
          throw new Error('rolled back');
        }),
      );
      assert.equal(
        await store.transaction((tx) => tx.markSeen('msg-2')),
        true,
        'a rolled-back claim is no claim',
      );
    });
  });

  test(`${name}: a failed transaction leaves the store usable`, async () => {
    // A driver that forgets to ROLLBACK leaves the connection in a failed transaction, and every
    // later query dies with "current transaction is aborted". The first symptom is the SECOND
    // request, which makes it easy to blame the wrong code.
    await withFixture(async ({ store }) => {
      await assert.rejects(
        store.transaction(async () => {
          throw new Error('boom');
        }),
      );

      const a = asset();
      await store.transaction(async (tx) => tx.put(a));
      assert.ok(await store.get(a.id));
    });
  });

  test(`${name}: a listing filtered by state — the review queue — keeps its keyset order`, async () => {
    await withFixture(async ({ store }) => {
      const rows = [
        asset({ state: 'ready' }),
        asset({ state: 'approved' }),
        asset({ state: 'expired' }),
        asset({ state: 'ready', channelId: 'ch99' }),
        asset({ state: 'ready' }),
      ];
      await store.transaction(async (tx) => {
        for (const r of rows) await tx.put(r);
      });
      const queue = await store.listByChannel('ch12', { states: ['ready', 'expired'] });
      assert.deepEqual(
        queue.map((a) => a.id),
        [rows[0]!.id, rows[2]!.id, rows[4]!.id],
      );
      const newest = await store.listByChannel('ch12', {
        states: ['ready', 'expired'],
        order: 'desc',
        limit: 2,
      });
      assert.deepEqual(
        newest.map((a) => a.id),
        [rows[4]!.id, rows[2]!.id],
      );
      assert.deepEqual(await store.listByChannel('ch12', { states: [] }), []);
    });
  });

  test(`${name}: a field schema is written compare-and-set on its version (EP-27.4)`, async () => {
    await withFixture(async ({ store }) => {
      const schema = {
        id: 'fs-cas',
        channelId: 'ch12',
        mediaType: 'video',
        fields: [{ name: 'rating', label: 'Rating', type: 'number' as const }],
        version: 1,
      };
      await store.transaction(async (tx) => tx.putSchema(schema));
      await assert.rejects(
        store.transaction(async (tx) => tx.putSchema(schema)),
        /already exists/,
        'a new schema over an existing id',
      );
      await store.transaction(async (tx) => tx.putSchema({ ...schema, version: 2 }, 1));
      await assert.rejects(
        store.transaction(async (tx) => tx.putSchema({ ...schema, version: 2 }, 1)),
        /changed since version 1/,
        'a second writer over the version already replaced',
      );
      const [stored] = await store.schemas('ch12');
      assert.equal(stored?.version, 2);
    });
  });

  // --- EP-24.4: the retained verdict history ------------------------------------------------

  const verdict = (assetId: string, n: number, overrides: Partial<Verdict> = {}): Verdict => ({
    id: `V${n.toString().padStart(25, '0')}`,
    assetId,
    channelId: 'ch12',
    verdict: 'approved',
    decidedBy: 'user-1',
    decidedAt: `2026-03-0${n}T10:00:00.000Z`,
    ...overrides,
  });

  test(`${name}: verdicts are kept, newest first — and only the asset's own`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      const b = asset();
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.put(b);
        await tx.appendVerdict(verdict(a.id, 1, { verdict: 'rejected', reason: 'audio drops' }));
        await tx.appendVerdict(verdict(a.id, 3, { reviewPointId: 're-review' }));
        await tx.appendVerdict(verdict(a.id, 2));
        await tx.appendVerdict(verdict(b.id, 4));
      });
      const history = await store.verdictsOf(a.id);
      assert.deepEqual(
        history.map((v) => v.id),
        [verdict(a.id, 3).id, verdict(a.id, 2).id, verdict(a.id, 1).id],
      );
      assert.deepEqual(
        history[2],
        verdict(a.id, 1, { verdict: 'rejected', reason: 'audio drops' }),
      );
      assert.deepEqual(await store.verdictsOf('nobody'), []);
    });
  });

  test(`${name}: two verdicts in one millisecond are ordered by their ULIDs`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      const at = '2026-03-01T10:00:00.000Z';
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.appendVerdict(verdict(a.id, 1, { decidedAt: at }));
        await tx.appendVerdict(verdict(a.id, 2, { decidedAt: at }));
      });
      assert.deepEqual(
        (await store.verdictsOf(a.id)).map((v) => v.id),
        [verdict(a.id, 2).id, verdict(a.id, 1).id],
      );
    });
  });

  test(`${name}: DANGER — the verdict history is append-only BY THE DATABASE`, async () => {
    // FR-APP-5: the history is the audit of who signed what off. Code that never updates it is not
    // enough — the table itself refuses, so no migration, script or future bug can rewrite it.
    await withFixture(async ({ store, raw }) => {
      const a = asset();
      await store.transaction(async (tx) => {
        await tx.put(a);
        await tx.appendVerdict(verdict(a.id, 1));
      });
      await assert.rejects(raw(`UPDATE review_verdicts SET asset_id = 'other'`), /append-only/);
      await assert.rejects(raw(`DELETE FROM review_verdicts`), /append-only/);
      assert.equal((await store.verdictsOf(a.id)).length, 1);
    });
  });

  test(`${name}: DANGER — a rollback drops the verdict with the transition`, async () => {
    await withFixture(async ({ store }) => {
      const a = asset();
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.put(a);
          await tx.appendVerdict(verdict(a.id, 1));
          throw new Error('boom');
        }),
        /boom/,
      );
      assert.deepEqual(await store.verdictsOf(a.id), []);
    });
  });

  // --- the media-type registry (EP-33.4) ---

  test(`${name}: a media-type row is compare-and-set, per channel, and bumps the snapshot it is in`, async () => {
    await withFixture(async ({ store }) => {
      const row = (over: Partial<MediaTypeRow> = {}): MediaTypeRow => ({
        channelId: 'ch12',
        key: 'promo',
        kind: 'video',
        labels: { en: 'Promo' },
        enabled: true,
        sortOrder: 100,
        version: 1,
        createdBy: 'u',
        createdAt: '2026-12-05T10:00:00.000Z',
        updatedBy: 'u',
        updatedAt: '2026-12-05T10:00:00.000Z',
        ...over,
      });
      const before = await store.configVersion();
      const first = await store.transaction((tx) => tx.putMediaType(row()));
      assert.equal(first, before + 1, 'the new version, read in the transaction that made it');
      assert.equal(await store.configVersion(), before + 1);
      assert.equal(
        await store.transaction((tx) => tx.putMediaType(row({ labels: { en: 'Again' } }))),
        undefined,
        'an insert never overwrites',
      );
      assert.equal(
        await store.transaction((tx) => tx.putMediaType(row({ channelId: 'ch99' }))),
        before + 2,
        'another channel has its own',
      );
      const next = row({ version: 2, enabled: false, icon: '★' });
      assert.equal(await store.transaction((tx) => tx.putMediaType(next, 3)), undefined, 'stale');
      assert.equal(await store.transaction((tx) => tx.putMediaType(next, 1)), before + 3);
      assert.deepEqual(await store.mediaTypes('ch12'), [next]);
      assert.equal(await store.configVersion(), before + 3, 'a refused write bumps nothing');
    });
  });
}
