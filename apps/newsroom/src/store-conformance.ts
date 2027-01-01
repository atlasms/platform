// A behaviour suite every NewsroomStore must pass — node:sqlite in tests, Postgres in production.
//
// Driven through NewsroomService, because what has to hold on the store actually deployed are
// properties of the unit of work: a rundown's order and its stories' `rundownId` never disagree,
// of two people writing over one version one is told, and rows and their events commit together.

import test from 'node:test';
import assert from 'node:assert/strict';
import { ulid, type Envelope } from '@atlas/contracts';
import type { OutboxStore } from '@atlas/messaging';
import { compile } from '@atlas/policy';
import { Conflict, Forbidden, NotFound, ValidationError } from '@atlas/service-kit';
import type { Rundown, RundownInput } from './rundown.ts';
import { NewsroomService, type Caller } from './service.ts';
import type { NewsroomStore, NewsroomTx } from './store.ts';

export interface NewsroomStoreHarness {
  /** A clean store, plus the outbox store the relay drains — both on the same database. */
  make: () => Promise<{ store: NewsroomStore; outbox: OutboxStore; cleanup?: () => Promise<void> }>;
}

const CH = 'ch12';
const caller = (channelId = CH): Caller => ({
  userId: 'user-1',
  channelId,
  policy: compile({
    subjectId: 'user-1',
    permVersion: 1,
    rules: [
      {
        id: 'r',
        permissions: ['news:read', 'news:write'],
        scope: { channelIds: [channelId] },
      },
    ],
  }),
  correlationId: ulid(),
});

/** The newsroom's people. The desk may do everything; the others only what their permissions say. */
const [REPORTER, OTHER, READER, ELSEWHERE] = [ulid(), ulid(), ulid(), ulid()] as [string, string, string, string]; // prettier-ignore
const PEOPLE: Readonly<Record<string, { permissions: string[]; channelId: string }>> = {
  [REPORTER]: { permissions: ['news:read', 'news:write'], channelId: CH },
  [OTHER]: { permissions: ['news:read', 'news:write'], channelId: CH },
  [READER]: { permissions: ['news:read'], channelId: CH },
  [ELSEWHERE]: { permissions: ['news:read', 'news:write'], channelId: 'ch99' },
};
const policyFor = (userId: string) => {
  const person = PEOPLE[userId];
  if (person === undefined) return undefined;
  const { permissions, channelId } = person;
  return compile({
    subjectId: userId,
    permVersion: 1,
    rules: [{ id: 'r', permissions, scope: { channelIds: [channelId] } }],
  });
};
/** Who approves, and does nothing else. */
const approver = (): Caller => ({
  userId: 'user-approver',
  channelId: CH,
  policy: compile({
    subjectId: 'user-approver',
    permVersion: 1,
    rules: [{ id: 'r', permissions: ['news:read', 'news:approve'] }],
  }),
  correlationId: ulid(),
});

const DAY = '2027-01-15';
const bulletin = (over: Partial<RundownInput> = {}): RundownInput => ({
  title: 'News at six',
  date: DAY,
  slotStart: '2027-01-15T18:00:00.000Z',
  plannedSec: 1800,
  ...over,
});

const status =
  (type: new () => Error, message?: RegExp) =>
  (err: unknown): boolean => {
    assert.ok(err instanceof type, `${(err as Error).constructor.name}: ${(err as Error).message}`);
    if (message !== undefined) assert.match((err as Error).message, message);
    return true;
  };
const conflict = (message?: RegExp) => status(Conflict as never, message);
const notFound = status(NotFound as never);
const forbidden = status(Forbidden as never);
const invalid = (message?: RegExp) => status(ValidationError as never, message);

