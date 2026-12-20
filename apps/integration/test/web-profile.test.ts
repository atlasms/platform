// The web connector's data (EP-37.10 part 1; integration-feeds §13.19): the web profile fields each
// category SETS, held from `taxonomy.updated`, resolved nearest-wins over the paths Integration
// holds; and a schedule item's web overrides, held with its programme from `schedule.updated`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope } from '@atlas/contracts';
import { applyEpgEvent, resolveWeb, sqliteIntegrationStore } from '../src/index.ts';

const event = (type: string, payload: Record<string, unknown>) => {
  const env = buildEnvelope({ type, channelId: 'ch12', payload: payload as never });
  return { id: env.messageId, subject: `atlas.ch12.${type}`, body: env };
};
const category = (id: string, path: string, version: number, web?: Record<string, unknown>) =>
  event('taxonomy.updated', {
    kind: 'category',
    action: 'updated',
    id,
    path,
    version,
    epg: {},
    ...(web !== undefined ? { web } : {}),
  });

test('a category’s web fields are held, and a path resolves each to its nearest setter', async () => {
  const store = sqliteIntegrationStore();
  await applyEpgEvent(
    store,
    category('drama', '/drama/', 1, {
      webState: 'published',
      sendTrigger: 'on-broadcast',
      webTarget: 'main-site',
      webTitle: 'Drama',
    }),
  );
  await applyEpgEvent(
    store,
    category('series', '/drama/series/', 1, { sendTrigger: 'manual', featured: false }),
  );
  const held = await store.epgCategories('ch12');
  assert.deepEqual(resolveWeb(held, '/drama/series/s1/'), {
    sendTrigger: 'manual',
    featured: false,
    webState: 'published',
    webTarget: 'main-site',
    webTitle: 'Drama',
  });
  assert.deepEqual(resolveWeb(held, '/news/'), {}, 'nothing on the path: nothing resolved');

  // An event from a producer before EP-37.10 carries no `web`: what is held stays.
  await applyEpgEvent(store, category('drama', '/drama/', 2));
  assert.equal(resolveWeb(await store.epgCategories('ch12'), '/drama/').webTarget, 'main-site');
  // A newer one that sets nothing clears it.
  await applyEpgEvent(store, category('drama', '/drama/', 3, {}));
  assert.equal(resolveWeb(await store.epgCategories('ch12'), '/drama/').webTarget, undefined);
});

test('a schedule item’s web overrides are held with its programme', async () => {
  const store = sqliteIntegrationStore();
  await applyEpgEvent(
    store,
    event('schedule.updated', {
      scheduleId: '01J00000000000000000000SCH',
      state: 'draft',
      version: 1,
      broadcastDate: '2026-12-20',
      timezone: 'UTC',
      items: [
        {
          itemId: 'i1',
          start: '2026-12-20T18:00:00.000Z',
          end: '2026-12-20T18:30:00.000Z',
          mediaTitle: 'Episode 5',
          webTitle: 'Tonight: the final',
          webSummary: 'Who takes the cup.',
        },
      ],
    }),
  );
  const [held] = await store.epgSchedules('ch12', '2026-12-20', '2026-12-20');
  assert.deepEqual(
    [held?.programmes[0]?.webTitle, held?.programmes[0]?.webSummary],
    ['Tonight: the final', 'Who takes the cup.'],
  );
});
