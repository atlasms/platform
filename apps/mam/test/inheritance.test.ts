// EP-28.2 — live per-field inheritance: a category inherits from its ancestors, media from its
// category; the nearest level that sets a value wins; nothing is copied, so an edit high in the
// tree is at once the value everywhere below that has not set its own. The default expiry is the
// exception: snapshotted at approval.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, type Rule } from '@atlas/policy';
import { validatePayload } from '@atlas/contracts';
import {
  addDuration,
  expiryFrom,
  isLanguageTag,
  MamService,
  parseDuration,
  sqliteAssetStore,
  type Caller,
} from '../src/index.ts';

const CH = 'ch12';
const ALL: Rule[] = [
  {
    id: 'all',
    permissions: [
      'taxonomy:read',
      'taxonomy:admin',
      'metadata:admin',
      'asset:read',
      'asset:write',
      'asset:approve',
    ],
    scope: { channelIds: [CH] },
  },
];

function harness(options: { mandatory?: string[]; now?: () => Date } = {}) {
  const store = sqliteAssetStore();
  const service = new MamService({
    store,
    ...(options.mandatory ? { mandatoryFieldsFor: () => options.mandatory! } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const caller = (rules: Rule[] = ALL): Caller => ({
    userId: 'u1',
    channelId: CH,
    policy: compile({ subjectId: 'u1', permVersion: 1, rules }),
  });
  return { store, service, caller };
}

/**
 * The terms the defaults name (EP-28.3: the media-default fields hold vocabulary TERM ids). Made by
 * `tree`, which every test calls first.
 */
let T: Record<
  'drama' | 'period' | 'comedy' | 'thriller' | 'soap' | 'commissioned' | 'acquired' | 'studioA',
  string
>;

async function terms(h: ReturnType<typeof harness>) {
  const make = async (vocabulary: string, key: string) =>
    (await h.service.createTerm(h.caller(), vocabulary, { key, labels: { en: key } })).id;
  T = {
    drama: await make('genre', 'drama'),
    period: await make('genre', 'period-drama'),
    comedy: await make('genre', 'comedy'),
    thriller: await make('genre', 'thriller'),
    soap: await make('genre', 'soap'),
    commissioned: await make('supply-type', 'commissioned'),
    acquired: await make('supply-type', 'acquired'),
    studioA: await make('production-group', 'studio-a'),
  };
}

/** drama (genre, review, keep, expiry) › series (supply type) › season (production group). */
async function tree(h: ReturnType<typeof harness>) {
  await terms(h);
  const drama = await h.service.createCategory(h.caller(), {
    key: 'drama',
    labels: { en: 'Drama' },
    mediaAddable: false,
    defaults: { genre: T.drama, supplyType: T.commissioned },
    reviewNeeded: true,
    keepDuration: 'P30D',
    defaultExpiry: 'P1Y',
  });
  const series = await h.service.createCategory(h.caller(), {
    parentId: drama.id,
    key: 'the-series',
    labels: { en: 'The Series' },
    mediaAddable: false,
    defaults: { supplyType: T.acquired },
  });
  const season = await h.service.createCategory(h.caller(), {
    parentId: series.id,
    key: 'season-1',
    labels: { en: 'Season 1' },
    defaults: { productionGroup: T.studioA },
  });
  return { drama, series, season };
}

test('a category inherits each field from its NEAREST ancestor that sets it, and names where from', async () => {
  const h = harness();
  const { drama, series, season } = await tree(h);
  const got = await h.service.categoryInherited(h.caller(), season.id);
  assert.deepEqual(got.defaults, {
    genre: { value: T.drama, from: { categoryId: drama.id, path: '/drama/' } },
    // The series overrides the department: the nearest wins.
    supplyType: { value: T.acquired, from: { categoryId: series.id, path: '/drama/the-series/' } },
  });
  assert.ok(!('productionGroup' in got.defaults), 'set on the node: not inherited');
  assert.deepEqual(got.policies.reviewNeeded, {
    value: true,
    from: { categoryId: drama.id, path: '/drama/' },
  });
  assert.equal(got.policies.defaultExpiry?.value, 'P1Y');
  // The root inherits nothing.
  assert.deepEqual(await h.service.categoryInherited(h.caller(), drama.id), {
    categoryId: drama.id,
    defaults: {},
    policies: {},
  });
});

test('an asset inherits what it does not set — live: a category edit is at once the asset’s value', async () => {
  const h = harness();
  const { drama, season } = await tree(h);
  const asset = await h.service.create(h.caller(), {
    title: 'Episode 1',
    mediaType: 'video',
    fileType: 'mxf',
    categoryId: season.id,
    productionDate: '2026-05-01',
  });
  let got = await h.service.inherited(h.caller(), asset.id);
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(got.defaults).map(([f, v]) => {
        const hit = v as { value: unknown; from: { path: string } };
        return [f, [hit.value, hit.from.path]];
      }),
    ),
    {
      genre: [T.drama, '/drama/'],
      supplyType: [T.acquired, '/drama/the-series/'],
      productionGroup: [T.studioA, '/drama/the-series/season-1/'],
    },
  );
  assert.equal(got.defaults.productionDate, undefined, 'the asset sets it');

  // The department changes its genre: the asset reads the new one, with nothing rewritten.
  await h.service.updateCategory(h.caller(), drama.id, drama.version, {
    defaults: { genre: T.period },
  });
  got = await h.service.inherited(h.caller(), asset.id);
  assert.equal(got.defaults.genre?.value, T.period);
  assert.equal((await h.service.get(h.caller(), asset.id)).version, 1, 'the asset was not touched');
});

test('the asset’s own value overrides; `inherit` resets it to the category’s — and both are revisions', async () => {
  const h = harness();
  const { season } = await tree(h);
  const asset = await h.service.create(h.caller(), {
    title: 'Episode 2',
    mediaType: 'video',
    fileType: 'mxf',
    categoryId: season.id,
  });
  const own = await h.service.update(h.caller(), asset.id, { genre: T.comedy });
  assert.equal(own.genre, T.comedy);
  assert.equal((await h.service.inherited(h.caller(), asset.id)).defaults.genre, undefined);

  const reset = await h.service.update(h.caller(), asset.id, { inherit: ['genre'] });
  assert.equal(reset.genre, undefined);
  assert.equal(reset.version, own.version + 1);
  assert.equal((await h.service.inherited(h.caller(), asset.id)).defaults.genre?.value, T.drama);
  // Inheriting what it already inherits is not a change.
  assert.equal(
    (await h.service.update(h.caller(), asset.id, { inherit: ['genre'] })).version,
    reset.version,
  );
  await assert.rejects(
    h.service.update(h.caller(), asset.id, { genre: 'x', inherit: ['genre'] }),
    /set and inherited at once/,
  );
  await assert.rejects(
    h.service.update(h.caller(), asset.id, { inherit: ['title'] }),
    /inherit must list fields among/,
  );
  await assert.rejects(
    h.service.update(h.caller(), asset.id, { productionDate: '1 May' }),
    /productionDate must be a date/,
  );
});

test('the language of the title and the description (EP-45.11): the category’s, until the asset says', async () => {
  const h = harness();
  const { drama, season } = await tree(h);
  await h.service.updateCategory(h.caller(), drama.id, drama.version, {
    defaults: { textLanguage: 'fa' },
  });
  const asset = await h.service.create(h.caller(), {
    title: 'قسمت اول',
    mediaType: 'video',
    fileType: 'mxf',
    categoryId: season.id,
  });
  assert.equal(asset.textLanguage, undefined, 'nothing is copied down');
  const inherited = (await h.service.inherited(h.caller(), asset.id)).defaults.textLanguage;
  assert.deepEqual([inherited?.value, inherited?.from.path], ['fa', '/drama/']);

  // Whoever may write the title may say its language: both are `core`.
  const own = await h.service.update(h.caller(), asset.id, {
    title: 'Episode one',
    textLanguage: 'en-GB',
  });
  assert.equal(own.textLanguage, 'en-GB');
  assert.equal((await h.service.get(h.caller(), asset.id)).textLanguage, 'en-GB');
  const reset = await h.service.update(h.caller(), asset.id, { inherit: ['textLanguage'] });
  assert.equal(reset.textLanguage, undefined);

  // At creation too.
  const made = await h.service.create(h.caller(), {
    title: 'Episode two',
    mediaType: 'video',
    fileType: 'mxf',
    categoryId: season.id,
    textLanguage: 'en',
  });
  assert.equal(made.textLanguage, 'en');
});

test('a language is a TAG: a name, or what no tag may be, is refused — on an asset and a category', async () => {
  for (const ok of ['en', 'fa-IR', 'pt-BR', 'zh-Hant', 'ckb', 'EN-gb']) {
    assert.equal(isLanguageTag(ok), true, ok);
  }
  // `English` is well-formed (5 to 8 letters may be a language one day); no screen reader knows it.
  const long = `en-x${'-abcdefgh'.repeat(4)}`; // well-formed, and longer than a reader must hold
  for (const bad of [long, 'English', 'e', 'fa_IR', 'fa-', '', ' fa', 'en-', '12', 'فارسی']) {
    assert.equal(isLanguageTag(bad), false, bad);
  }
  const h = harness();
  const { season } = await tree(h);
  const input = { title: 'T', mediaType: 'video', fileType: 'mxf', categoryId: season.id };
  await assert.rejects(
    h.service.create(h.caller(), { ...input, textLanguage: 'English' }),
    /textLanguage must be a language tag/,
  );
  await assert.rejects(
    h.service.updateCategory(h.caller(), season.id, season.version, {
      defaults: { textLanguage: 'fa_IR' },
    }),
    /defaults\.textLanguage must be a language tag/,
  );
});

test('a category’s defaults MERGE on update; `inherit` takes a default or a policy off the node', async () => {
  const h = harness();
  const { series } = await tree(h);
  const merged = await h.service.updateCategory(h.caller(), series.id, series.version, {
    defaults: { genre: T.thriller },
  });
  assert.deepEqual(merged.defaults, { supplyType: T.acquired, genre: T.thriller });
  const off = await h.service.updateCategory(h.caller(), series.id, merged.version, {
    inherit: ['supplyType', 'genre'],
    reviewNeeded: false,
  });
  assert.equal(off.defaults, undefined);
  assert.equal(off.reviewNeeded, false, 'a node may set a policy to false: that is a value');
  const back = await h.service.updateCategory(h.caller(), series.id, off.version, {
    inherit: ['reviewNeeded'],
  });
  assert.equal(back.reviewNeeded, undefined);
  await assert.rejects(
    h.service.updateCategory(h.caller(), series.id, back.version, { keepDuration: '30 days' }),
    /keepDuration must be an ISO-8601 duration/,
  );
  await assert.rejects(
    h.service.updateCategory(h.caller(), series.id, back.version, {
      defaults: { colour: 'red' } as never,
    }),
    /defaults may set .* not colour/,
  );
});

test('defaults need the `defaults` group, policies the `policies` group — holding one is not holding the other', async () => {
  const h = harness();
  const { season } = await tree(h);
  const coreOnly: Rule[] = [
    {
      id: 'defaults',
      permissions: ['taxonomy:read', 'taxonomy:admin'],
      scope: { channelIds: [CH] },
      fieldGroups: ['defaults'],
    },
  ];
  const ok = await h.service.updateCategory(h.caller(coreOnly), season.id, season.version, {
    defaults: { genre: T.soap },
  });
  assert.equal(ok.defaults?.genre, T.soap);
  await assert.rejects(
    h.service.updateCategory(h.caller(coreOnly), season.id, ok.version, { reviewNeeded: false }),
    /policies|taxonomy:admin/,
  );
  await assert.rejects(
    h.service.updateCategory(h.caller(coreOnly), season.id, ok.version, {
      inherit: ['defaultExpiry'],
    }),
    /policies|taxonomy:admin/,
  );
  // …nor a label: that is `core`.
  await assert.rejects(
    h.service.updateCategory(h.caller(coreOnly), season.id, ok.version, {
      labels: { en: 'Renamed' },
    }),
    /core|taxonomy:admin/,
  );
});

test('the mandatory-metadata gate counts an inherited value as present', async () => {
  const h = harness({ mandatory: ['genre'] });
  const { season } = await tree(h);
  const asset = await h.service.create(h.caller(), {
    title: 'Episode 3',
    mediaType: 'video',
    fileType: 'mxf',
    categoryId: season.id,
  });
  const ctx = await h.service.contextFor(await h.service.get(h.caller(), asset.id));
  assert.ok(ctx.mandatoryFields.includes('genre'));
  assert.ok(ctx.presentFields.includes('genre'), 'the department supplies it');
});

test('approval snapshots the category’s default expiry — a later edit to it changes nothing approved', async () => {
  const at = new Date('2026-03-31T10:00:00.000Z');
  const h = harness({ now: () => at });
  const { drama, season } = await tree(h);
  const asset = await h.service.create(h.caller(), {
    title: 'Episode 4',
    mediaType: 'video',
    fileType: 'mxf',
    categoryId: season.id,
  });
  await h.service.attachRenditions(h.caller(), asset.id);
  await h.service.transition(h.caller(), asset.id, 'startProcessing');
  await h.service.transition(h.caller(), asset.id, 'markReady');
  const approved = await h.service.transition(h.caller(), asset.id, 'approve');
  assert.equal(approved.expiresAt, '2027-03-31T10:00:00.000Z', 'P1Y from approval');
  assert.equal(approved.expirySource, 'category');

  await h.service.updateCategory(h.caller(), drama.id, drama.version, { defaultExpiry: 'P1M' });
  assert.equal((await h.service.get(h.caller(), asset.id)).expiresAt, approved.expiresAt);

  // An expiry given at approval, or the asset's own, wins over the default.
  const other = await h.service.create(h.caller(), {
    title: 'Episode 5',
    mediaType: 'video',
    fileType: 'mxf',
    categoryId: season.id,
    expiresAt: '2030-01-01T00:00:00.000Z',
  });
  await h.service.attachRenditions(h.caller(), other.id);
  await h.service.transition(h.caller(), other.id, 'startProcessing');
  await h.service.transition(h.caller(), other.id, 'markReady');
  const own = await h.service.transition(h.caller(), other.id, 'approve');
  assert.deepEqual([own.expiresAt, own.expirySource], ['2030-01-01T00:00:00.000Z', undefined]);
});

test('durations: calendar years and months clamp to the month’s end; the rest is exact time', () => {
  assert.deepEqual(parseDuration('P1Y2M3W4DT5H6M7S'), {
    years: 1,
    months: 2,
    weeks: 3,
    days: 4,
    hours: 5,
    minutes: 6,
    seconds: 7,
  });
  for (const bad of ['P', 'PT', '30D', 'P1.5D', '-P1D', 'P1DT']) {
    assert.equal(parseDuration(bad), undefined, bad);
  }
  const d = (text: string) => parseDuration(text)!;
  assert.equal(addDuration('2026-01-31T00:00:00.000Z', d('P1M')), '2026-02-28T00:00:00.000Z');
  assert.equal(addDuration('2024-02-29T12:00:00.000Z', d('P1Y')), '2025-02-28T12:00:00.000Z');
  assert.equal(addDuration('2026-03-01T00:00:00.000Z', d('P1W1DT1H')), '2026-03-09T01:00:00.000Z');
  assert.equal(
    expiryFrom('2027-01-01T00:00:00+02:00', '2026-01-01T00:00:00.000Z'),
    '2026-12-31T22:00:00.000Z',
  );
  assert.equal(expiryFrom('tomorrow', '2026-01-01T00:00:00.000Z'), undefined);
});

test('EP-28.4: list defaults — an asset with no list inherits the nearest category’s; its own list, even empty, replaces it whole', async () => {
  const h = harness();
  const { drama, season } = await tree(h);
  const term = async (vocabulary: string, key: string) =>
    (await h.service.createTerm(h.caller(), vocabulary, { key, labels: { en: key } })).id;
  const [war, love] = [await term('subject', 'war'), await term('subject', 'love')];
  const fiction = await term('classification', 'fiction');
  const dept = await h.service.updateCategory(h.caller(), drama.id, drama.version, {
    defaults: {
      subjectIds: [war],
      classificationIds: [fiction],
      tags: [' Period ', 'period', 'BBC'],
    },
  });
  assert.deepEqual(dept.defaults?.tags, ['BBC', 'Period'], 'cleaned and de-duplicated, as minted');
  // The merge keeps the scalars it was not given.
  assert.equal(dept.defaults?.genre, T.drama);

  const asset = await h.service.create(h.caller(), {
    title: 'Episode 6',
    mediaType: 'video',
    fileType: 'mxf',
    categoryId: season.id,
  });
  let got = await h.service.inherited(h.caller(), asset.id);
  assert.deepEqual(
    [
      got.defaults.subjectIds?.value,
      got.defaults.classificationIds?.value,
      got.defaults.tags?.value,
    ],
    [[war], [fiction], ['BBC', 'Period']],
  );
  assert.equal(got.defaults.subjectIds?.from.path, '/drama/');

  // Its own list REPLACES — and an empty one is a choice, not "inherit".
  const own = await h.service.update(h.caller(), asset.id, {
    subjectIds: [love],
    classificationIds: [],
  });
  assert.deepEqual([own.subjectIds, own.classificationIds], [[love], []]);
  got = await h.service.inherited(h.caller(), asset.id);
  assert.equal(got.defaults.subjectIds, undefined);
  assert.equal(got.defaults.classificationIds, undefined);
  // The same list again is no change; `inherit` hands it back.
  assert.equal(
    (await h.service.update(h.caller(), asset.id, { subjectIds: [love] })).version,
    own.version,
  );
  const back = await h.service.update(h.caller(), asset.id, { inherit: ['classificationIds'] });
  assert.equal(back.classificationIds, undefined);
  assert.deepEqual(
    (await h.service.inherited(h.caller(), asset.id)).defaults.classificationIds?.value,
    [fiction],
  );

  // Tags are the asset's own resource: tagged, it no longer inherits the category's.
  await h.service.setTags(h.caller(), asset.id, ['finale']);
  assert.equal((await h.service.inherited(h.caller(), asset.id)).defaults.tags, undefined);

  // Every id must be a live term of the list's vocabulary; a list is distinct ids.
  await assert.rejects(
    h.service.update(h.caller(), asset.id, { subjectIds: [fiction] }),
    /subjectIds must name a term of the subject vocabulary/,
  );
  await assert.rejects(
    h.service.update(h.caller(), asset.id, { subjectIds: [war, war] }),
    /subjectIds must be a list of distinct term ids/,
  );
  await assert.rejects(
    h.service.updateCategory(h.caller(), season.id, season.version, {
      defaults: { tags: ['ok', ''] },
    }),
    /defaults\.tags: a tag must not be blank/,
  );
});

test('EP-28.7: reviewNeeded: false approves on ready — by MAM, audited, with the default expiry; anything else waits for a person', async () => {
  const at = new Date('2026-10-10T09:00:00.000Z');
  const h = harness({ now: () => at });
  const { series, season } = await tree(h);
  // The department says review (true); the series below it says no review (false).
  await h.service.updateCategory(h.caller(), series.id, series.version, { reviewNeeded: false });
  const make = async (categoryId: string) => {
    const a = await h.service.create(h.caller(), {
      title: 'Auto',
      mediaType: 'video',
      fileType: 'mxf',
      categoryId,
    });
    await h.service.attachRenditions(h.caller(), a.id);
    await h.service.transition(h.caller(), a.id, 'startProcessing');
    return h.service.transition(h.caller(), a.id, 'markReady');
  };
  const auto = await make(season.id);
  assert.equal(auto.state, 'approved');
  assert.equal(auto.expiresAt, '2027-10-10T09:00:00.000Z', 'the department’s P1Y, snapshotted');
  assert.equal(auto.expirySource, 'category');

  const envelopes = (
    h.store.db.prepare('SELECT body FROM outbox ORDER BY rowid').all() as { body: string }[]
  ).map(
    (r) => JSON.parse(r.body) as { type: string; actor: unknown; payload: Record<string, unknown> },
  );
  const approved = envelopes.find(
    (e) => e.type === 'asset.approved' && e.payload['assetId'] === auto.id,
  );
  assert.ok(approved, 'asset.approved emitted');
  assert.deepEqual(
    [approved.payload['approver'], approved.payload['automatic'], approved.actor],
    ['mam', true, { kind: 'service', id: 'mam' }],
  );
  // EP-24.4: the automatic approval is in the retained history like any other — by MAM, marked so.
  const [verdict, ...more] = await h.service.verdicts(h.caller(), auto.id);
  assert.deepEqual(more, []);
  assert.deepEqual(
    [
      verdict?.verdict,
      verdict?.decidedBy,
      verdict?.automatic,
      verdict?.expiresAt,
      verdict?.expirySource,
    ],
    ['approved', 'mam', true, '2027-10-10T09:00:00.000Z', 'category'],
  );

  // Where the chain says review (the department, here once the series inherits again), it stays ready.
  const s2 = await h.service.category(h.caller(), series.id);
  await h.service.updateCategory(h.caller(), series.id, s2.version, { inherit: ['reviewNeeded'] });
  assert.equal((await make(season.id)).state, 'ready');
});

test('EP-28.7: keepDuration is handed to HSM — the chain’s value rides asset.approved, manual or automatic', async () => {
  const h = harness();
  const { series, season } = await tree(h);
  const withKeep = await h.service.updateCategory(h.caller(), series.id, series.version, {
    keepDuration: 'P90D',
  });
  const ready = async () => {
    const a = await h.service.create(h.caller(), {
      title: 'Kept',
      mediaType: 'video',
      fileType: 'mxf',
      categoryId: season.id,
    });
    await h.service.attachRenditions(h.caller(), a.id);
    await h.service.transition(h.caller(), a.id, 'startProcessing');
    return h.service.transition(h.caller(), a.id, 'markReady');
  };
  const approvedPayload = (assetId: string) =>
    (h.store.db.prepare('SELECT body FROM outbox ORDER BY rowid').all() as { body: string }[])
      .map((r) => JSON.parse(r.body) as { type: string; payload: Record<string, unknown> })
      .find((e) => e.type === 'asset.approved' && e.payload['assetId'] === assetId)?.payload;

  // A person approves: the season takes the series' P90D over the department's P30D.
  const manual = await ready();
  await h.service.transition(h.caller(), manual.id, 'approve');
  assert.equal(approvedPayload(manual.id)?.['keepDuration'], 'P90D');
  assert.ok(validatePayload('asset.approved', approvedPayload(manual.id)).valid);

  // MAM approves (reviewNeeded: false): the same hand-over.
  await h.service.updateCategory(h.caller(), series.id, withKeep.version, { reviewNeeded: false });
  const auto = await ready();
  assert.equal(auto.state, 'approved');
  assert.equal(approvedPayload(auto.id)?.['keepDuration'], 'P90D');

  // The series gives it back: the department's P30D is what is handed over.
  const s = await h.service.category(h.caller(), series.id);
  await h.service.updateCategory(h.caller(), series.id, s.version, {
    inherit: ['keepDuration', 'reviewNeeded'],
  });
  const none = await ready();
  await h.service.transition(h.caller(), none.id, 'approve');
  assert.equal(approvedPayload(none.id)?.['keepDuration'], 'P30D');
});

test('EP-37.2: the EPG fields — a programme sets them, its seasons inherit, a season overrides or resets', async () => {
  const h = harness();
  const { drama, series, season } = await tree(h);
  await h.service.updateCategory(h.caller(), series.id, series.version, {
    showInEpg: true,
    epgTitle: '  The Series  ',
    epgDescription: 'A family across three generations.',
  });
  let got = await h.service.categoryInherited(h.caller(), season.id);
  assert.deepEqual(got.policies.epgTitle, {
    value: 'The Series',
    from: { categoryId: series.id, path: '/drama/the-series/' },
  });
  assert.equal(got.policies.showInEpg?.value, true);
  // The department above sets none: nothing is inherited there.
  const atDrama = await h.service.categoryInherited(h.caller(), drama.id);
  assert.equal(atDrama.policies.epgTitle, undefined);

  // A season names its own title; then gives it back to the programme's.
  const own = await h.service.updateCategory(h.caller(), season.id, season.version, {
    epgTitle: 'Season 2',
  });
  got = await h.service.categoryInherited(h.caller(), season.id);
  assert.equal(got.policies.epgTitle, undefined, 'set on the node: not inherited');
  await h.service.updateCategory(h.caller(), season.id, own.version, { inherit: ['epgTitle'] });
  got = await h.service.categoryInherited(h.caller(), season.id);
  assert.equal(got.policies.epgTitle?.value, 'The Series');

  // false is a value: a season under a programme that shows can hide itself.
  const seen = await h.service.category(h.caller(), season.id);
  const hidden = await h.service.updateCategory(h.caller(), season.id, seen.version, {
    showInEpg: false,
  });
  assert.equal(hidden.showInEpg, false);
  got = await h.service.categoryInherited(h.caller(), season.id);
  assert.equal(got.policies.showInEpg, undefined, 'its own false, not the programme’s true');

  // What the EPG could not show is refused, each naming its field.
  const fresh = await h.service.category(h.caller(), season.id);
  await assert.rejects(
    h.service.updateCategory(h.caller(), season.id, fresh.version, {
      showInEpg: 'yes' as unknown as boolean,
      epgTitle: '',
      epgDescription: 'x'.repeat(2001),
    }),
    /showInEpg must be true or false.*epgTitle must be 1–200.*epgDescription must be 1–2000/s,
  );
});

test('EP-37.3: the web profile — a programme sets it, a season and its media inherit, a node overrides or resets', async () => {
  const h = harness();
  const { series, season } = await tree(h);
  await h.service.updateCategory(h.caller(), series.id, series.version, {
    webState: 'published',
    sendTrigger: 'on-broadcast',
    webKeepDuration: 'P90D',
    publishStart: '2027-01-01T00:00:00Z',
    publishEnd: '2027-12-31T23:59:59Z',
    webCategory: ' drama/series ',
    webTitle: 'The Series',
    webSummary: 'Three generations.',
    featured: true,
  });
  let got = await h.service.categoryInherited(h.caller(), season.id);
  assert.deepEqual(got.policies.sendTrigger, {
    value: 'on-broadcast',
    from: { categoryId: series.id, path: '/drama/the-series/' },
  });
  assert.equal(got.policies.webCategory?.value, 'drama/series', 'trimmed');
  assert.equal(got.policies.featured?.value, true);
  assert.equal(got.policies.webDescription, undefined, 'set nowhere: nothing inherited');

  // A season sends by hand and is not featured — false is a value — then gives the trigger back.
  const own = await h.service.updateCategory(h.caller(), season.id, season.version, {
    sendTrigger: 'manual',
    featured: false,
  });
  got = await h.service.categoryInherited(h.caller(), season.id);
  assert.equal(got.policies.sendTrigger, undefined);
  assert.equal(got.policies.featured, undefined, 'its own false, not the programme’s true');
  const back = await h.service.updateCategory(h.caller(), season.id, own.version, {
    inherit: ['sendTrigger'],
  });
  assert.equal(back.sendTrigger, undefined);
  got = await h.service.categoryInherited(h.caller(), season.id);
  assert.equal(got.policies.sendTrigger?.value, 'on-broadcast');

  // What a site could not take is refused, each naming its field.
  await assert.rejects(
    h.service.updateCategory(h.caller(), season.id, back.version, {
      webState: 'live' as never,
      sendTrigger: 'hourly' as never,
      webKeepDuration: '90 days',
      publishStart: '2027-01-01',
      webSummary: 'x'.repeat(501),
      featured: 'yes' as never,
    }),
    /featured must be true or false.*webSummary must be 1–500.*webState must be one of published, unpublished.*sendTrigger must be one of on-approval, on-broadcast, manual.*webKeepDuration must be an ISO-8601 duration.*publishStart must be an instant with a zone/s,
  );
  // A window that closes before it opens — in one write, or by moving one end past the other.
  await assert.rejects(
    h.service.updateCategory(h.caller(), season.id, back.version, {
      publishStart: '2027-06-01T00:00:00Z',
      publishEnd: '2027-05-01T00:00:00Z',
    }),
    /publishEnd must be after publishStart/,
  );
  const windowed = await h.service.updateCategory(h.caller(), season.id, back.version, {
    publishStart: '2027-02-01T00:00:00Z',
    publishEnd: '2027-03-01T00:00:00Z',
  });
  await assert.rejects(
    h.service.updateCategory(h.caller(), season.id, windowed.version, {
      publishEnd: '2027-01-15T00:00:00+03:30',
    }),
    /publishEnd must be after publishStart/,
  );
});
