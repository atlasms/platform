// A behaviour suite every NewsroomStore must pass — node:sqlite in tests, Postgres in production.
//
// Driven through NewsroomService, because what has to hold on the store actually deployed are
// properties of the unit of work: a rundown's order and its stories' `rundownId` never disagree,
// of two people writing over one version one is told, and rows and their events commit together.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEnvelope,
  subjectFor,
  ulid,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import type { Message, OutboxStore } from '@atlas/messaging';
import { compile } from '@atlas/policy';
import { Conflict, Forbidden, NotFound, ValidationError } from '@atlas/service-kit';
import type { Rundown, RundownInput } from './rundown.ts';
import type { Caller } from './caller.ts';
import type { Paragraph } from './script.ts';
import { NewsroomService, type RundownView } from './service.ts';
import type { NewsroomStore, NewsroomTx } from './store.ts';
import type { TemplateInput } from './template.ts';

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

/** Someone of this channel, and nothing but what `permissions` say. */
const person = (userId: string, ...permissions: string[]): Caller => ({
  userId,
  channelId: CH,
  policy: compile({ subjectId: userId, permVersion: 1, rules: [{ id: 'r', permissions }] }),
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
    /** What was published live and is not kept. */
    live: Message[];
    /** Moves the service's clock on. */
    later: (ms: number) => void;
    /** Stories of these slugs at the end of a rundown, in that order. */
    fill: (rundownId: string | undefined, ...slugs: string[]) => Promise<string[]>;
    /** A rundown's order, having checked that its stories say the same. */
    order: (rundownId: string) => Promise<string[]>;
  }

  const it = (title: string, fn: (f: Fixture) => Promise<void>): void => {
    test(`${name}: ${title}`, async () => {
      const { store, outbox, cleanup } = await harness.make();
      const live: Message[] = [];
      let ahead = 0;
      const service = new NewsroomService({
        store,
        policyFor,
        publishLive: async (msg) => void live.push(msg),
        now: () => new Date(Date.now() + ahead),
      });
      try {
        await fn({
          service,
          store,
          live,
          later: (ms) => void (ahead += ms),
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
        const row = await store.rundown(id);
        assert.ok(row);
        assert.ok(await tx.putRundown({ ...row, state, version: version + 1 }, version));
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
    const { id } = await service.createRundown(caller(), bulletin());
    const made = await store.rundown(id);
    assert.ok(made);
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
      const page: { items: RundownView[]; nextCursor?: string } = await service.listRundowns(
        caller(),
        {
          date: DAY,
          limit: 2,
          ...(after !== undefined ? { after } : {}),
        },
      );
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
    const { id } = await service.createRundown(caller(), bulletin());
    const made = await store.rundown(id);
    assert.ok(made);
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

  // --- scripts (EP-38.3) -------------------------------------------------------------------------------

  /** Text of this many words. */
  const words = (n: number): string => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
  const read = (text: string) => ({ kind: 'read' as const, text });
  const current = (pattern: RegExp, text: string) => (err: unknown) => {
    conflict(pattern)(err);
    const details = (err as Conflict).details as { current: Paragraph };
    assert.equal(details.current.text, text, 'the answer carries what is there now');
    return true;
  };

  it('a script is its paragraphs in order, and its length is what is read and played', async ({
    service,
  }) => {
    const rundown = await service.createRundown(caller(), bulletin({ plannedSec: 100 }));
    const input = { slug: 'STRIKE', estDurationSec: 90 };
    const { id } = await service.createStory(caller(), input, rundown.id);
    const { scripts } = service;
    const empty = await scripts.get(caller(), id);
    assert.deepEqual([empty.version, empty.paragraphs, empty.readingSpeed], [0, [], 180]);
    assert.ok(!('durationSec' in empty), 'nothing to say is no length, not a length of zero');

    const note = await scripts.add(caller(), id, { kind: 'note', text: words(500) });
    assert.ok(!('durationSec' in note), 'a note is not read');
    assert.equal(
      (await service.getStory(caller(), id)).durationSec,
      90,
      'the estimate, until then',
    );
    const second = await scripts.add(caller(), id, read(words(90)), null);
    const mediaRef = { assetId: ulid(), inSec: 2.5, outSec: 14.9 };
    const clip = await scripts.add(caller(), id, { kind: 'clip', text: '', mediaRef }, second.id);
    const first = await scripts.add(caller(), id, read(words(45)), null);
    assert.deepEqual([second.durationSec, clip.durationSec, first.durationSec], [30, 12.4, 15]);

    const script = await scripts.get(caller(), id);
    assert.deepEqual(
      script.paragraphs.map((p) => p.id),
      [first.id, second.id, clip.id, note.id],
    );
    assert.deepEqual([script.version, script.durationSec], [4, 57.4]);
    assert.equal((await service.getStory(caller(), id)).durationSec, 57.4);
    assert.equal((await service.listStories(caller())).items[0]?.durationSec, 57.4);
    const { timing, stories } = await service.getRundown(caller(), rundown.id);
    assert.deepEqual([stories[0]?.durationSec, timing.totalSec], [57.4, 57.4]);
    assert.equal(timing.differenceSec, -42.6);

    // Slower presenters, and every script is longer at once.
    const speed = { level: 'channel', value: 90 };
    const admin = person('user-admin', 'config:admin');
    await service.settings.put(admin, 'readingSpeed', speed, undefined);
    assert.equal((await service.getStory(caller(), id)).durationSec, 102.4);
    assert.equal((await scripts.get(caller(), id)).readingSpeed, 90);
  });

  it('two people in two paragraphs both save; in one, the second is shown the other’s text', async ({
    service,
    said,
  }) => {
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const { scripts } = service;
    const a = await scripts.add(caller(), id, read('The port is closed.'));
    const b = await scripts.add(caller(), id, read('Ships are waiting.'));
    await said();
    const ana = person('ana', 'news:write');
    const ben = person('ben', 'news:write');
    const change = (text: string, version = 1) => ({ version, patch: { text } });
    await Promise.all([
      scripts.update(ana, id, a.id, change('The port is shut.')),
      scripts.update(ben, id, b.id, change('Forty ships are waiting.')),
    ]);
    const { paragraphs, version } = await scripts.get(caller(), id);
    assert.deepEqual(
      paragraphs.map((p) => [p.text, p.version, p.updatedBy]),
      [
        ['The port is shut.', 2, 'ana'],
        ['Forty ships are waiting.', 2, 'ben'],
      ],
    );
    assert.equal(version, 4);

    const shut = current(/changed meanwhile, by ana/, 'The port is shut.');
    await assert.rejects(scripts.update(ben, id, a.id, change('The port reopened.')), shut);
    await assert.rejects(scripts.remove(ben, id, a.id, 1), shut);
    assert.equal((await scripts.get(caller(), id)).version, 4, 'neither wrote anything');
    await scripts.update(ben, id, a.id, change('The port reopened.', 2));
    assert.equal((await service.getStory(caller(), id)).version, 1, 'the story did not move');

    // What is announced names the paragraph. What was written is the history's.
    const all = await said();
    const events = all.filter((e) => e.type === 'story.updated');
    assert.deepEqual(
      events.map((e) => {
        const p = e.payload as Record<string, unknown>;
        return [p['version'], p['changed'], p['scriptVersion']];
      }),
      [3, 4, 5].map((v) => [1, ['script'], v]),
    );
    assert.ok(!/port|ships/i.test(JSON.stringify(events)), 'no event carries the text');
    const audits = all.filter((e) => e.type === 'audit.recorded').map((e) => e.payload);
    assert.deepEqual(
      audits.map((p) => {
        const { entityType, entityId, revision, action } = p as Record<string, unknown>;
        return [entityType, entityId, revision, action];
      }),
      [3, 4, 5].map((v) => ['script', id, v, 'script.updated']),
    );
    assert.deepEqual((audits[2] as { delta: unknown }).delta, {
      [`paragraphs.${a.id}.text`]: { before: 'The port is shut.', after: 'The port reopened.' },
    });
  });

  it('paragraphs added at once are all there', async ({ service }) => {
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const texts = ['one', 'two', 'three', 'four'];
    await Promise.all(texts.map((t) => service.scripts.add(caller(), id, read(t), null)));
    const { paragraphs, version } = await service.scripts.get(caller(), id);
    assert.deepEqual(paragraphs.map((p) => p.text).sort(), [...texts].sort());
    assert.equal(version, 4);
  });

  it('a paragraph is moved without a word of it changing', async ({ service, said }) => {
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const { scripts } = service;
    const [a, b, c] = [
      await scripts.add(caller(), id, read('a')),
      await scripts.add(caller(), id, read('b')),
      await scripts.add(caller(), id, read('c')),
    ];
    const order = async () =>
      (await scripts.get(caller(), id)).paragraphs.map((p) => p.text).join('');
    const move = (one: Paragraph, afterId: string | null) =>
      scripts.update(caller(), id, one.id, { version: 1, patch: {}, afterId });
    await said();
    await move(a, b.id);
    assert.equal(await order(), 'bac');
    const [event, audit] = await said();
    assert.ok(!('paragraphIds' in (event?.payload as object)), 'no paragraph changed');
    assert.deepEqual((audit?.payload as { delta: unknown }).delta, {
      orderedParagraphIds: { before: [a.id, b.id, c.id], after: [b.id, a.id, c.id] },
    });
    assert.equal((await move(c, null)).version, 1, 'whoever is writing in it still saves');
    assert.equal(await order(), 'cba');
    await scripts.update(caller(), id, a.id, { version: 1, patch: { text: 'A' }, afterId: null });
    assert.equal(await order(), 'Acb');

    await said();
    await scripts.update(caller(), id, b.id, { version: 1, patch: { text: 'b' }, afterId: c.id });
    assert.deepEqual(await said(), [], 'the same again is not a change');
    await assert.rejects(move(b, b.id), invalid(/cannot follow itself/));
    await assert.rejects(move(b, ulid()), invalid(/not a paragraph of this script/));
  });

  it('what goes with a kind goes when the kind does', async ({ service }) => {
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const { scripts } = service;
    const presenterId = ulid();
    const mediaRef = { assetId: ulid(), inSec: 0, outSec: 8 };
    const { id: pid } = await scripts.add(caller(), id, { ...read('Hello'), presenterId });
    const change = (version: number, patch: object) =>
      scripts.update(caller(), id, pid, { version, patch });
    await assert.rejects(change(1, { mediaRef }), invalid(/only a clip has one/));
    const clip = await change(1, { kind: 'clip', mediaRef });
    assert.deepEqual([clip.presenterId, clip.mediaRef, clip.text], [undefined, mediaRef, 'Hello']);
    await assert.rejects(change(2, { presenterId }), invalid(/only a read paragraph/));
    assert.equal((await change(2, { text: 'Out on "shut"' })).durationSec, 8, 'and it is kept');
    const unchosen = await change(3, { mediaRef: null });
    assert.ok(!('mediaRef' in unchosen) && !('durationSec' in unchosen));
    await change(4, { mediaRef });
    const note = await change(5, { kind: 'note' });
    assert.ok(!('mediaRef' in note), 'the media went with the clip');
  });

  it('a Ready story’s script is what was read by whoever approved it, and closed', async ({
    service,
  }) => {
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const { scripts } = service;
    const p = await scripts.add(caller(), id, read('The port is closed.'));
    await service.moveStory(caller(), id, { version: 1, to: 'writing' });
    await service.moveStory(caller(), id, { version: 2, to: 'review' });
    const approve = (scriptVersion?: number) =>
      service.moveStory(approver(), id, {
        version: 3,
        to: 'ready',
        ...(scriptVersion !== undefined ? { scriptVersion } : {}),
      });
    await assert.rejects(approve(), invalid(/scriptVersion is required/));
    await scripts.update(caller(), id, p.id, { version: 1, patch: { text: 'The port is open.' } });
    await assert.rejects(approve(1), conflict(/was changed since you read it/));
    assert.equal((await approve(2)).status, 'ready');

    const closed = conflict(/is Ready and its script closed/);
    await assert.rejects(scripts.add(caller(), id, read('More.')), closed);
    await assert.rejects(
      scripts.update(caller(), id, p.id, { version: 2, patch: { text: 'x' } }),
      closed,
    );
    await assert.rejects(scripts.remove(caller(), id, p.id, 2), closed);
    assert.equal((await scripts.get(caller(), id)).paragraphs[0]?.text, 'The port is open.');
    await service.moveStory(caller(), id, { version: 4, to: 'writing', reason: 'A new figure' });
    await scripts.remove(caller(), id, p.id, 2);
    assert.deepEqual((await scripts.get(caller(), id)).paragraphs, []);
    assert.ok(
      !('durationSec' in (await service.getStory(caller(), id))),
      'nor does it still count',
    );
  });

  it('an approval and a save at once: never both', async ({ service, store }) => {
    for (const first of [true, false, true, false, true, false]) {
      const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
      // With and without a script to begin with: there is no row to hold until there is one.
      if (first) await service.scripts.add(caller(), id, read('one'));
      await service.moveStory(caller(), id, { version: 1, to: 'writing' });
      await service.moveStory(caller(), id, { version: 2, to: 'review' });
      const read1 = { version: 3, to: 'ready' as const, scriptVersion: first ? 1 : 0 };
      const [approved, saved] = await Promise.allSettled([
        service.moveStory(approver(), id, read1),
        service.scripts.add(caller(), id, read('two')),
      ]);
      assert.notEqual(approved.status, saved.status, 'one of them was told');
      const { status: now } = await service.getStory(caller(), id);
      const version = (await store.script(id))?.version ?? 0;
      assert.deepEqual(
        [now, version],
        approved.status === 'fulfilled'
          ? ['ready', read1.scriptVersion]
          : ['review', read1.scriptVersion + 1],
      );
    }
  });

  it('a row is held at the version it was read at, or not at all', async ({ service, store }) => {
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const held = () =>
      store.transaction(async (tx) => [
        await tx.holdStory(id, 1),
        await tx.holdStory(id, 2),
        await tx.holdScript(id, 0),
        await tx.holdScript(id, 1),
        await tx.holdScript(id, 2),
      ]);
    assert.deepEqual(await held(), [true, false, true, false, false]);
    await service.scripts.add(caller(), id, read('one'));
    assert.deepEqual(await held(), [true, false, false, true, false]);
  });

  it('a deleted story takes its script, which the history keeps', async ({
    service,
    store,
    said,
  }) => {
    const [id, other] = (await Promise.all(
      ['STRIKE', 'OTHER'].map(async (slug) => {
        const story = await service.createStory(caller(), { slug });
        await service.scripts.add(caller(), story.id, read(slug));
        return story.id;
      }),
    )) as [string, string];
    await service.scripts.add(caller(), id, { kind: 'note', text: 'Check the figure' });
    await said();
    await service.deleteStory(caller(), id, 1);
    assert.equal(await store.script(id), undefined);
    assert.deepEqual([...(await store.scriptSizes([id, other])).keys()], [other]);
    assert.equal((await store.scriptSizes([id])).size, 0);
    const last = (await said()).map((e) => e.payload as Record<string, unknown>);
    const script = last.find((p) => p['entityType'] === 'script');
    assert.deepEqual([script?.['action'], script?.['revision']], ['script.deleted', 3]);
    assert.match(JSON.stringify(script?.['delta']), /"before":"Check the figure"/);
    await assert.rejects(service.scripts.get(caller(), id), notFound);
  });

  it('a script has a bound', async ({ service, store }) => {
    const { id } = await service.createStory(caller(), { slug: 'LONG' });
    const row = (text: string): Paragraph => ({
      id: ulid(),
      storyId: id,
      channelId: CH,
      kind: 'note',
      text,
      version: 1,
      updatedBy: 'user-1',
      updatedAt: new Date().toISOString(),
    });
    const write = (paragraphs: Paragraph[], version: number) =>
      store.transaction(async (tx) => {
        const script = { storyId: id, channelId: CH, paragraphs, version };
        assert.ok(await tx.putScript(script, version === 1 ? undefined : version - 1));
        for (const p of paragraphs) assert.ok(await tx.putParagraph(p, undefined));
      });
    await write(
      Array.from({ length: 200 }, () => row('x')),
      1,
    );
    await assert.rejects(service.scripts.add(caller(), id, read('x')), invalid(/200 paragraphs/));
    await write(
      Array.from({ length: 5 }, () => row('x'.repeat(20_000))),
      2,
    );
    await assert.rejects(
      service.scripts.add(caller(), id, read('x')),
      invalid(/100000 characters/),
    );
    await service.scripts.add(caller(), id, read(''));
  });

  it('who is in a script is known while they say so', async ({ service, store, live, later }) => {
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const [ana, ben] = [person('ana', 'news:read'), person('ben', 'news:read')];
    const say = async (who: Caller, sessionId: string, more: object = {}) =>
      (await service.scripts.announce(who, id, { sessionId, leaving: false, ...more })).map((p) => [
        p.userId,
        p.sessionId,
        p.paragraphId,
      ]);
    const paragraphId = ulid();
    assert.deepEqual(await say(ana, 'window-1'), [['ana', 'window-1', undefined]]);
    await say(ana, 'window-2');
    // One person's session id is theirs: another's use of it is another session.
    assert.deepEqual(await say(ben, 'window-1', { paragraphId }), [
      ['ana', 'window-1', undefined],
      ['ana', 'window-2', undefined],
      ['ben', 'window-1', paragraphId],
    ]);
    assert.equal((await service.scripts.get(ana, id)).present.length, 3);
    assert.equal(live.length, 3);
    await say(ben, 'window-1', { paragraphId });
    assert.equal(live.length, 3, 'still there is not news');
    const moved = await say(ben, 'window-1');
    assert.deepEqual(moved[2], ['ben', 'window-1', undefined], 'out of the paragraph');
    assert.equal(live.length, 4, 'and that is news');
    const last = live.at(-1);
    assert.equal(last?.subject, 'live.ch12.story.presence');
    const { payload } = last?.body as Envelope<{ storyId: string; present: unknown[] }>;
    assert.deepEqual([payload.storyId, payload.present.length], [id, 3]);

    assert.equal((await say(ana, 'window-2', { leaving: true })).length, 2);
    later(30_000);
    assert.equal((await say(ben, 'window-1')).length, 2, 'ana missed one, and is still there');
    later(20_000);
    assert.equal((await say(ben, 'window-1')).length, 1, 'ana said nothing for 50 seconds');
    assert.equal((await store.present(id, '')).length, 1, 'and no row of it is kept');
    assert.equal((await service.scripts.get(ana, id)).present.length, 1);
  });

  it('another channel’s script is not there, and reading is not writing', async ({ service }) => {
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const { scripts } = service;
    const p = await scripts.add(caller(), id, read('one'));
    const rival = caller('ch99');
    const change = { version: 1, patch: { text: 'x' } };
    const here = { sessionId: 'window-1', leaving: false };
    await assert.rejects(scripts.get(rival, id), notFound);
    await assert.rejects(scripts.add(rival, id, read('x')), notFound);
    await assert.rejects(scripts.update(rival, id, p.id, change), notFound);
    await assert.rejects(scripts.remove(rival, id, p.id, 1), notFound);
    await assert.rejects(scripts.announce(rival, id, here), notFound);
    const reader = person('ana', 'news:read');
    await assert.rejects(scripts.add(reader, id, read('x')), forbidden);
    await assert.rejects(scripts.update(reader, id, p.id, change), forbidden);
    await assert.rejects(scripts.remove(reader, id, p.id, 1), forbidden);
    const nobody = person('eve', 'schedule:read');
    await assert.rejects(scripts.get(nobody, id), forbidden);
    await assert.rejects(scripts.announce(nobody, id, here), forbidden);
    // A paragraph of one story is not reached through another.
    const other = await service.createStory(caller(), { slug: 'OTHER' });
    await assert.rejects(scripts.update(caller(), other.id, p.id, change), notFound);
  });

  it('the reading speed is the channel’s, and its changes are recorded', async ({
    service,
    said,
  }) => {
    const admin = person('user-admin', 'config:admin');
    const put = (who: Caller, value: unknown, version?: number) =>
      service.settings.put(who, 'readingSpeed', { level: 'channel', value }, version);
    const set = await put(admin, 150);
    assert.deepEqual([set.resolved.value, set.levels.channel?.version], [150, 1]);
    assert.deepEqual(
      (await said()).map((e) => e.type),
      ['audit.recorded', 'config.changed'],
    );
    await assert.rejects(put(admin, 160), conflict());
    await assert.rejects(put(admin, 20, 1), invalid());
    await assert.rejects(put(caller(), 160, 1), forbidden);
    await assert.rejects(service.settings.view(caller()), forbidden);
    assert.equal(await service.settings.readingSpeed('ch99'), 180, 'another channel keeps its own');
    await service.settings.reset(admin, 'readingSpeed', 'channel', 1);
    assert.equal(await service.settings.readingSpeed(CH), 180);
  });

  // --- clips (EP-38.4) ---------------------------------------------------------------------------------

  /** What each of MAM's events says besides the asset, whoever reads it. */
  const ALWAYS: Readonly<Record<string, object>> = {
    'asset.approved': { approver: 'user-9' },
    'asset.rejected': { reason: 'Soft', rejectedBy: 'user-9' },
    'asset.expired': { expiredAt: '2027-01-10T00:00:00.000Z' },
    'asset.deleted': { reason: 'manual' },
  };
  /** What MAM says of an asset, at a time of our choosing. */
  const mamSays = (
    type: string,
    assetId: string,
    fields: object = {},
    { at, channelId = CH }: { at?: string; channelId?: string } = {},
  ): Message => {
    const envelope = buildEnvelope({
      type,
      channelId,
      payload: { assetId, ...ALWAYS[type], ...fields },
      actor: { kind: 'service', id: 'mam' },
    });
    const body = at === undefined ? envelope : { ...envelope, occurredAt: at };
    return { id: envelope.messageId, subject: subjectFor(channelId, type), body };
  };
  const core = (durationSec?: number) => ({
    core: { title: 'Port', fileType: 'mp4', ...(durationSec !== undefined ? { durationSec } : {}) },
  });
  const clipOf = (assetId: string, outSec = 10) => ({
    kind: 'clip' as const,
    text: '',
    mediaRef: { assetId, inSec: 0, outSec },
  });

  it('a clip can air while MAM says so, and its script says why when not', async ({
    service,
    store,
  }) => {
    const { clips, scripts } = service;
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const assetId = ulid();
    const { id: paragraphId } = await scripts.add(caller(), id, clipOf(assetId));
    const issues = async () => {
      const script = await scripts.get(caller(), id);
      const story = await service.getStory(caller(), id);
      assert.deepEqual(script.issues, story.issues ?? [], 'the story and its script say the same');
      return script.issues.map(({ paragraphId: about, ...rest }) => {
        assert.equal(about, paragraphId);
        return rest;
      });
    };
    assert.deepEqual(await issues(), [{ kind: 'not-approved', assetId }], 'nobody has heard of it');
    assert.equal(await clips.apply(mamSays('asset.created', assetId, core(12))), 'applied');
    assert.deepEqual(await issues(), [{ kind: 'not-approved', assetId }]);
    await clips.apply(mamSays('asset.approved', assetId));
    assert.deepEqual(await issues(), []);
    assert.ok(!('issues' in (await service.getStory(caller(), id))), 'nothing to say');

    await clips.apply(mamSays('asset.rejected', assetId));
    assert.deepEqual(await issues(), [{ kind: 'rejected', assetId }]);
    await clips.apply(mamSays('asset.approved', assetId));
    await clips.apply(mamSays('asset.expired', assetId));
    assert.deepEqual(await issues(), [{ kind: 'expired', assetId }]);
    await clips.apply(mamSays('asset.deleted', assetId));
    assert.deepEqual(await issues(), [{ kind: 'deleted', assetId }]);

    assert.equal(await clips.apply(mamSays('asset.ready', assetId)), 'ignored');
    const named = { changedFields: ['title'], source: 'user' };
    assert.equal(await clips.apply(mamSays('asset.updated', assetId, named)), 'unchanged');
    assert.equal((await store.media([assetId, ulid()])).length, 1);
  });

  it('a clip that runs past its media is found, when its length is known', async ({ service }) => {
    const { clips, scripts } = service;
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const assetId = ulid();
    await scripts.add(caller(), id, clipOf(assetId, 30.4));
    const kinds = async () =>
      (await scripts.get(caller(), id)).issues.map((i) => [i.kind, i.durationSec]);
    await clips.apply(mamSays('asset.created', assetId, core()));
    await clips.apply(mamSays('asset.approved', assetId));
    assert.deepEqual(await kinds(), [], 'no length known is no issue');
    const measured = (durationSec: number | null) =>
      mamSays('asset.updated', assetId, {
        changedFields: ['durationSec'],
        source: 'technical',
        durationSec,
      });
    await clips.apply(measured(30));
    assert.deepEqual(await kinds(), [], 'a few frames past is the proxy’s');
    await clips.apply(measured(20));
    assert.deepEqual(await kinds(), [['too-long', 20]]);
    await clips.apply(measured(null));
    assert.deepEqual(await kinds(), []);
  });

  it('in a rundown a clip has to stay approved until the slot ends', async ({ service, later }) => {
    const { clips, scripts } = service;
    const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const rundown = await service.createRundown(
      caller(),
      bulletin({ date: soon(60).slice(0, 10), slotStart: soon(60), plannedSec: 1800 }),
    );
    const [inside, loose] = [
      await service.createStory(caller(), { slug: 'IN' }, rundown.id),
      await service.createStory(caller(), { slug: 'LOOSE' }),
    ];
    const assetId = ulid();
    const expiresAt = soon(75);
    await clips.apply(mamSays('asset.approved', assetId, { expiresAt }));
    for (const s of [inside, loose]) await scripts.add(caller(), s.id, clipOf(assetId));
    const found = async (id: string) =>
      (await service.getStory(caller(), id)).issues?.map((i) => [i.kind, i.expiresAt]);
    assert.deepEqual(await found(inside.id), [['expires', expiresAt]], 'halfway through the slot');
    assert.equal(await found(loose.id), undefined, 'in no rundown there is no slot to outlast');
    const { stories } = await service.getRundown(caller(), rundown.id);
    assert.deepEqual(
      stories[0]?.issues?.map((i) => i.kind),
      ['expires'],
    );
    const listed = await service.listStories(caller());
    assert.deepEqual(
      listed.items.map((s) => [s.slug, s.issues?.length]),
      [
        ['LOOSE', undefined],
        ['IN', 1],
      ],
    );

    const extended = { changedFields: ['expiresAt'], source: 'user', expiresAt: soon(90) };
    await clips.apply(mamSays('asset.updated', assetId, extended));
    assert.equal(await found(inside.id), undefined, 'until the very end is long enough');
    later(91 * 60_000);
    // MAM has not said it lapsed; the time it gave has passed.
    assert.deepEqual((await found(loose.id))?.[0]?.[0], 'expired');
    const forever = { changedFields: ['expiresAt'], source: 'user', expiresAt: null };
    await clips.apply(mamSays('asset.updated', assetId, forever));
    assert.equal(await found(loose.id), undefined);
  });

  it('issues are in script order, and a clip with nothing chosen is one', async ({ service }) => {
    const { scripts } = service;
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    const second = await scripts.add(caller(), id, clipOf(ulid()));
    await scripts.add(caller(), id, read('Between them'), null);
    const first = await scripts.add(caller(), id, { kind: 'clip', text: '' }, null);
    assert.deepEqual(
      (await scripts.get(caller(), id)).issues.map((i) => [i.paragraphId, i.kind]),
      [
        [first.id, 'no-media'],
        [second.id, 'not-approved'],
      ],
    );
    await scripts.update(caller(), id, second.id, { version: 1, patch: {}, afterId: null });
    assert.deepEqual(
      (await service.getStory(caller(), id)).issues?.map((i) => i.paragraphId),
      [second.id, first.id],
    );
  });

  it('what MAM said last stands, in whatever order it arrives', async ({ service, store }) => {
    const { clips } = service;
    const assetId = ulid();
    const at = (minute: number) => ({
      at: `2027-01-10T10:${String(minute).padStart(2, '0')}:00.000Z`,
    });
    const state = async () => {
      const [m] = await store.media([assetId]);
      return [m?.verdict, m?.expiresAt, m?.durationSec];
    };
    const expiry = (expiresAt: string | null) => ({
      changedFields: ['expiresAt'],
      source: 'user',
      expiresAt,
    });
    const later1 = '2027-03-01T00:00:00.000Z';
    await clips.apply(mamSays('asset.updated', assetId, expiry(later1), at(5)));
    assert.deepEqual(await state(), ['unknown', later1, undefined]);
    // The approval is from before that edit: its verdict is news, and its expiry is not.
    const approved = mamSays('asset.approved', assetId, { expiresAt: '2027-02-01T00:00:00.000Z' }, at(3)); // prettier-ignore
    assert.equal(await clips.apply(approved), 'applied');
    assert.deepEqual(await state(), ['approved', later1, undefined]);
    assert.equal(await clips.apply(approved), 'duplicate');
    const old = mamSays('asset.rejected', assetId, {}, at(1));
    assert.equal(await clips.apply(old), 'unchanged');
    assert.deepEqual(await state(), ['approved', later1, undefined]);
    await clips.apply(mamSays('asset.approved', assetId, {}, at(7)));
    assert.deepEqual(await state(), ['approved', undefined, undefined], 'for good, this time');
    await clips.apply(mamSays('asset.rejected', assetId, {}, at(7)));
    assert.equal((await state())[0], 'rejected', 'of two at one moment, the one delivered later');
  });

  it('two events of one new asset at once both land, and another channel’s does not', async ({
    service,
    store,
  }) => {
    const { clips } = service;
    const assetId = ulid();
    // As the broker does: what fails is delivered again.
    const deliver = (msg: Message) => clips.apply(msg).catch(() => clips.apply(msg));
    await Promise.all([
      deliver(mamSays('asset.created', assetId, core(12))),
      deliver(mamSays('asset.approved', assetId)),
    ]);
    const [state] = await store.media([assetId]);
    assert.deepEqual([state?.verdict, state?.durationSec], ['approved', 12]);
    // Two replicas that both found nothing: the second is told, and reads the first's.
    const unheard = { assetId, channelId: CH, verdict: 'unknown' as const, asOf: {} };
    assert.equal(await store.transaction((tx) => tx.putMedia(unheard, false)), false);

    const theirs = mamSays('asset.rejected', assetId, {}, { channelId: 'ch99' });
    await assert.rejects(clips.apply(theirs), conflict());
    await assert.rejects(clips.apply(theirs), conflict(), 'and it is not marked as seen');
    assert.equal((await store.media([assetId]))[0]?.verdict, 'approved');
    // Approved there is not approved here.
    const foreign = ulid();
    await clips.apply(mamSays('asset.approved', foreign, {}, { channelId: 'ch99' }));
    assert.deepEqual(
      (await store.media([foreign])).map((m) => m.channelId),
      ['ch99'],
    );
    const { id } = await service.createStory(caller(), { slug: 'STRIKE' });
    await service.scripts.add(caller(), id, clipOf(foreign));
    const { issues } = await service.scripts.get(caller(), id);
    assert.deepEqual(
      issues.map((i) => i.kind),
      ['not-approved'],
    );
  });

  it('what is not MAM’s word is refused, not skipped', async ({ service }) => {
    const { clips } = service;
    const good = mamSays('asset.approved', ulid());
    await assert.rejects(
      clips.apply({ ...good, body: { assetId: 'x' } }),
      invalid(/on atlas.ch12/),
    );
    await assert.rejects(clips.apply(mamSays('asset.approved', 'x')), invalid(/assetId/));
  });

  // --- wires (EP-38.5) ---------------------------------------------------------------------------------

  const FEED = ulid();
  /** What a feed announces, at a time of our choosing. */
  const feedSays = (
    fields: object,
    {
      wireId = ulid(),
      feedId = FEED,
      receivedAt = '2027-01-10T10:00:00.000Z',
      channelId = CH,
      ...over
    }: { wireId?: string; feedId?: string; receivedAt?: string; channelId?: string; targetType?: string } = {}, // prettier-ignore
  ): Message & { wireId: string } => {
    const envelope = buildEnvelope({
      type: 'feed.item.received',
      channelId,
      payload: {
        feedId,
        feedName: 'Agency',
        itemId: `key-${wireId}`,
        targetType: 'wire',
        mappedWireId: wireId,
        fields,
        receivedAt,
        ...over,
      },
      actor: { kind: 'service', id: 'integration' },
      correlationId: ulid(),
    });
    const subject = subjectFor(channelId, 'feed.item.received');
    return { id: envelope.messageId, subject, body: envelope, wireId };
  };
  const at = (minute: number) => `2027-01-10T09:${String(minute).padStart(2, '0')}:00.000Z`;

  it('an item of a feed is kept as it came, once, and announced without its text', async ({
    service,
    store,
    said,
  }) => {
    const { wires } = service;
    const msg = feedSays({
      headline: 'Port strike enters second week',
      body: '  Workers at the port voted.  \n\n\n\tTalks   resume\non Monday.\n',
      itemId: 'urn:1',
      publishedAt: '2027-01-10T10:30:00+01:00',
      embargoUntil: '2027-01-10T12:00:00Z',
      urgency: 3,
      language: 'en-GB',
    });
    assert.equal(await wires.take(msg), 'kept');
    const wire = await wires.get(caller(), msg.wireId);
    assert.deepEqual(wire, {
      id: msg.wireId,
      channelId: CH,
      source: FEED,
      sourceName: 'Agency',
      itemId: 'urn:1',
      receivedAt: '2027-01-10T10:00:00.000Z',
      publishedAt: '2027-01-10T09:30:00.000Z',
      headline: 'Port strike enters second week',
      body: 'Workers at the port voted.\n\nTalks resume\non Monday.',
      language: 'en-GB',
      urgency: 3,
      embargoUntil: '2027-01-10T12:00:00.000Z',
      version: 1,
    });

    const [event, audit, ...rest] = await said();
    assert.equal(rest.length, 0);
    const cause = msg.body as Envelope;
    for (const e of [event, audit]) {
      assert.deepEqual(e?.actor, { kind: 'service', id: 'newsroom' });
      assert.deepEqual([e?.correlationId, e?.causationId], [cause.correlationId, cause.messageId]);
    }
    assert.equal(event?.type, 'wire.received');
    assert.deepEqual(event?.payload, {
      wireId: msg.wireId,
      source: FEED,
      sourceName: 'Agency',
      itemId: 'urn:1',
      headline: wire.headline,
      urgency: 3,
      embargoUntil: wire.embargoUntil,
      at: wire.receivedAt,
    });
    const record = audit?.payload as Record<string, unknown>;
    assert.deepEqual(
      [record['entityType'], record['entityId'], record['action'], record['revision']],
      ['wire', msg.wireId, 'wire.created', 1],
    );
    const fields = Object.keys(record['delta'] as object);
    assert.ok(fields.includes('headline') && !fields.includes('body'));

    assert.equal(await wires.take(msg), 'duplicate');
    assert.equal(await store.transaction((tx) => tx.markSeen(msg.id)), false, 'marked as seen');
    // The same item in another message: an earlier delivery of it is already here.
    const again = feedSays({ headline: 'Another' }, { wireId: msg.wireId });
    assert.equal(await wires.take(again), 'duplicate');
    assert.equal((await wires.get(caller(), msg.wireId)).headline, wire.headline);
    assert.deepEqual(await said(), []);
  });

  it('a headline is enough, and what is not for a wire is passed over', async ({
    service,
    said,
  }) => {
    const { wires } = service;
    const flash = feedSays({ headline: 'FLASH:\n port reopens', body: ' \n ' });
    assert.equal(await wires.take(flash), 'kept');
    const wire = await wires.get(caller(), flash.wireId);
    assert.deepEqual([wire.headline, 'body' in wire], ['FLASH: port reopens', false]);
    await said();
    const asset = feedSays({ title: 'A film' }, { targetType: 'asset' });
    assert.equal(await wires.take(asset), 'ignored');
    assert.equal(await wires.take(mamSays('asset.approved', ulid())), 'ignored');
    const { mappedWireId: _none, ...payload } = (flash.body as Envelope<Record<string, unknown>>)
      .payload;
    void _none;
    const nameless = { ...flash, id: ulid(), body: { ...(flash.body as Envelope), payload } };
    await assert.rejects(wires.take(nameless), invalid(/mappedWireId/));
    await assert.rejects(wires.take({ ...flash, body: {} }), invalid(/on atlas.ch12/));
    assert.deepEqual(await said(), []);
  });

  it('an item that cannot be kept is refused once, with everything wrong with it', async ({
    service,
    said,
  }) => {
    const { wires } = service;
    const bad = feedSays({ headline: ' ', urgency: 12, title: 'x', embargoUntil: 'tomorrow' });
    assert.equal(await wires.take(bad), 'refused');
    await assert.rejects(wires.get(caller(), bad.wireId), notFound);
    const [refusal, ...rest] = await said();
    assert.equal(rest.length, 0);
    assert.equal(refusal?.type, 'feed.item.rejected');
    const { problems, ...payload } = refusal?.payload as { problems: string[] };
    assert.deepEqual(payload, { feedId: FEED, itemId: `key-${bad.wireId}` });
    for (const field of [/title/, /headline/]) assert.match(problems.join(), field);
    const long = feedSays({ headline: 'H', body: 'x'.repeat(100_001), urgency: 12, embargoUntil: 'x' }); // prettier-ignore
    assert.equal(await wires.take(long), 'refused');
    const [second] = await said();
    const all = (second?.payload as { problems: string[] }).problems.map((p) => p.split(' ')[0]);
    assert.deepEqual(all, ['body', 'urgency', 'embargoUntil'], 'all of it at once');
    assert.equal(await wires.take(bad), 'duplicate');
    assert.deepEqual(await said(), []);
  });

  it('wires are found newest first, by feed, by text and by use, a page at a time', async ({
    service,
  }) => {
    const { wires } = service;
    const other = ulid();
    const taken = async (fields: object, over: Parameters<typeof feedSays>[1] = {}) => {
      const msg = feedSays(fields, over);
      assert.equal(await wires.take(msg), 'kept');
      return msg.wireId;
    };
    // Announced in the order the feed had them, which says nothing about when they are from.
    const b = await taken({ headline: 'B', publishedAt: at(20) });
    const a = await taken({ headline: 'A', body: 'STÖRUNG im Hafen', publishedAt: at(10) });
    const d = await taken({ headline: 'D', publishedAt: '2027-02-01T00:00:00Z' });
    const c = await taken({ headline: 'C 100% störung', publishedAt: at(30) }, { feedId: other });
    const e = await taken({ headline: 'E' }, { receivedAt: '2027-01-10T11:00:00.000Z' });
    await taken({ headline: 'Elsewhere' }, { channelId: 'ch99' });
    const ids = async (query: Parameters<typeof wires.list>[1]) =>
      (await wires.list(caller(), query)).items.map((w) => w.id);
    assert.deepEqual(await ids({}), [e, d, c, b, a], 'one from the future is from when it came');
    assert.deepEqual(await ids({ source: other }), [c]);
    assert.deepEqual(await ids({ q: 'Störung' }), [c, a]);
    assert.deepEqual(await ids({ q: '100%' }), [c]);
    assert.deepEqual(await ids({ q: '_' }), []);

    const pages: string[][] = [];
    for (let after: string | undefined; ;) {
      const page = await wires.list(caller(), { limit: 2, ...(after ? { after } : {}) });
      pages.push(page.items.map((w) => w.id));
      after = page.nextCursor;
      if (after === undefined) break;
    }
    assert.deepEqual(pages, [[e, d], [c, b], [a]]);
    await assert.rejects(wires.list(caller(), { after: 'x' }), invalid(/nextCursor/));

    const story = await service.promoteWire(caller(), b, {});
    assert.deepEqual(await ids({ unused: true }), [e, d, c, a]);
    assert.equal((await wires.get(caller(), b)).usedInStoryId, story.id);
  });

  it('a corrected item is another, and the ones before it name the latest', async ({ service }) => {
    const { wires } = service;
    const version = async (itemId: string, publishedAt: string, over = {}) => {
      const msg = feedSays({ headline: publishedAt, itemId, publishedAt }, over);
      await wires.take(msg);
      return msg.wireId;
    };
    const third = await version('urn:1', at(30));
    const first = await version('urn:1', at(10));
    const second = await version('urn:1', at(20));
    const newer = async (id: string) => (await wires.get(caller(), id)).newerId;
    assert.deepEqual([await newer(first), await newer(second)], [third, third]);
    assert.ok(!('newerId' in (await wires.get(caller(), third))));
    // The same id from another agency, or in another channel, is another item.
    await version('urn:1', at(40), { feedId: ulid() });
    await version('urn:1', at(50), { channelId: 'ch99' });
    await version('urn:2', at(55));
    assert.equal(await newer(third), undefined);
    const listed = (await wires.list(caller(), { source: FEED })).items;
    assert.deepEqual(
      listed.map((w) => w.newerId),
      [undefined, undefined, third, third],
    );
    // Two without an id of their own are not versions of anything.
    const [x, y] = [feedSays({ headline: 'x' }), feedSays({ headline: 'y' })];
    for (const msg of [x, y]) await wires.take(msg);
    assert.deepEqual([await newer(x.wireId), await newer(y.wireId)], [undefined, undefined]);
    // Used, it keeps its text and not what was worked out of it.
    await service.promoteWire(caller(), first, {});
    await wires.take(feedSays({ headline: 'z', itemId: 'urn:1', publishedAt: at(59) }));
    assert.notEqual(await newer(first), third);
  });

  it('a story is made from an item: its slug, its text, its embargo and its place', async ({
    service,
    said,
    fill,
    order,
  }) => {
    const msg = feedSays({
      headline: 'Port strike enters second week',
      body: 'Workers voted.\n\nTalks resume\non Monday.',
      embargoUntil: '2027-01-10T12:00:00Z',
    });
    await service.wires.take(msg);
    const rundown = await service.createRundown(caller(), bulletin());
    const [lead] = await fill(rundown.id, 'LEAD');
    await said();
    const who = caller();
    const story = await service.promoteWire(who, msg.wireId, { rundownId: rundown.id });
    const { durationSec, createdAt, updatedAt, ...row } = story;
    assert.ok(durationSec !== undefined && createdAt === updatedAt);
    assert.deepEqual(row, {
      id: story.id,
      channelId: CH,
      rundownId: rundown.id,
      slug: 'Port strike enters second week',
      title: 'Port strike enters second week',
      embargoUntil: '2027-01-10T12:00:00.000Z',
      wireId: msg.wireId,
      status: 'assigned',
      version: 1,
      createdBy: 'user-1',
    });
    assert.deepEqual(await service.getStory(who, story.id), story);
    assert.deepEqual(await order(rundown.id), [lead, story.id]);
    const { paragraphs, version } = await service.scripts.get(who, story.id);
    assert.deepEqual(
      [version, ...paragraphs.map((p) => [p.kind, p.text, p.version, p.updatedBy])],
      [
        1,
        ['read', 'Workers voted.', 1, 'user-1'],
        ['read', 'Talks resume\non Monday.', 1, 'user-1'],
      ],
    );
    const events = await said();
    assert.deepEqual(
      events.map((e) => [e.type, (e.payload as Record<string, unknown>)['action']]),
      [
        ['rundown.updated', undefined],
        ['audit.recorded', 'rundown.updated'],
        ['story.updated', undefined],
        ['audit.recorded', 'story.created'],
        ['story.updated', undefined],
        ['audit.recorded', 'script.created'],
        ['audit.recorded', 'wire.updated'],
      ],
    );
    assert.equal((events[2]?.payload as Record<string, unknown>)['wireId'], msg.wireId);
    const used = (events[6]?.payload as { delta: object; revision: number }) ?? {};
    assert.deepEqual([used.revision, used.delta], [2, { usedInStoryId: { after: story.id } }]);

    // It is written from here like any other.
    const [p] = paragraphs;
    await service.scripts.update(who, story.id, p!.id, { version: 1, patch: { text: 'They voted.' } }); // prettier-ignore
    const freed = await service.updateStory(who, story.id, { version: 1, embargoUntil: null });
    assert.ok(!('embargoUntil' in freed) && freed.wireId === msg.wireId);
  });

  it('one item makes one story, until that is deleted', async ({ service, store, said }) => {
    const msg = feedSays({ headline: 'Port strike' });
    await service.wires.take(msg);
    const both = await Promise.allSettled([
      service.promoteWire(caller(), msg.wireId, { slug: 'ONE' }),
      service.promoteWire(caller(), msg.wireId, { slug: 'TWO' }),
    ]);
    const made = both.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const [refusal] = both.flatMap((r) => (r.status === 'rejected' ? [r.reason as Conflict] : []));
    assert.equal(made.length, 1);
    const [story] = made;
    conflict(/already made/)(refusal);
    assert.deepEqual(refusal?.details, { storyId: story?.id });
    assert.equal((await service.listStories(caller())).items.length, 1, 'and no half of a second');
    assert.equal((await service.scripts.get(caller(), story!.id)).version, 0, 'nothing to read');

    // However close together the two are: it is written over the version that was read.
    const { wire } = (await store.wire(msg.wireId))!;
    assert.equal(wire.version, 2);
    assert.equal(await store.transaction((tx) => tx.putWire({ ...wire, version: 2 }, 1)), false);

    await said();
    await service.deleteStory(caller(), story!.id, 1);
    assert.ok(!('usedInStoryId' in (await service.wires.get(caller(), msg.wireId))));
    const gone = (await said()).map((e) => e.payload as Record<string, unknown>);
    assert.ok(gone.some((p) => p['deleted'] === true && p['wireId'] === msg.wireId));
    const next = await service.promoteWire(caller(), msg.wireId, {});
    assert.equal((await service.wires.get(caller(), msg.wireId)).usedInStoryId, next.id);
  });

  it('an item is its channel’s, read by who reads the news and used by who writes it', async ({
    service,
  }) => {
    const msg = feedSays({ headline: 'Port strike' });
    await service.wires.take(msg);
    await assert.rejects(service.wires.get(caller('ch99'), msg.wireId), notFound);
    await assert.rejects(service.promoteWire(caller('ch99'), msg.wireId, {}), notFound);
    assert.deepEqual((await service.wires.list(caller('ch99'))).items, []);
    const reader = person('reader', 'news:read');
    assert.equal((await service.wires.get(reader, msg.wireId)).headline, 'Port strike');
    await assert.rejects(service.promoteWire(reader, msg.wireId, {}), forbidden);
    const stranger = person('stranger', 'feed:read');
    await assert.rejects(service.wires.get(stranger, msg.wireId), forbidden);
    await assert.rejects(service.wires.list(stranger), forbidden);
    // A rundown of elsewhere is not one to put it in, and then there is no story either.
    const theirs = await service.createRundown(caller('ch99'), bulletin());
    await assert.rejects(
      service.promoteWire(caller(), msg.wireId, { rundownId: theirs.id }),
      notFound,
    );
    assert.ok(!('usedInStoryId' in (await service.wires.get(caller(), msg.wireId))));
  });

  it('any item fits in a script, however long or many its paragraphs', async ({ service }) => {
    const promoted = async (fields: object) => {
      const msg = feedSays({ headline: 'H', ...fields });
      assert.equal(await service.wires.take(msg), 'kept');
      const story = await service.promoteWire(caller(), msg.wireId, {});
      return { story, script: await service.scripts.get(caller(), story.id) };
    };
    const many = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join('\n\n');
    const { script } = await promoted({ body: many });
    assert.ok(script.paragraphs.length <= 200);
    assert.equal(script.paragraphs.map((p) => p.text).join('\n\n'), many, 'nothing is lost');
    const long = `x${'😀'.repeat(49_999)}`;
    const { script: one } = await promoted({ body: long });
    assert.ok(one.paragraphs.every((p) => p.text.length <= 20_000));
    assert.equal(one.paragraphs.map((p) => p.text).join(''), long, 'here either');
    assert.ok(
      one.paragraphs.every((p) => !/\p{Surrogate}/u.test(p.text)),
      'no character is halved',
    );
    const headline = `So ${'words '.repeat(80)}end`;
    const { story } = await promoted({ headline });
    assert.ok(story.slug.length <= 120 && story.slug.endsWith(' words…'));
    assert.ok(story.title!.length <= 300 && story.title!.endsWith(' words…'));
  });

  // --- the hand-off (EP-38.6) --------------------------------------------------------------------------

  /** Who hands a bulletin over, and may do nothing else with it. */
  const producer = (): Caller => person('user-producer', 'news:read', 'news:send');
  const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

  /** What Scheduling says: of a rundown, or of a schedule. */
  const schedulingSays = (type: string, payload: object, channelId = CH): Message => {
    const envelope = buildEnvelope({
      type,
      channelId,
      payload,
      actor: { kind: 'service', id: 'scheduling' },
      correlationId: ulid(),
    });
    return { id: envelope.messageId, subject: subjectFor(channelId, type), body: envelope };
  };

  /**
   * A bulletin in an hour, half an hour long: each story with its script, approved, and all of its
   * clips of one approved asset.
   */
  async function readyBulletin(
    { service }: Pick<Fixture, 'service'>,
    ...scripts: (Parameters<NewsroomService['scripts']['add']>[2][] | number)[]
  ) {
    const start = soon(60);
    const rundown = await service.createRundown(
      caller(),
      bulletin({ date: start.slice(0, 10), slotStart: start, plannedSec: 1800 }),
    );
    const ids: string[] = [];
    for (const [i, paragraphs] of scripts.entries()) {
      const { id } = await service.createStory(
        caller(),
        {
          slug: `S${i}`,
          ...(typeof paragraphs === 'number' ? { estDurationSec: paragraphs } : {}),
        },
        rundown.id,
      );
      for (const p of typeof paragraphs === 'number' ? [] : paragraphs) {
        await service.scripts.add(caller(), id, p);
        const { assetId } = p.mediaRef ?? {};
        if (assetId) await service.clips.apply(mamSays('asset.approved', assetId));
      }
      await toReady(service, id);
      ids.push(id);
    }
    return { id: rundown.id, start, end: soonAfter(start, 1800), ids };
  }
  const soonAfter = (iso: string, sec: number) =>
    new Date(Date.parse(iso) + sec * 1000).toISOString();
  async function toReady(service: NewsroomService, id: string): Promise<void> {
    for (const to of ['writing', 'review', 'ready'] as const) {
      const { version, status: now } = await service.getStory(caller(), id);
      if (to === 'writing' && now === 'writing') continue;
      const scriptVersion = (await service.scripts.get(caller(), id)).version;
      const by = to === 'ready' ? approver() : caller();
      await service.moveStory(by, id, {
        version,
        to,
        ...(to === 'ready' ? { scriptVersion } : {}),
      });
    }
  }
  const send = async (service: NewsroomService, id: string) =>
    await service.handOffRundown(
      producer(),
      id,
      (await service.getRundown(producer(), id)).version,
    );
  /** Scheduling has put it into schedule `scheduleId`, which is then at `scheduleVersion`. */
  const placedIn = (
    scheduleId: string,
    scheduleVersion: number,
    b: { id: string; start: string; end: string },
    rundownVersion: number,
  ): Message =>
    schedulingSays('rundown.placed', {
      rundownId: b.id,
      rundownVersion,
      scheduleId,
      scheduleVersion,
      start: b.start,
      end: b.end,
      at: soon(0),
    });
  const scheduleWith = (
    scheduleId: string,
    version: number,
    ...liveItems: { itemId: string; start: string; end: string }[]
  ): Message => schedulingSays('schedule.updated', { scheduleId, version, liveItems });

  it('a bulletin is handed over with its clips, each at the time it comes', async (f) => {
    const { service, said } = f;
    const [x, y] = [ulid(), ulid()];
    // 180 words a minute: 9 words are 3 seconds.
    const nine = read('one two three four five six seven eight nine');
    const part = (assetId: string, inSec: number, outSec: number) => ({
      ...clipOf(assetId),
      mediaRef: { assetId, inSec, outSec },
    });
    const b = await readyBulletin(
      f,
      [nine, part(x, 2, 12.5), { kind: 'note', text: 'not timed at all' }, nine],
      90,
      [part(y, 0, 20)],
    );
    // Once its script says something, what a story was thought to take does not count.
    const first = await service.getStory(caller(), b.ids[0]!);
    await service.updateStory(caller(), first.id, { version: first.version, estDurationSec: 600 });
    await said();
    const { version } = await service.getRundown(producer(), b.id);
    const c = producer();
    const handed = await service.handOffRundown(c, b.id, version);
    assert.equal(handed.state, 'ready');
    const { at: when, ...handoff } = handed.handoff!;
    assert.deepEqual(handoff, {
      state: 'sent',
      rundownVersion: version + 1,
      by: 'user-producer',
      changed: false,
    });
    assert.ok(Math.abs(Date.parse(when) - Date.now()) < 10_000);

    const events = await said();
    assert.deepEqual(events.map((e) => e.type).sort(), [
      'audit.recorded',
      'rundown.ready',
      'rundown.updated',
    ]);
    const history = events.find((e) => e.type === 'audit.recorded')!;
    const { delta } = history.payload as never as EventPayloads['audit.recorded'];
    assert.deepEqual(Object.keys(delta).sort(), ['handoff', 'state']);
    assert.ok(!JSON.stringify(events).includes('digest'));
    const ready = events.find((e) => e.type === 'rundown.ready')!;
    assert.equal(ready.correlationId, c.correlationId);
    const { clips, readyAt, ...rest } = ready.payload as never as EventPayloads['rundown.ready'];
    assert.equal(readyAt, when);
    assert.deepEqual(rest, {
      rundownId: b.id,
      rundownVersion: version + 1,
      title: 'News at six',
      date: b.start.slice(0, 10),
      start: b.start,
      durationSec: 1800,
      by: 'user-producer',
    });
    assert.deepEqual(
      clips.map(({ paragraphId: _p, ...clip }) => clip),
      [
        { storyId: b.ids[0], title: 'S0', assetId: x, inSec: 2, outSec: 12.5, offsetSec: 3 },
        // After 3 + 10.5 + 3 seconds, and the 90 of a story that has no script.
        { storyId: b.ids[2], title: 'S2', assetId: y, inSec: 0, outSec: 20, offsetSec: 106.5 },
      ],
    );
    const script = await service.scripts.get(caller(), b.ids[0]!);
    assert.equal(clips[0]?.paragraphId, script.paragraphs[1]?.id);
  });

  it('what is in the way is named, all of it at once', async (f) => {
    const { service, said } = f;
    const [late, bad] = [ulid(), ulid()];
    const b = await readyBulletin(f, [clipOf(ulid(), 1700)], [clipOf(late, 200)], [clipOf(bad)], 5);
    await service.clips.apply(mamSays('asset.rejected', bad));
    const { version: at2 } = await service.getStory(caller(), b.ids[3]!);
    const embargoUntil = soonAfter(b.start, 60);
    await service.updateStory(caller(), b.ids[3]!, { version: at2, embargoUntil });
    await service.createStory(caller(), { slug: 'NEW' }, b.id);
    const { version, stories } = await service.getRundown(caller(), b.id);
    await said();

    await assert.rejects(service.handOffRundown(producer(), b.id, version), (err: Error) => {
      assert.ok(err instanceof Conflict);
      assert.match(err.message, /S1 has a clip that would end after the slot/);
      assert.match(
        err.message,
        /S2 has a clip that was rejected; .*; S3 is under an embargo until/,
      );
      assert.match(err.message, /; NEW is assigned and not ready$/);
      const { problems } = err.details as { problems: { kind: string; storyId: string }[] };
      assert.deepEqual(
        problems.map((p) => [p.kind, p.storyId]),
        [
          ['past-slot', b.ids[1]],
          // Ten seconds that begin after the slot does not hold what comes before them.
          ['clip', b.ids[2]],
          ['past-slot', b.ids[2]],
          ['embargoed', b.ids[3]],
          ['not-ready', stories[4]!.id],
        ],
      );
      return true;
    });
    assert.deepEqual(await said(), [], 'nothing was said, and nothing changed');
    assert.equal((await service.getRundown(caller(), b.id)).version, version);

    // An embargo that ends with the slot's start is over by then.
    const { version: at3 } = await service.getStory(caller(), b.ids[3]!);
    await service.updateStory(caller(), b.ids[3]!, { version: at3, embargoUntil: b.start });
    await assert.rejects(send(service, b.id), (err: Conflict) => {
      const { problems } = err.details as { problems: { kind: string }[] };
      return !problems.some((p) => p.kind === 'embargoed');
    });
  });

  it('an empty bulletin, one whose slot is over and one of another channel are not handed over', async (f) => {
    const { service, later } = f;
    const empty = await service.createRundown(caller(), bulletin({ slotStart: soon(60), date: soon(60).slice(0, 10) })); // prettier-ignore
    await assert.rejects(send(service, empty.id), conflict(/there is no story in it/));
    const b = await readyBulletin(f, 30);
    const { version } = await service.getRundown(caller(), b.id);
    await assert.rejects(service.handOffRundown(caller(), b.id, version), forbidden);
    await assert.rejects(service.handOffRundown(producer(), b.id, version - 1), conflict(/reload/));
    const away = { ...producer(), channelId: 'ch99' };
    await assert.rejects(service.handOffRundown(away, b.id, version), notFound);
    later(75 * 60_000);
    assert.equal((await send(service, b.id)).state, 'ready', 'halfway through, it still can be');
    later(20 * 60_000);
    await assert.rejects(send(service, b.id), conflict(/slot of News at six is over/));
  });

  it('a story reopened while its bulletin is handed over: never both', async (f) => {
    const { service, store, said } = f;
    for (let i = 0; i < 5; i++) {
      const b = await readyBulletin(f, 30);
      const [{ version }, story] = [
        await service.getRundown(caller(), b.id),
        await service.getStory(caller(), b.ids[0]!),
      ];
      const [handed] = await Promise.allSettled([
        service.handOffRundown(producer(), b.id, version),
        service.moveStory(caller(), story.id, {
          version: story.version,
          to: 'writing',
          reason: 'x',
        }),
      ]);
      const now = await service.getRundown(caller(), b.id);
      // Handed over first and reopened after is right, and seen; the other way round is refused.
      const types = (await said()).map((e) => e.type);
      assert.ok(types.lastIndexOf('story.updated') > types.indexOf('rundown.ready'), `${types}`);
      assert.equal(now.state, handed.status === 'fulfilled' ? 'ready' : 'draft');
      if (handed.status === 'fulfilled') {
        assert.equal(now.handoff?.changed, now.stories[0]?.status !== 'ready');
      }
      assert.equal((await store.rundown(b.id))?.handoff !== undefined, now.state === 'ready');
    }
  });

  it('Scheduling’s answer is on the rundown, once, and only the one to the last hand-off', async (f) => {
    const { service, store, said } = f;
    const b = await readyBulletin(f, 30);
    const scheduleId = ulid();
    const { version: first } = await send(service, b.id);
    const { version: second } = await send(service, b.id);
    assert.equal(second, first + 1, 'handed over again, as it was');
    await said();
    const view = async () => (await service.getRundown(caller(), b.id)).handoff;

    const early = placedIn(scheduleId, 4, b, first);
    assert.equal(await service.handoffs.answered(early), 'applied');
    const where = { scheduleId, start: b.start, end: b.end };
    assert.deepEqual([(await view())?.state, (await view())?.placed], ['sent', where]);

    const answer = placedIn(scheduleId, 5, b, second);
    assert.equal(await service.handoffs.answered(answer), 'applied');
    assert.equal(await service.handoffs.answered(answer), 'unchanged');
    assert.equal(await service.handoffs.answered(early), 'unchanged', 'older than what is known');
    const { state, answeredAt, changed, placed } = (await view())!;
    assert.deepEqual([state, changed, placed], ['placed', false, where]);
    assert.ok(answeredAt);
    const [told] = (await said()).filter((e) => e.type === 'rundown.updated').slice(-1);
    assert.deepEqual(told?.actor, { kind: 'service', id: 'newsroom' });
    assert.equal(told?.causationId, answer.id);
    const fresh = await store.transaction(async (tx) => await tx.markSeen(answer.id));
    assert.equal(fresh, false, 'the message is marked with what it changed');

    // Of a rundown nobody has, of one never handed over, of a hand-off that was not made, and
    // in another channel's name.
    const other = await service.createRundown(caller(), bulletin());
    const of = (id: string, v: number) => placedIn(ulid(), 9, { ...b, id }, v);
    assert.equal(await service.handoffs.answered(of(ulid(), 1)), 'ignored');
    assert.equal(await service.handoffs.answered(of(other.id, 1)), 'unchanged');
    assert.equal(await service.handoffs.answered(of(b.id, second + 9)), 'unchanged');
    const { payload } = answer.body as Envelope;
    const theirs = schedulingSays('rundown.placed', payload as object, 'ch99');
    assert.equal(await service.handoffs.answered(theirs), 'ignored');
    await assert.rejects(
      service.handoffs.answered(schedulingSays('rundown.placed', { rundownId: b.id })),
      invalid(/rundownVersion/),
    );
  });

  it('refused, it is a draft again, unless an earlier one is in the schedule', async (f) => {
    const { service } = f;
    const b = await readyBulletin(f, 30);
    const refusal = (rundownVersion: number, reason = 'no-schedule') =>
      schedulingSays('rundown.refused', {
        rundownId: b.id,
        rundownVersion,
        reason,
        date: '2027-01-15',
        at: soon(0),
      });
    const now = async () => {
      const { state, handoff } = await service.getRundown(caller(), b.id);
      const { state: answer, reason, date, placed } = handoff!;
      return [state, answer, reason, date, placed !== undefined];
    };
    const { version: first } = await send(service, b.id);
    await service.handoffs.answered(refusal(first));
    assert.deepEqual(await now(), ['draft', 'refused', 'no-schedule', '2027-01-15', false]);
    assert.equal((await service.getRundown(caller(), b.id)).handoff?.changed, undefined);

    const { version: second } = await send(service, b.id);
    assert.deepEqual(await now(), ['ready', 'sent', undefined, undefined, false]);
    assert.equal(await service.handoffs.answered(refusal(first)), 'unchanged', 'not to this one');
    await service.handoffs.answered(placedIn(ulid(), 2, b, second));
    const { version: third } = await send(service, b.id);
    await service.handoffs.answered(refusal(third, 'sent'));
    assert.deepEqual(await now(), ['ready', 'refused', 'sent', '2027-01-15', true]);
    assert.equal(await service.handoffs.answered(refusal(third, 'sent')), 'unchanged');
  });

  it('a rundown says when it is no longer what was handed over', async (f) => {
    const { service } = f;
    const b = await readyBulletin(f, [read('one two three')], 30);
    await send(service, b.id);
    const changed = async () => (await service.getRundown(caller(), b.id)).handoff?.changed;
    assert.equal(await changed(), false);
    const reopen = async () => {
      const { version } = await service.getStory(caller(), b.ids[0]!);
      await service.moveStory(caller(), b.ids[0]!, { version, to: 'writing', reason: 'A typo' });
    };
    await reopen();
    assert.equal(await changed(), true, 'not approved any more');
    await toReady(service, b.ids[0]!);
    assert.equal(await changed(), false, 'and approved as it was');
    await reopen();
    await service.scripts.add(caller(), b.ids[0]!, read('four'));
    await toReady(service, b.ids[0]!);
    assert.equal(await changed(), true, 'with another word in it');
    await send(service, b.id);
    assert.equal(await changed(), false);
    const order = async (ids: string[]) => {
      const { version } = await service.getRundown(caller(), b.id);
      await service.orderRundown(caller(), b.id, { version, orderedStoryIds: ids });
    };
    await order([...b.ids].reverse());
    assert.equal(await changed(), true);
    await order(b.ids);
    assert.equal(await changed(), false);
    const listed = await service.listRundowns(caller());
    assert.deepEqual(
      listed.items.map((r) => [r.handoff?.state, r.handoff?.changed]),
      [['sent', undefined]],
      'a list does not say',
    );
    assert.ok(!JSON.stringify(listed).includes('digest'));
  });

  it('what is done to it in the schedule by hand is followed', async (f) => {
    const { service, store } = f;
    const b = await readyBulletin(f, 30);
    const scheduleId = ulid();
    const { version } = await send(service, b.id);
    const item = { itemId: b.id, start: b.start, end: b.end };
    assert.equal(await service.handoffs.scheduleChanged(scheduleWith(scheduleId, 7, item)), 'unchanged'); // prettier-ignore
    await service.handoffs.answered(placedIn(scheduleId, 7, b, version));
    const now = async () => {
      const { state, handoff } = await service.getRundown(caller(), b.id);
      return [state, handoff?.state, handoff?.placed?.start];
    };
    const change = async (v: number, ...items: (typeof item)[]) =>
      await service.handoffs.scheduleChanged(scheduleWith(scheduleId, v, ...items));

    assert.equal(await change(7), 'unchanged', 'the version that placed it');
    assert.equal(await change(6), 'unchanged', 'from before it was placed');
    assert.equal(await change(8, item), 'unchanged', 'something else was changed');
    assert.equal((await store.rundownsPlacedIn(scheduleId)).length, 1);
    assert.deepEqual(await store.rundownsPlacedIn(ulid()), []);
    const elsewhere = scheduleWith(ulid(), 9);
    assert.equal(await service.handoffs.scheduleChanged(elsewhere), 'unchanged');
    const theirs = schedulingSays('schedule.updated', { scheduleId, version: 9, liveItems: [] }, 'ch99'); // prettier-ignore
    assert.equal(await service.handoffs.scheduleChanged(theirs), 'unchanged');
    const old = schedulingSays('schedule.updated', { scheduleId });
    assert.equal(await service.handoffs.scheduleChanged(old), 'ignored');

    const start = soonAfter(b.start, 300);
    assert.equal(await change(9, { ...item, start, end: soonAfter(b.end, 300) }), 'applied');
    assert.deepEqual(await now(), ['ready', 'placed', start]);
    assert.equal(await change(8), 'unchanged', 'delivered late');

    // Taken out while a new hand-off is on its way, it waits for the answer to that.
    const { version: again } = await send(service, b.id);
    assert.equal(await change(10), 'applied');
    assert.deepEqual(await now(), ['ready', 'sent', undefined]);
    await service.handoffs.answered(placedIn(scheduleId, 11, b, again));
    assert.equal(await change(12), 'applied');
    assert.deepEqual(await now(), ['draft', 'removed', undefined]);
    assert.deepEqual(await store.rundownsPlacedIn(scheduleId), []);
    const { version: last } = await service.getRundown(caller(), b.id);
    await service.deleteRundown(caller(), b.id, last);
  });

  it('by the clock a bulletin goes on air and is done, and its stories with it', async (f) => {
    const { service, store, later, said } = f;
    const b = await readyBulletin(f, 30, 20, 10);
    const idle = await readyBulletin(f, 30);
    await send(service, idle.id);
    const { version } = await send(service, b.id);
    await service.handoffs.answered(placedIn(ulid(), 3, b, version));
    // One is being corrected when it begins.
    const { version: at2 } = await service.getStory(caller(), b.ids[2]!);
    await service.moveStory(caller(), b.ids[2]!, { version: at2, to: 'writing', reason: 'Wrong' });
    await said();
    const now = async () => {
      const r = await service.getRundown(caller(), b.id);
      return [r.state, ...r.stories.map((s) => s.status)];
    };
    later(59 * 60_000);
    assert.deepEqual(await service.handoffs.advance(), { onair: 0, done: 0 });
    later(2 * 60_000);
    // Two replicas at once.
    const both = await Promise.all([service.handoffs.advance(), service.handoffs.advance()]);
    assert.equal(both[0].onair + both[1].onair, 1, 'never placed, the other is not on air');
    assert.deepEqual(await now(), ['onair', 'onair', 'onair', 'writing']);
    const told = await said();
    assert.equal(told.filter((e) => e.type === 'story.updated').length, 2);
    assert.ok(told.every((e) => e.actor?.kind === 'service'));
    assert.equal((await service.getRundown(caller(), b.id)).handoff?.changed, undefined);

    // Taken out of the schedule now, it is on air all the same; and it may run longer.
    const { placed } = (await service.getRundown(caller(), b.id)).handoff!;
    const change = (v: number, ...items: { itemId: string; start: string; end: string }[]) =>
      service.handoffs.scheduleChanged(scheduleWith(placed!.scheduleId, v, ...items));
    assert.equal(await change(4), 'unchanged');
    const longer = { itemId: b.id, start: b.start, end: soonAfter(b.end, 300) };
    assert.equal(await change(5, longer), 'applied');
    later(31 * 60_000);
    assert.deepEqual(await service.handoffs.advance(), { onair: 0, done: 0 });
    later(4 * 60_000);
    assert.deepEqual(await service.handoffs.advance(), { onair: 0, done: 1 });
    assert.deepEqual(await now(), ['done', 'onair', 'onair'], 'what did not air is not in it');
    const left = await service.getStory(caller(), b.ids[2]!);
    assert.deepEqual([left.status, left.rundownId], ['writing', undefined]);
    assert.deepEqual(await service.handoffs.advance(), { onair: 0, done: 0 });
    assert.deepEqual(
      await store.rundownsDue(soon(10_000), 10),
      [],
      'there is nothing left to wait for',
    );
  });

  // --- rundown templates (EP-38.7) ---------------------------------------------------------------------

  const configurer = (): Caller => person('user-config', 'news:read', 'config:admin');
  const template = (over: Partial<TemplateInput> = {}): TemplateInput => ({
    name: 'News at six',
    slotTime: '18:00',
    nextDay: false,
    timezone: 'Europe/London',
    plannedSec: 1800,
    stories: [
      { slug: 'HEADLINES', estDurationSec: 45 },
      { slug: 'WEATHER', title: 'The weather', estDurationSec: 90 },
      { slug: 'GOODNIGHT' },
    ],
    ...over,
  });

  it('a rundown from a template has its slot on its own day, its length and its stories', async ({
    service,
    said,
    order,
  }) => {
    const { templates } = service;
    const made = await templates.create(configurer(), template());
    const [record, ...more] = await said();
    assert.deepEqual(more, [], 'a template announces nothing but its history');
    const { entityType, entityId, action } = record!.payload as never as EventPayloads['audit.recorded']; // prettier-ignore
    assert.deepEqual(
      [entityType, entityId, action],
      ['rundown-template', made.id, 'rundown-template.created'],
    );

    const from = async (date: string, over: object = {}) => {
      const input = { templateId: made.id, date, ...over };
      const { id } = await service.createRundown(caller(), input);
      await order(id);
      return await service.getRundown(caller(), id);
    };
    const winter = await from('2027-01-15');
    assert.deepEqual(
      [winter.title, winter.date, winter.slotStart, winter.plannedSec, winter.templateId],
      ['News at six', '2027-01-15', '2027-01-15T18:00:00.000Z', 1800, made.id],
    );
    assert.deepEqual(
      winter.stories.map((s) => [s.slug, s.title, s.estDurationSec, s.status, s.createdBy]),
      [
        ['HEADLINES', undefined, 45, 'assigned', 'user-1'],
        ['WEATHER', 'The weather', 90, 'assigned', 'user-1'],
        ['GOODNIGHT', undefined, undefined, 'assigned', 'user-1'],
      ],
    );
    assert.deepEqual([winter.state, winter.version], ['draft', 1]);
    const events = await said();
    assert.equal(events.filter((e) => e.type === 'rundown.updated').length, 1);
    assert.equal(events.filter((e) => e.type === 'story.updated').length, 3);

    const summer = await from('2027-07-15');
    assert.equal(
      summer.slotStart,
      '2027-07-15T17:00:00.000Z',
      'six on the clock is an hour earlier',
    );
    const ids = [...winter.orderedStoryIds, ...summer.orderedStoryIds];
    assert.equal(new Set(ids).size, 6, 'each has stories of its own');

    const special = { title: 'Election night', slotStart: '2027-01-16T21:00:00.000Z', plannedSec: 7200 }; // prettier-ignore
    const other = await from('2027-01-16', special);
    assert.deepEqual(
      [other.title, other.slotStart, other.plannedSec, other.stories.length],
      [special.title, special.slotStart, special.plannedSec, 3],
    );
    await assert.rejects(from('2027-01-16', { slotStart: '2027-01-20T21:00:00.000Z' }), invalid(/is not on/)); // prettier-ignore

    const late = await templates.create(
      configurer(),
      template({ name: 'Late', slotTime: '00:30', nextDay: true, timezone: 'Asia/Tehran', stories: [] }), // prettier-ignore
    );
    const night = await service.createRundown(caller(), {
      templateId: late.id,
      date: '2027-01-15',
    });
    assert.deepEqual(
      [night.date, night.slotStart, night.orderedStoryIds],
      ['2027-01-15', '2027-01-15T21:00:00.000Z', []],
    );
  });

  it('a template is changed over the version read, and the rundowns made from it are not', async ({
    service,
    store,
    said,
  }) => {
    const { templates } = service;
    const c = configurer();
    const made = await templates.create(c, template());
    const input = { templateId: made.id, date: '2027-01-15' };
    const { id } = await service.createRundown(caller(), input);
    await said();
    const fewer = template({ name: 'News at Six', stories: [{ slug: 'HEADLINES' }] });
    const changed = await templates.replace(c, made.id, 1, fewer);
    assert.deepEqual(
      [changed.version, changed.name, changed.stories, changed.createdAt],
      [2, 'News at Six', [{ slug: 'HEADLINES' }], made.createdAt],
    );
    assert.deepEqual(await templates.get(caller(), made.id), changed);
    const [record] = await said();
    const { delta, revision } = record!.payload as never as EventPayloads['audit.recorded'];
    assert.deepEqual([Object.keys(delta).sort(), revision], [['name', 'stories'], 2]);
    const rundown = await service.getRundown(caller(), id);
    assert.deepEqual([rundown.title, rundown.stories.length], ['News at six', 3]);

    await assert.rejects(templates.replace(c, made.id, 1, template()), conflict(/reload/));
    assert.deepEqual(
      await templates.replace(c, made.id, 2, fewer),
      changed,
      'the same is no change',
    );
    assert.deepEqual(await said(), []);
    await assert.rejects(templates.remove(c, made.id, 1), conflict(/reload/));
    await templates.remove(c, made.id, 2);
    await assert.rejects(templates.get(caller(), made.id), notFound);
    await assert.rejects(service.createRundown(caller(), input), notFound);
    assert.equal((await service.getRundown(caller(), id)).templateId, made.id, 'it is a record');
    assert.equal(await store.template(made.id), undefined);
  });

  it('a template’s name is the channel’s own, and the list is by name', async ({
    service,
    store,
  }) => {
    const { templates } = service;
    const c = configurer();
    const [six, late] = [
      await templates.create(c, template()),
      await templates.create(c, template({ name: 'late' })),
    ];
    await templates.create(c, template({ name: 'Zebra' }));
    await templates.create(c, template({ name: 'Émile' }));
    await assert.rejects(
      templates.create(c, template({ name: 'NEWS AT SIX' })),
      (err: Conflict) => {
        assert.deepEqual(err.details, { templateId: six.id });
        return conflict(/there is a rundown template News at six already/)(err);
      },
    );
    await assert.rejects(
      templates.replace(c, late.id, 1, template()),
      conflict(/News at six already/),
    );
    assert.deepEqual(
      (await templates.list(caller())).map((t) => t.name),
      ['Émile', 'late', 'News at six', 'Zebra'],
    );

    // Two people at once: one of them is told that the name is taken.
    const twice = await Promise.allSettled([
      templates.create(c, template({ name: 'Noon' })),
      templates.create(c, template({ name: 'noon' })),
    ]);
    assert.deepEqual(twice.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    const renamed = await Promise.allSettled([
      templates.replace(c, six.id, 1, template({ name: 'Evening' })),
      templates.replace(c, late.id, 1, template({ name: 'EVENING' })),
    ]);
    assert.deepEqual(renamed.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    for (const r of [...twice, ...renamed]) {
      if (r.status === 'rejected') conflict(/already/)(r.reason);
    }
    const zebra = (await store.templates(CH)).find((t) => t.name === 'Zebra')!;
    await store.transaction(async (tx) => {
      assert.equal(await tx.putTemplate({ ...zebra, version: 10 }, 9), false);
      assert.equal(await tx.deleteTemplate(zebra.id, 9), false);
    });
    assert.deepEqual(
      await templates.get(c, zebra.id),
      zebra,
      'over the version read, or not at all',
    );
    // Whatever was read before, the row itself does not take a name that is there.
    await store
      .transaction(async (tx) => {
        const taken = { ...zebra, name: 'ÉMILE', version: 2 };
        assert.equal(await tx.putTemplate(taken, 1), false);
        return Promise.reject(new Error('given up'));
      })
      .catch((err: Error) => assert.equal(err.message, 'given up'));
  });

  it('a channel has a bounded number of templates', async ({ service, store }) => {
    const first = await service.templates.create(configurer(), template());
    await store.transaction(async (tx) => {
      for (let i = 1; i < 200; i++) {
        assert.ok(await tx.putTemplate({ ...first, id: ulid(), name: `T${i}` }, undefined));
      }
    });
    await assert.rejects(
      service.templates.create(configurer(), template({ name: 'One more' })),
      conflict(/at most 200/),
    );
    const renamed = await service.templates.replace(configurer(), first.id, 1, template({ name: 'x' })); // prettier-ignore
    assert.equal(renamed.version, 2, 'and those that are there can change');
  });

  it('templates are configuration to write, and each channel has its own', async ({ service }) => {
    const { templates } = service;
    const made = await templates.create(configurer(), template());
    await assert.rejects(templates.create(caller(), template({ name: 'x' })), forbidden);
    await assert.rejects(templates.replace(caller(), made.id, 1, template()), forbidden);
    await assert.rejects(templates.remove(caller(), made.id, 1), forbidden);
    const nobody = person('user-nobody', 'config:admin');
    await assert.rejects(templates.list(nobody), forbidden);
    await assert.rejects(templates.get(nobody, made.id), forbidden);

    const away = caller('ch99');
    assert.deepEqual(await templates.list(away), []);
    await assert.rejects(templates.get(away, made.id), notFound);
    const input = { templateId: made.id, date: '2027-01-15' };
    await assert.rejects(service.createRundown(away, input), notFound);
    const theirs = { ...configurer(), channelId: 'ch99' };
    await assert.rejects(templates.replace(theirs, made.id, 1, template()), notFound);
    await assert.rejects(templates.remove(theirs, made.id, 1), notFound);
    const same = await templates.create(theirs, template());
    assert.equal(same.name, made.name, 'a name is taken in one channel');
  });
}