export function newsroomStoreConformance(name: string, harness: NewsroomStoreHarness): void {
  interface Fixture {
    service: NewsroomService;
    store: NewsroomStore;
    /** Every envelope committed since the last call, in the order it was written. */
    said: () => Promise<Envelope[]>;
    /** Stories of these slugs at the end of a rundown, in that order. */
    fill: (rundownId: string | undefined, ...slugs: string[]) => Promise<string[]>;
    /** A rundown's order, having checked that its stories say the same. */
    order: (rundownId: string) => Promise<string[]>;
  }

  const it = (title: string, fn: (f: Fixture) => Promise<void>): void => {
    test(`${name}: ${title}`, async () => {
      const { store, outbox, cleanup } = await harness.make();
      const service = new NewsroomService({ store, policyFor });
      try {
        await fn({
          service,
          store,
          said: async () => {
            const records = await outbox.listUnsent(1000);
            for (const r of records) await outbox.markSent(r.id, Date.now());
            return records.map((r) => r.message.body as Envelope);
          },
          fill: async (rundownId, ...slugs) => {
            const ids: string[] = [];
            for (const slug of slugs)
              ids.push((await service.createStory(caller(), { slug }, rundownId)).id);
            return ids;
          },
          order: async (rundownId) => {
            const { orderedStoryIds, stories } = await service.getRundown(caller(), rundownId);
            assert.deepEqual(
              stories.map((s) => [s.id, s.rundownId]),
              orderedStoryIds.map((id) => [id, rundownId]),
              'the order and the stories agree',
            );
            const claimed = await service.listStories(caller(), { rundownId, limit: 200 });
            assert.deepEqual(
              claimed.items.map((s) => s.id).sort(),
              [...orderedStoryIds].sort(),
              'no story claims a rundown that does not have it',
            );
            return orderedStoryIds;
          },
        });
      } finally {
        await cleanup?.();
      }
    });
  };

  it('a rundown is made, read back, and announced with its audit record', async ({
    service,
    said,
  }) => {
    const who = caller();
    const made = await service.createRundown(who, bulletin());
    const { stories, timing, ...row } = await service.getRundown(who, made.id);
    assert.deepEqual(row, made);
    assert.equal(made.state, 'draft');
    assert.equal(made.version, 1);
    assert.deepEqual(stories, []);
    assert.deepEqual(timing, {
      plannedSec: 1800,
      totalSec: 0,
      differenceSec: -1800,
      untimedStories: 0,
    });

    const [event, audit, ...rest] = await said();
    assert.equal(rest.length, 0);
    assert.equal(event?.type, 'rundown.updated');
    assert.equal(event?.channelId, CH);
    assert.equal(event?.correlationId, who.correlationId);
    const { at, ...payload } = event?.payload as Record<string, unknown>;
    assert.ok(typeof at === 'string');
    assert.deepEqual(payload, {
      rundownId: made.id,
      date: DAY,
      state: 'draft',
      version: 1,
      changed: ['id', 'channelId', 'title', 'date', 'slotStart', 'plannedSec', 'state', 'orderedStoryIds', 'createdBy', 'createdAt'], // prettier-ignore
      by: 'user-1',
    });
    assert.equal(audit?.type, 'audit.recorded');
    const record = audit?.payload as Record<string, unknown>;
    assert.equal(record['entityType'], 'rundown');
    assert.equal(record['entityId'], made.id);
    assert.equal(record['revision'], 1);
    assert.equal(record['action'], 'rundown.created');
    assert.deepEqual((record['delta'] as Record<string, unknown>)['title'], {
      after: 'News at six',
    });
  });

  it('a change is a new version, told by field, and a save of the same is not a change', async ({
    service,
    said,
  }) => {
    const { id } = await service.createRundown(caller(), bulletin());
    await said();
    const changed = await service.updateRundown(caller(), id, {
      version: 1,
      fields: { plannedSec: 900 },
    });
    assert.equal(changed.version, 2);
    assert.equal(changed.title, 'News at six', 'what was not sent stays');
    const [event, audit] = await said();
    assert.deepEqual((event?.payload as { changed: string[] }).changed, ['plannedSec']);
    assert.deepEqual((audit?.payload as { delta: unknown }).delta, {
      plannedSec: { before: 1800, after: 900 },
    });

    const same = await service.updateRundown(caller(), id, {
      version: 2,
      fields: { plannedSec: 900 },
    });
    assert.equal(same.version, 2);
    assert.deepEqual(await said(), [], 'nothing changed, so nothing was written');
  });

  it('a write over a version that is not the current one is refused and leaves nothing', async ({
    service,
    said,
    fill,
  }) => {
    const { id } = await service.createRundown(caller(), bulletin());
    const [storyId = ''] = await fill(undefined, 'STRIKE');
    await service.updateRundown(caller(), id, { version: 1, fields: { title: 'Six' } });
    await service.updateStory(caller(), storyId, { version: 1, title: 'Port strike' });
    await said();
    const stale = conflict(/is at version 2, not 1/);
    const c = caller();
    await assert.rejects(
      service.updateRundown(c, id, { version: 1, fields: { title: 'x' } }),
      stale,
    );
    await assert.rejects(service.orderRundown(c, id, { version: 1, orderedStoryIds: [] }), stale);
    await assert.rejects(service.deleteRundown(c, id, 1), stale);
    await assert.rejects(service.updateStory(c, storyId, { version: 1, slug: 'x' }), stale);
    await assert.rejects(service.deleteStory(c, storyId, 1), stale);
    assert.deepEqual(await said(), []);
    assert.equal((await service.getRundown(c, id)).title, 'Six');
  });

  it('of two people saving over one version at once, one is told', async ({ service }) => {
    const { id } = await service.createRundown(caller(), bulletin());
    const results = await Promise.allSettled(
      ['a', 'b', 'c'].map((title) =>
        service.updateRundown(caller(), id, { version: 1, fields: { title } }),
      ),
    );
    const won = results.filter((r) => r.status === 'fulfilled');
    assert.equal(won.length, 1);
    for (const r of results) if (r.status === 'rejected') conflict()(r.reason);
    const now = await service.getRundown(caller(), id);
    assert.equal(now.title, (won[0] as PromiseFulfilledResult<Rundown>).value.title);
    assert.equal(now.version, 2);
  });

  it('an order moves, brings in and takes out, and the stories say the same', async ({
    service,
    said,
    fill,
    order,
  }) => {
    const { id } = await service.createRundown(caller(), bulletin());
    const [a = '', b = '', c = ''] = await fill(id, 'A', 'B', 'C');
    const [loose = ''] = await fill(undefined, 'LOOSE');
    assert.deepEqual(await order(id), [a, b, c]);
    const { version } = await service.getRundown(caller(), id);
    await said();

    const after = await service.orderRundown(caller(), id, {
      version,
      orderedStoryIds: [c, loose, a],
    });
    assert.deepEqual(
      after.stories.map((s) => [s.slug, s.rundownId]),
      [
        ['C', id],
        ['LOOSE', id],
        ['A', id],
      ],
      'the answer is the rundown as it is now',
    );
    assert.deepEqual(await order(id), [c, loose, a]);
    assert.equal((await service.getStory(caller(), b)).rundownId, undefined, 'B is in none');
    const events = await said();
    assert.deepEqual(
      events.filter((e) => e.type !== 'audit.recorded').map((e) => e.type),
      ['rundown.updated', 'story.updated', 'story.updated'],
      'only what changed is announced: the rundown, LOOSE and B',
    );
    const out = events.find((e) => (e.payload as { storyId?: string }).storyId === b);
    assert.equal((out?.payload as { rundownId?: string }).rundownId, undefined);

    const again = await service.orderRundown(caller(), id, {
      version: after.version,
      orderedStoryIds: [c, loose, a],
    });
    assert.equal(again.version, after.version);
    assert.deepEqual(await said(), [], 'the same order is not a change');
  });

  it('a story is in at most one rundown', async ({ service, fill, order }) => {
    const six = await service.createRundown(caller(), bulletin());
    const ten = await service.createRundown(caller(), bulletin({ title: 'News at ten' }));
    const [a = ''] = await fill(six.id, 'A');
    await assert.rejects(
      service.orderRundown(caller(), ten.id, { version: 1, orderedStoryIds: [a] }),
      (err: unknown) => {
        conflict(/story A is in another rundown/)(err);
        assert.deepEqual((err as { details?: unknown }).details, {
          storyId: a,
          rundownId: six.id,
        });
        return true;
      },
    );
    assert.deepEqual(await order(ten.id), []);

    // Two rundowns reaching for one loose story at once: one has it, and only one.
    const [loose = ''] = await fill(undefined, 'LOOSE');
    const results = await Promise.allSettled([
      service.orderRundown(caller(), six.id, { version: 2, orderedStoryIds: [a, loose] }),
      service.orderRundown(caller(), ten.id, { version: 1, orderedStoryIds: [loose] }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const inSix = (await order(six.id)).includes(loose);
    const inTen = (await order(ten.id)).includes(loose);
    assert.notEqual(inSix, inTen);
  });

  it('stories added to one rundown at once all land', async ({ service, order }) => {
    const { id } = await service.createRundown(caller(), bulletin());
    const made = await Promise.all(
      ['A', 'B', 'C'].map((slug) => service.createStory(caller(), { slug }, id)),
    );
    assert.deepEqual([...(await order(id))].sort(), made.map((s) => s.id).sort());
  });

  it('a deleted rundown leaves its stories in none; a deleted story leaves its rundown', async ({
    service,
    said,
    fill,
    order,
  }) => {
    const { id } = await service.createRundown(caller(), bulletin());
    const [a = '', b = ''] = await fill(id, 'A', 'B');
    await said();
    await service.deleteStory(caller(), a, 1);
    assert.deepEqual(await order(id), [b]);
    await assert.rejects(service.getStory(caller(), a), notFound);
    const gone = (await said()).map((e) => e.payload as Record<string, unknown>);
    const event = gone.find((p) => p['storyId'] === a);
    assert.equal(event?.['deleted'], true);
    assert.equal(event?.['version'], 2, 'a deletion is a revision of its own');
    const audit = gone.find((p) => p['entityId'] === a);
    assert.equal(audit?.['action'], 'story.deleted');
    assert.deepEqual((audit?.['delta'] as Record<string, unknown>)['slug'], { before: 'A' });

    const { version } = await service.getRundown(caller(), id);
    await service.deleteRundown(caller(), id, version);
    await assert.rejects(service.getRundown(caller(), id), notFound);
    const left = await service.getStory(caller(), b);
    assert.equal(left.rundownId, undefined);
    assert.deepEqual(
      (await service.listStories(caller(), { rundownId: null })).items.map((s) => s.id),
      [b],
    );
  });

  it('on air or aired, a rundown and its stories no longer change', async ({
    service,
    store,
    said,
    fill,
  }) => {
    const { id } = await service.createRundown(caller(), bulletin());
    const [a = ''] = await fill(id, 'A');
    const [loose = ''] = await fill(undefined, 'LOOSE');
    const c = caller();
    let version = 2;
    for (const [state, message] of [
      ['onair', /is on air/],
      ['done', /has aired/],
    ] as const) {
      await store.transaction(async (tx) => {
        const row = (await service.getRundown(c, id)) as Rundown;
        const { stories: _s, timing: _t, ...rest } = row as never as Record<string, unknown>;
        void _s;
        void _t;
        assert.ok(
          await tx.putRundown(
            { ...(rest as never as Rundown), state, version: version + 1 },
            version,
          ),
        );
        const story = await store.story(a);
        assert.ok(story);
        assert.ok(await tx.putStory({ ...story, status: 'onair', version: version }, version - 1));
      });
      version++;
      await said();
      const refused = conflict(message);
      await assert.rejects(
        service.updateRundown(c, id, { version, fields: { title: 'x' } }),
        refused,
      );
      await assert.rejects(
        service.orderRundown(c, id, { version, orderedStoryIds: [loose] }),
        refused,
      );
      await assert.rejects(service.deleteRundown(c, id, version), refused);
      await assert.rejects(service.createStory(c, { slug: 'LATE' }, id), refused);
      await assert.rejects(
        service.updateStory(c, a, { version: version - 1, slug: 'x' }),
        conflict(/on air/),
      );
      await assert.rejects(service.deleteStory(c, a, version - 1), conflict(/on air/));
      assert.deepEqual(await said(), []);
    }
  });

  it('a rundown that was handed over can change and cannot be deleted', async ({
    service,
    store,
  }) => {
    const made = await service.createRundown(caller(), bulletin());
    await store.transaction(async (tx) => {
      assert.ok(await tx.putRundown({ ...made, state: 'ready', version: 2 }, 1));
    });
    await assert.rejects(service.deleteRundown(caller(), made.id, 2), conflict(/handed over/));
    const changed = await service.updateRundown(caller(), made.id, {
      version: 2,
      fields: { title: 'Six' },
    });
    assert.equal(changed.title, 'Six');
  });

  it('another channel has none of it', async ({ service, fill }) => {
    const { id } = await service.createRundown(caller(), bulletin());
    const [a = ''] = await fill(id, 'A');
    const [loose = ''] = await fill(undefined, 'LOOSE');
    const rival = caller('ch99');
    await assert.rejects(service.getRundown(rival, id), notFound);
    await assert.rejects(
      service.updateRundown(rival, id, { version: 2, fields: { title: 'x' } }),
      notFound,
    );
    await assert.rejects(
      service.orderRundown(rival, id, { version: 2, orderedStoryIds: [] }),
      notFound,
    );
    await assert.rejects(service.deleteRundown(rival, id, 2), notFound);
    await assert.rejects(service.createStory(rival, { slug: 'x' }, id), notFound);
    await assert.rejects(service.getStory(rival, a), notFound);
    await assert.rejects(service.updateStory(rival, a, { version: 1, slug: 'x' }), notFound);
    await assert.rejects(service.deleteStory(rival, a, 1), notFound);
    // Naming a story of another channel says what naming one that never was says.
    const theirs = await service.createRundown(rival, bulletin());
    await assert.rejects(
      service.orderRundown(rival, theirs.id, { version: 1, orderedStoryIds: [loose] }),
      invalid(/does not exist/),
    );
    assert.deepEqual((await service.listStories(rival)).items, []);
    assert.deepEqual(
      (await service.listRundowns(rival)).items.map((r) => r.id),
      [theirs.id],
    );
  });

  it('rundowns are listed latest slot first, page by page, also when slots are equal', async ({
    service,
  }) => {
    const slots = ['06:00', '18:00', '18:00', '18:00', '22:00'];
    // Made out of slot order: an id says when a rundown was made, not when it airs.
    for (const i of [1, 4, 0, 3, 2]) {
      await service.createRundown(
        caller(),
        bulletin({ title: `r${i}`, slotStart: `2027-01-15T${slots[i]}:00.000Z` }),
      );
    }
    await service.createRundown(
      caller(),
      bulletin({ title: 'next day', date: '2027-01-16', slotStart: '2027-01-16T06:00:00.000Z' }),
    );
    const whole = (await service.listRundowns(caller(), { date: DAY })).items;
    assert.equal(whole.length, 5, 'one day');
    assert.equal(whole[0]?.title, 'r4');
    assert.equal(whole[4]?.title, 'r0');

    const paged: string[] = [];
    let after: string | undefined;
    do {
      const page: { items: Rundown[]; nextCursor?: string } = await service.listRundowns(caller(), {
        date: DAY,
        limit: 2,
        ...(after !== undefined ? { after } : {}),
      });
      paged.push(...page.items.map((r) => r.id));
      after = page.nextCursor;
    } while (after !== undefined);
    assert.deepEqual(
      paged,
      whole.map((r) => r.id),
      'nothing skipped, nothing twice',
    );
    assert.equal((await service.listRundowns(caller())).items[0]?.title, 'next day');
    assert.deepEqual((await service.listRundowns(caller(), { state: 'onair' })).items, []);
    await assert.rejects(service.listRundowns(caller(), { after: 'nonsense' }), invalid());
  });

  it('stories are found by rundown, status and text, newest first', async ({ service, fill }) => {
    const { id } = await service.createRundown(caller(), bulletin());
    const [a = '', b = ''] = await fill(id, 'PORT-STRIKE', 'WEATHER');
    const accent = await service.createStory(caller(), {
      slug: 'ELECTION',
      title: 'À 100% Élysée',
    });
    const ids = async (q: Parameters<NewsroomService['listStories']>[1]) =>
      (await service.listStories(caller(), q)).items.map((s) => s.id);
    assert.deepEqual(await ids({}), [accent.id, b, a]);
    assert.deepEqual(await ids({ rundownId: id }), [b, a]);
    assert.deepEqual(await ids({ rundownId: null }), [accent.id]);
    assert.deepEqual(await ids({ status: 'assigned' }), [accent.id, b, a]);
    assert.deepEqual(await ids({ status: 'ready' }), []);
    assert.deepEqual(await ids({ q: 'strike' }), [a], 'in any case');
    assert.deepEqual(await ids({ q: 'Strike' }), [a], 'the query’s too');
    assert.deepEqual(await ids({ q: 'élysée' }), [accent.id], 'also past ASCII');
    assert.deepEqual(await ids({ q: '100%' }), [accent.id]);
    assert.deepEqual(await ids({ q: '%' }), [accent.id], 'a % is a %');
    assert.deepEqual(await ids({ q: 't_s' }), [], 'and a _ a _');
    const first = await service.listStories(caller(), { limit: 2 });
    assert.equal(first.nextCursor, b);
    assert.deepEqual(await ids({ limit: 2, after: b }), [a]);
  });

  it('a story’s fields are cleared by null and its length is told', async ({ service, said }) => {
    const { id } = await service.createRundown(caller(), bulletin({ plannedSec: 100 }));
    const story = await service.createStory(
      caller(),
      { slug: 'A', title: 'Title', estDurationSec: 130 },
      id,
    );
    assert.equal(story.durationSec, 130);
    await service.createStory(caller(), { slug: 'B' }, id);
    assert.deepEqual((await service.getRundown(caller(), id)).timing, {
      plannedSec: 100,
      totalSec: 130,
      differenceSec: 30,
      untimedStories: 1,
    });
    const cleared = await service.updateStory(caller(), story.id, {
      version: 1,
      title: null,
      estDurationSec: null,
    });
    assert.ok(
      !('title' in cleared) && !('estDurationSec' in cleared) && !('durationSec' in cleared),
    );
    assert.deepEqual(await service.getStory(caller(), story.id), cleared);
    await said();
    const same = await service.updateStory(caller(), story.id, { version: 2, title: null });
    assert.equal(same.version, 2);
    assert.deepEqual(await said(), [], 'nothing changed, so nothing was written');
  });

  it('a story goes along one step at a time, and back only with a reason', async ({
    service,
    said,
    fill,
  }) => {
    const [id = ''] = await fill(undefined, 'STRIKE');
    let version = 1;
    const move = async (
      who: Caller,
      to: 'writing' | 'review' | 'ready',
      reason?: string,
    ): Promise<string> => {
      const story = await service.moveStory(who, id, {
        version,
        to,
        ...(reason !== undefined ? { reason } : {}),
      });
      version = story.version;
      return story.status;
    };
    const no = conflict(/cannot go to/);
    await assert.rejects(move(caller(), 'review'), no, 'Assigned to Review skips the writing');
    await assert.rejects(move(approver(), 'ready'), no);
    assert.equal(await move(caller(), 'writing'), 'writing');
    await assert.rejects(move(caller(), 'writing'), no, 'where it already is');
    await assert.rejects(move(approver(), 'ready'), no, 'nobody has read it yet');
    await assert.rejects(move(caller(), 'review', 'done'), invalid(/only then/));
    assert.equal(await move(caller(), 'review'), 'review');
    await said();

    await assert.rejects(move(caller(), 'ready'), forbidden, 'who writes does not approve');
    await assert.rejects(
      move(approver(), 'writing', 'x'),
      forbidden,
      'who approves need not write',
    );
    assert.deepEqual(await said(), []);
    await assert.rejects(move(caller(), 'writing'), invalid(/needs a reason/));
    assert.equal(await move(caller(), 'writing', 'No second source'), 'writing');
    assert.equal((await service.getStory(caller(), id)).statusReason, 'No second source');
    const [event] = await said();
    const payload = event?.payload as Record<string, unknown>;
    assert.equal(payload['reason'], 'No second source');
    assert.deepEqual(payload['changed'], ['status', 'statusReason']);

    // The reason stays while it is Writing, and is not announced again by other changes.
    await service.updateStory(caller(), id, { version, title: 'Port strike' });
    version++;
    const [later] = await said();
    assert.equal((later?.payload as Record<string, unknown>)['reason'], undefined);

    await move(caller(), 'review');
    assert.equal((await service.getStory(caller(), id)).statusReason, undefined, 'answered');
    assert.equal(await move(approver(), 'ready'), 'ready');
    await assert.rejects(move(caller(), 'review'), no);
    await assert.rejects(move(caller(), 'writing'), invalid(/needs a reason/), 'it was approved');
    assert.equal(await move(caller(), 'writing', 'Wrong name'), 'writing');
    await assert.rejects(
      service.moveStory(caller(), id, { version: 1, to: 'review' }),
      conflict(/is at version/),
    );
    await assert.rejects(
      service.moveStory(caller('ch99'), id, { version, to: 'review' }),
      notFound,
    );
  });

  it('a story is one person’s, who can write it, and is found by them', async ({
    service,
    store,
    said,
  }) => {
    const dueAt = '2027-01-15T17:00:00.000Z';
    const mine = await service.createStory(caller(), {
      slug: 'MINE',
      assignee: REPORTER,
      assignedRole: 'reporter',
      dueAt,
    });
    assert.deepEqual(
      [mine.assignee, mine.assignedRole, mine.dueAt, mine.status],
      [REPORTER, 'reporter', dueAt, 'assigned'],
    );
    const [event] = await said();
    const payload = event?.payload as Record<string, unknown>;
    assert.equal(payload['assignee'], REPORTER);
    assert.equal(payload['slug'], 'MINE');
    assert.ok((payload['changed'] as string[]).includes('assignee'));
    const loose = await service.createStory(caller(), { slug: 'LOOSE' });
    const held = async (assignee: string) =>
      (await service.listStories(caller(), { assignee })).items.map((s) => s.slug);
    assert.deepEqual(await held(REPORTER), ['MINE']);

    // Someone who only reads, someone of another channel, nobody: one answer, naming no difference.
    for (const who of [READER, ELSEWHERE, ulid()]) {
      const refused = invalid(/no one here by that id writes news/);
      await assert.rejects(service.createStory(caller(), { slug: 'x', assignee: who }), refused);
      await assert.rejects(
        service.updateStory(caller(), loose.id, { version: 1, assignee: who }),
        refused,
      );
    }

    await service.updateStory(caller(), mine.id, { version: 1, assignee: OTHER });
    assert.deepEqual(await held(REPORTER), []);
    assert.deepEqual(await held(OTHER), ['MINE']);
    await service.updateStory(caller(), loose.id, { version: 1, assignee: REPORTER });

    const role = invalid(/needs an assignee/);
    await assert.rejects(service.createStory(caller(), { slug: 'x', assignedRole: 'r' }), role);
    await assert.rejects(
      service.updateStory(caller(), mine.id, { version: 2, assignee: null, assignedRole: 'r' }),
      role,
    );
    // Whoever has it may have lost the grant since: the rest of their story still changes.
    const row = await service.getStory(caller(), loose.id);
    await store.transaction(async (tx) => {
      assert.ok(await tx.putStory({ ...row, assignee: READER, version: 3 }, 2));
    });
    const changed = { version: 3, assignee: READER, title: 'Loose ends' };
    assert.equal((await service.updateStory(caller(), loose.id, changed)).title, 'Loose ends');

    const nobodys = await service.updateStory(caller(), mine.id, { version: 2, assignee: null });
    assert.ok(!('assignee' in nobodys) && !('assignedRole' in nobodys), 'the role goes with them');
    assert.equal(nobodys.dueAt, dueAt, 'when it is due does not');
    assert.deepEqual(await held(OTHER), []);
  });

  it('a rundown has a bound, and a slot belongs to its day', async ({ service, store }) => {
    const made = await service.createRundown(caller(), bulletin());
    await store.transaction(async (tx) => {
      const orderedStoryIds = Array.from({ length: 200 }, () => ulid());
      assert.ok(await tx.putRundown({ ...made, orderedStoryIds, version: 2 }, 1));
    });
    await assert.rejects(service.createStory(caller(), { slug: 'x' }, made.id), invalid(/200/));
    await assert.rejects(
      service.updateRundown(caller(), made.id, { version: 2, fields: { date: '2027-01-22' } }),
      invalid(/is not on 2027-01-22/),
    );
  });

  it('rows and what announces them commit together, or not at all', async ({ store, said }) => {
    const failing: NewsroomStore = {
      ...store,
      transaction: (fn) =>
        store.transaction((tx) =>
          fn({
            ...tx,
            putRundown: (r, v) => tx.putRundown(r, v),
            putStory: (s, v) => tx.putStory(s, v),
            enqueue: async (record) => {
              if (record.message.subject.endsWith('story.updated')) throw new Error('no room');
              await tx.enqueue(record);
            },
          } satisfies NewsroomTx),
        ),
    };
    const service = new NewsroomService({ store: failing, policyFor });
    const { id } = await service.createRundown(caller(), bulletin());
    await said();
    await assert.rejects(service.createStory(caller(), { slug: 'A' }, id), /no room/);
    assert.deepEqual((await service.getRundown(caller(), id)).orderedStoryIds, []);
    assert.deepEqual((await service.listStories(caller())).items, []);
    assert.deepEqual(await said(), []);
  });
}
