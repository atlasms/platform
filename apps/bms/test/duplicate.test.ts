// EP-34.4 — duplicate a workflow (FR-BMS-2; bms.yaml duplicateWorkflow): a NEW workflow's draft from
// the version named, else the open draft, else the latest published; in the caller's channel; the
// audit names the source.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Envelope, EventPayloads } from '@atlas/contracts';
import { SqliteOutboxStore } from '@atlas/data';
import { InMemoryBroker, OutboxRelay } from '@atlas/messaging';
import { BmsService, buildBmsApp, INTERNAL_HEADERS, sqliteWorkflowStore } from '../src/index.ts';
import { presetInput } from '../src/store-conformance.ts';
import { policyOf } from './helpers.ts';

const canonical = presetInput('canonical-ingest-to-air.workflow.json');

async function harness() {
  const store = sqliteWorkflowStore();
  const service = new BmsService({ store });
  const policies: Record<string, string[]> = {
    admin: ['workflow:admin', 'asset:write'],
    reader: ['workflow:read'],
  };
  const app = await buildBmsApp({
    service,
    policyFor: (userId) => policyOf(policies[userId] ?? []),
  });
  const as = (user = 'admin', channel = 'ch12') => ({
    [INTERNAL_HEADERS.user]: user,
    [INTERNAL_HEADERS.channel]: channel,
    'content-type': 'application/json',
  });
  const created = (
    await app.inject({
      method: 'POST',
      url: '/api/v1/workflows',
      headers: as(),
      payload: canonical,
    })
  ).json<{ id: string }>();
  const duplicate = (id: string, query = '', payload?: unknown, user = 'admin', channel = 'ch12') =>
    app.inject({
      method: 'POST',
      url: `/api/v1/workflows/${id}/duplicate${query}`,
      headers: as(user, channel),
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  return { app, store, as, created, duplicate };
}

type View = {
  id: string;
  channelId: string;
  name: string;
  state: string;
  draftVersion?: number;
  latestVersion: number;
  draft: { name: string; steps: { id: string; position?: unknown }[]; transitions: unknown[] };
};

test('a copy is a new draft with the source’s graph and layout; the version named, else the draft, else the latest published', async () => {
  const { app, as, created, duplicate } = await harness();
  try {
    const copy = await duplicate(created.id);
    assert.equal(copy.statusCode, 201, copy.body);
    const view = copy.json<View>();
    assert.notEqual(view.id, created.id);
    assert.equal(view.channelId, 'ch12');
    assert.equal(view.name, `${canonical.name} (copy)`);
    assert.equal(view.state, 'draft');
    assert.equal(view.latestVersion, 0, 'never published');
    assert.equal(view.draft.steps.length, canonical.steps.length);
    assert.deepEqual(
      view.draft.steps.map((s) => s.position),
      canonical.steps.map((s: { position?: unknown }) => s.position),
      'the layout comes too',
    );

    // Publish the source, open a renamed draft: the default copies the draft; ?version=1 the published.
    await app.inject({
      method: 'POST',
      url: `/api/v1/workflows/${created.id}/publish?revision=1`,
      headers: as(),
    });
    const second = await app.inject({
      method: 'PUT',
      url: `/api/v1/workflows/${created.id}/draft?revision=2`,
      headers: as(),
      payload: { ...canonical, name: 'Second draft', steps: canonical.steps.slice() },
    });
    assert.equal(second.statusCode, 200, second.body);
    const ofDraft = (await duplicate(created.id, '', { name: 'From the draft' })).json<View>();
    assert.equal(ofDraft.name, 'From the draft');
    const ofPublished = await duplicate(created.id, '?version=1');
    assert.equal(ofPublished.statusCode, 201, ofPublished.body);
    assert.equal(
      ofPublished.json<View>().name,
      'Second draft (copy)',
      'named after the source now',
    );

    assert.equal((await duplicate(created.id, '?version=9')).statusCode, 404);
    assert.equal((await duplicate(created.id, '?version=0')).statusCode, 422);
    assert.equal((await duplicate(created.id, '', { name: '' })).statusCode, 422);
    assert.equal((await duplicate(created.id, '', { title: 'x' })).statusCode, 422);
  } finally {
    await app.close();
  }
});

test('a reader cannot duplicate; another channel’s workflow is not found; the audit names the source', async () => {
  const { app, store, created, duplicate } = await harness();
  try {
    assert.equal((await duplicate(created.id, '', undefined, 'reader')).statusCode, 403);
    assert.equal((await duplicate(created.id, '', undefined, 'admin', 'ch99')).statusCode, 404);

    const copy = (await duplicate(created.id)).json<View>();
    const broker = new InMemoryBroker();
    await new OutboxRelay(new SqliteOutboxStore(store.db), broker).drain();
    const audit = broker.published
      .map((m) => m.body as Envelope)
      .filter((e) => e.type === 'audit.recorded')
      .map((e) => e.payload as unknown as EventPayloads['audit.recorded'])
      .find((a) => a.entityId === copy.id);
    assert.equal(audit?.action, 'workflow.created');
    assert.deepEqual(audit?.delta['duplicatedFrom'], {
      after: { workflowId: created.id, version: 1 },
    });
  } finally {
    await app.close();
  }
});
