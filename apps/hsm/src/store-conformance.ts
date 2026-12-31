// A behaviour suite every HsmStore must pass — sqlite in tests, Postgres in production — driven
// through HsmService with REAL bytes on a filesystem target in a temporary directory. What has to
// hold on the store actually deployed (ADR-0009):
//   - a placement is referenced only after its bytes are written and its signature verified; the
//     ledger's checksum is of the bytes written; the same bytes again change nothing;
//   - a replacement keeps the file's id, bumps its version, and releases the old bytes only by an
//     operation queued in its transaction — referenced bytes are never removed;
//   - two placements of one new file race to exactly one row;
//   - copy/move/delete run leased, verify at the destination, and a corrupt source is quarantined
//     and alerted, never propagated;
//   - a failure retries with backoff, a refusal dead-letters at once, a lapsed lease is taken back,
//     and two workers never run one operation;
//   - storage targets: one default per (scope, tier), roots inside the mounted base, platform-wide
//     behind an unscoped grant, every write audited; location behind asset:read on `files`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  buildEnvelope,
  ulid,
  validatePayload,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import { InMemoryBroker, OutboxRelay, type OutboxStore } from '@atlas/messaging';
import { compile, type EffectivePolicy, type Rule } from '@atlas/policy';
import { fsDriver } from './driver-fs.ts';
import { StorageArchived, type StorageDriver } from './driver.ts';
import type { ExportRequest } from './export.ts';
import type { FileEntry, PlacementInput } from './file.ts';
import { HsmService, type Caller } from './service.ts';
import type { HsmStore } from './store.ts';
import { driverFactory, type DriverFactory, type StorageTarget } from './targets.ts';

export interface HsmStoreHarness {
  make: () => Promise<{ store: HsmStore; outbox: OutboxStore; cleanup?: () => Promise<void> }>;
}

const CH = 'ch12';
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const policyOf = (rules: Rule[]): EffectivePolicy =>
  compile({ subjectId: 'u1', permVersion: 1, rules, roles: [], groups: [] });
const caller = (
  rules: Rule[] = [{ id: 'all', permissions: ['asset:read', 'storage:admin'] }],
  channelId = CH,
): Caller => ({
  userId: 'u1',
  channelId,
  policy: policyOf(rules),
  correlationId: ulid(),
});
const placement = (over: Partial<PlacementInput> = {}): PlacementInput => ({
  channelId: CH,
  assetId: ulid(),
  kind: 'proxy',
  producedBy: 'transcode',
  ...over,
});
const bytes = (text: string): Readable => Readable.from([Buffer.from(text)]);

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(p);
    }
  };
  await walk(dir);
  return out.sort();
}

export function hsmStoreConformance(name: string, harness: HsmStoreHarness): void {
  interface Fixture {
    service: HsmService;
    store: HsmStore;
    base: string;
    online: StorageTarget;
    clock: { now: number };
    drain: () => Promise<Envelope[]>;
    /** A second target (fs, online) for copies and moves. */
    second: () => Promise<StorageTarget>;
    /** Wrap the driver factory, to make a target misbehave: `afterWrite` runs once the bytes are there. */
    faults: {
      onWrite?: () => void;
      afterWrite?: () => Promise<void>;
      /** An archive: `thawing` until this says `ready`, and unreadable until then. */
      thaw?: { state: 'thawing' | 'ready'; asked: number };
      /** Every read of a target's bytes: throw to fail it, or return other bytes. */
      onRead?: (target: StorageTarget, key: string) => Readable | void | Promise<Readable | void>;
      /** A target whose readiness check fails. */
      down?: string;
      /** Runs once a file, or a playlist, is written at an export destination. */
      afterExportWrite?: (key: string) => Promise<void>;
      /** What an export destination gives back of what was just written: other bytes, or as it is. */
      onReadBack?: (key: string) => Readable | undefined;
    };
    /** Where export destinations are: `mcr-a` and `mcr-b`, for ch12. Made by `shares`. */
    share: (name: string) => string;
  }

  async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
    const { store, outbox, cleanup } = await harness.make();
    const base = await mkdtemp(join(tmpdir(), 'hsm-conf-'));
    const broker = new InMemoryBroker();
    const relay = new OutboxRelay(outbox, broker);
    const clock = { now: Date.parse('2026-10-01T10:00:00.000Z') };
    const faults: Fixture['faults'] = {};
    const real = driverFactory({ credentialsDir: join(base, 'credentials') });
    const drivers: DriverFactory = async (target) => {
      const d = await real(target);
      const wrapped: StorageDriver = {
        ...d,
        write: async (key, source) => {
          faults.onWrite?.();
          const written = await d.write(key, source);
          await faults.afterWrite?.();
          return written;
        },
        prepare: async (key) => {
          if (!faults.thaw || target.tier === 'online') return d.prepare(key);
          faults.thaw.asked++;
          return faults.thaw.state;
        },
        read: async (key, range) => {
          if (faults.thaw?.state === 'thawing' && target.tier !== 'online') {
            throw new StorageArchived(key);
          }
          return (await faults.onRead?.(target, key)) ?? d.read(key, range);
        },
        probe: async () => {
          if (faults.down === target.id) throw new Error('no route to host');
          return d.probe();
        },
      };
      return wrapped;
    };
    const share = (at: string): string => join(base, 'export', at);
    const service = new HsmService({
      store,
      drivers,
      now: () => new Date(clock.now),
      leaseMs: 30_000,
      exportDrivers: (destination) => {
        const d = fsDriver(share(destination.name));
        return {
          ...d,
          write: async (key, source, { readBack, ...options } = {}) => {
            const written = await d.write(key, source, {
              ...options,
              ...(readBack
                ? {
                    readBack: (back) => {
                      const other = faults.onReadBack?.(key);
                      if (other) back.destroy();
                      return readBack(other ?? back);
                    },
                  }
                : {}),
            });
            await faults.afterExportWrite?.(key);
            return written;
          },
        };
      },
    });
    await mkdir(join(base, 'online'), { recursive: true });
    const online = (await service.bootstrapTarget(join(base, 'online')))!;
    let seen = 0;
    const drain = async (): Promise<Envelope[]> => {
      await relay.drain();
      const all = broker.published.map((m) => m.body as Envelope);
      const fresh = all.slice(seen);
      seen = all.length;
      return fresh;
    };
    const second = async (): Promise<StorageTarget> => {
      await mkdir(join(base, 'second'), { recursive: true });
      return service.createTarget(
        caller(),
        {
          name: 'second',
          tier: 'near-line',
          kind: 'fs',
          root: join(base, 'second'),
          isDefault: false,
          enabled: true,
        },
        false,
      );
    };
    try {
      await fn({ service, store, base, online, clock, drain, second, faults, share });
    } finally {
      await cleanup?.();
      await store.close().catch(() => undefined);
      await rm(base, { recursive: true, force: true });
    }
  }

  const types = (events: Envelope[]) => events.map((e) => e.type);

  test(`[${name}] SETTINGS (EP-31.10): the area version is the sum of its rows — written with the row; deployment rows reach every channel`, async () => {
    await withFixture(async ({ store }) => {
      assert.equal(await store.configVersion(), 0);
      const row = {
        key: 'export.destinations',
        level: 'deployment',
        scopeId: '',
        channelId: null,
        value: 'mcr-a /storage/export/mcr-a ch12',
        set: true,
        version: 1,
        updatedBy: 'op',
        updatedAt: '2026-12-06T10:00:00.000Z',
      };
      assert.equal(await store.transaction((tx) => tx.putSetting(row)), 1);
      assert.equal(
        await store.transaction((tx) =>
          tx.putSetting({ ...row, set: false, value: undefined, version: 2 }, 1),
        ),
        2,
        'a reset keeps the row and raises its version',
      );
      assert.equal(await store.configVersion(), 2);
      assert.equal((await store.setting(row.key, 'deployment', ''))?.set, false);
      assert.equal((await store.settings({ channelId: 'any' })).length, 1);
    });
  });

  test(`[${name}] PLACE: bytes written and verified, then referenced — the checksum HSM's own, with the event and the audit`, async () => {
    await withFixture(async ({ service, store, base, drain }) => {
      await drain();
      const input = placement({ variant: 'en', technical: { container: 'mp4' }, jobId: ulid() });
      let digestSeen = '';
      const { file, outcome } = await service.place(input, bytes('proxy bytes'), (d) => {
        digestSeen = d;
        return true;
      });
      assert.equal(outcome, 'created');
      assert.equal(
        digestSeen,
        sha('proxy bytes'),
        'the signature is checked against what was written',
      );
      assert.deepEqual(file.checksum, { algorithm: 'sha256', value: sha('proxy bytes') });
      assert.equal(file.sizeBytes, 11);
      assert.equal(file.storage.path.startsWith(`${CH}/${input.assetId}/proxy.en/`), true);
      assert.deepEqual(await store.liveFile(input.assetId, 'proxy', 'en'), file);

      const events = await drain();
      assert.deepEqual(types(events), ['file.placed', 'audit.recorded']);
      const placed = events[0]!.payload as unknown as EventPayloads['file.placed'];
      assert.ok(validatePayload('file.placed', placed).valid);
      assert.deepEqual(
        [placed.fileId, placed.sizeBytes, placed.variant, placed.checksum?.value],
        [file.id, 11, 'en', sha('proxy bytes')],
      );

      const { stream } = await service.content(CH, input.assetId, 'proxy', 'en');
      const back: Buffer[] = [];
      for await (const c of stream) back.push(c as Buffer);
      assert.equal(Buffer.concat(back).toString(), 'proxy bytes');
      assert.equal((await filesUnder(join(base, 'online'))).length, 1);

      // #577: another channel asking for the same file is answered as a missing one — never served.
      await assert.rejects(service.content('ch99', input.assetId, 'proxy', 'en'), /no proxy file/);
    });
  });

  test(`[${name}] PLACE: a signature that does not match the bytes is refused — nothing referenced, nothing left`, async () => {
    await withFixture(async ({ service, store, base, drain }) => {
      await drain();
      const input = placement();
      await assert.rejects(
        service.place(input, bytes('tampered'), () => false),
        /does not match/,
      );
      assert.equal(await store.liveFile(input.assetId, 'proxy'), undefined);
      assert.deepEqual(await filesUnder(join(base, 'online')), []);
      assert.deepEqual(await drain(), []);
    });
  });

  test(`[${name}] PLACE: the same bytes again change nothing; other bytes replace, and the old bytes go only by a queued release`, async () => {
    await withFixture(async ({ service, store, base, drain }) => {
      const input = placement();
      const first = await service.place(input, bytes('version one'), () => true);
      await drain();
      const again = await service.place(input, bytes('version one'), () => true);
      assert.equal(again.outcome, 'unchanged');
      assert.deepEqual(again.file, first.file);
      assert.deepEqual(await drain(), [], 'a retry announces nothing');
      assert.equal(
        (await filesUnder(join(base, 'online'))).length,
        1,
        "the retry's copy is removed",
      );

      const second = await service.place(input, bytes('version two'), () => true);
      assert.equal(second.outcome, 'replaced');
      assert.equal(second.file.id, first.file.id, 'one file, two versions');
      assert.equal(second.file.version, 2);
      assert.notEqual(second.file.storage.path, first.file.storage.path, 'never written over');
      const audit = (await drain()).find((e) => e.type === 'audit.recorded')!
        .payload as unknown as EventPayloads['audit.recorded'];
      assert.equal(audit.action, 'file.replaced');
      assert.deepEqual(audit.delta['checksum'], {
        before: first.file.checksum,
        after: second.file.checksum,
      });

      // Until the release runs, both are there; after, only the live one.
      assert.equal((await filesUnder(join(base, 'online'))).length, 2);
      assert.equal(await service.work('w1', 10), 1);
      const left = await filesUnder(join(base, 'online'));
      assert.equal(left.length, 1);
      assert.ok(left[0]!.replaceAll('\\', '/').endsWith(second.file.storage.path));
      assert.equal((await store.liveFile(input.assetId, 'proxy'))!.version, 2);
    });
  });

  test(`[${name}] PLACE: two placements of one file — whatever the interleaving, one live row, its bytes, nothing orphaned`, async () => {
    await withFixture(async ({ service, store, base }) => {
      const input = placement();
      const results = await Promise.allSettled([
        service.place(input, bytes('from worker a'), () => true),
        service.place(input, bytes('from worker b'), () => true),
      ]);
      // Sequenced, the second replaces the first; truly concurrent, the second loses its
      // compare-and-set and is a 409. Never two rows, never a lost row.
      const outcomes = results
        .map((r) => (r.status === 'fulfilled' ? r.value.outcome : 'conflict'))
        .sort();
      assert.ok(
        JSON.stringify(outcomes) === JSON.stringify(['created', 'replaced']) ||
          JSON.stringify(outcomes) === JSON.stringify(['conflict', 'created']),
        JSON.stringify(outcomes),
      );
      const live = (await store.liveFile(input.assetId, 'proxy'))!;
      await service.work('w1', 10); // any release the replacement queued
      const left = await filesUnder(join(base, 'online'));
      assert.equal(left.length, 1, 'only the live bytes remain');
      assert.ok(left[0]!.replaceAll('\\', '/').endsWith(live.storage.path));
    });
  });

  test(`[${name}] the ledger's compare-and-set: one live row per (asset, kind, variant); a stale version writes nothing`, async () => {
    await withFixture(async ({ service, store }) => {
      const input = placement();
      const { file } = await service.place(input, bytes('v1'), () => true);
      const rival = { ...file, id: ulid(), version: 1 };
      assert.equal(
        await store.transaction((tx) => tx.putFile(rival)),
        false,
        'a second live row is refused',
      );
      const stale = { ...file, sizeBytes: 999, version: 2 };
      assert.equal(await store.transaction((tx) => tx.putFile(stale, 7)), false);
      assert.equal((await store.file(file.id))!.sizeBytes, file.sizeBytes);
      assert.equal(await store.transaction((tx) => tx.putFile(stale, 1)), true);
      // A deleted row frees its (asset, kind, variant) for a new live one.
      const deleted = { ...stale, version: 3, deletedAt: '2026-10-01T11:00:00.000Z' };
      assert.equal(await store.transaction((tx) => tx.putFile(deleted, 2)), true);
      assert.equal(await store.transaction((tx) => tx.putFile(rival)), true);
    });
  });

  test(`[${name}] PLACE: no online target is a 409; an asset's files never span channels`, async () => {
    await withFixture(async ({ service, online }) => {
      const input = placement();
      await service.place(input, bytes('x'), () => true);
      await assert.rejects(
        service.place({ ...input, channelId: 'ch99' }, bytes('y'), () => true),
        /another channel/,
      );
      // #577: a DIFFERENT kind the asset does not have yet is refused into another channel too — the
      // asset's channel is fixed by its first file, not per (kind, variant).
      await assert.rejects(
        service.place({ ...input, kind: 'thumbnail', channelId: 'ch99' }, bytes('t'), () => true),
        /another channel/,
      );
      await service.updateTarget(
        caller([{ id: 'u', permissions: ['storage:admin'] }]),
        online.id,
        1,
        {
          name: 'online',
          tier: 'online',
          kind: 'fs',
          root: online.root!,
          isDefault: true,
          enabled: false,
        },
      );
      await assert.rejects(
        service.place(placement(), bytes('z'), () => true),
        /no online storage target/,
      );
    });
  });

  test(`[${name}] COPY and MOVE: leased, verified at the destination, recorded — and a move releases the source`, async () => {
    await withFixture(async ({ service, store, base, drain }) => {
      const input = placement({ kind: 'broadcast' });
      const { file } = await service.place(input, bytes('the master'), () => true);
      const second = await (async () => {
        await mkdir(join(base, 'second'), { recursive: true });
        return service.createTarget(
          caller(),
          {
            name: 'second',
            tier: 'near-line',
            kind: 'fs',
            root: join(base, 'second'),
            isDefault: false,
            enabled: true,
          },
          false,
        );
      })();
      await drain();

      const copyId = ulid();
      const copy = await service.requestOperation(
        { id: copyId, kind: 'copy', fileId: file.id, toTargetId: second.id },
        'test',
      );
      assert.equal(copy.state, 'queued');
      assert.equal(
        (
          await service.requestOperation(
            { id: copyId, kind: 'copy', fileId: file.id, toTargetId: second.id },
            'test',
          )
        ).id,
        copyId,
        'the same request id is the same operation',
      );
      assert.equal(await service.work('w1', 10), 1);
      assert.equal((await service.operation(copyId)).state, 'completed');
      const replicas = await store.replicasOf(file.id);
      assert.deepEqual(
        replicas.map((r) => [r.targetId, r.tier, r.sha256]),
        [[second.id, 'near-line', sha('the master')]],
      );
      assert.equal((await filesUnder(join(base, 'second'))).length, 1);

      const move = await service.requestOperation(
        { kind: 'move', fileId: file.id, toTargetId: second.id },
        'test',
      );
      await assert.rejects(
        service.requestOperation(
          { kind: 'move', fileId: file.id, toTargetId: file.storage.targetId },
          'test',
        ),
        /already on target/,
      );
      await service.work('w1', 10);
      assert.equal((await service.operation(move.id)).state, 'completed');
      const moved = (await store.file(file.id))!;
      assert.deepEqual([moved.storage.targetId, moved.storage.tier], [second.id, 'near-line']);
      const events = await drain();
      const movedEvent = events.find((e) => e.type === 'file.moved')!
        .payload as unknown as EventPayloads['file.moved'];
      assert.deepEqual(
        [movedEvent.fromTier, movedEvent.toTier, movedEvent.fileId],
        ['online', 'near-line', file.id],
      );
      // The source goes by a release queued in the move's transaction.
      await service.work('w1', 10);
      assert.deepEqual(await filesUnder(join(base, 'online')), []);
      const { stream } = await service.content(CH, input.assetId, 'broadcast');
      const back: Buffer[] = [];
      for await (const c of stream) back.push(c as Buffer);
      assert.equal(Buffer.concat(back).toString(), 'the master');
    });
  });

  /** An asset whose original sits on the near-line target, and a librarian who may restore it. */
  const librarian = caller([
    { id: 'lib', permissions: ['asset:read', 'asset:restore', 'storage:admin'] },
  ]);
  async function nearLined(f: Fixture, text = 'the master') {
    const near = await f.second();
    const input = placement({ kind: 'original', producedBy: 'ingest' });
    const { file } = await f.service.place(input, bytes(text), () => true);
    await f.service.requestOperation(
      { kind: 'move', fileId: file.id, toTargetId: near.id },
      'test',
    );
    await f.service.work('w1', 1); // the move
    await f.service.work('w1', 1); // the release of the online bytes
    await f.drain();
    return { near, assetId: input.assetId, fileId: file.id };
  }

  test(`[${name}] RESTORE (EP-36.1): accepted once with an ETA, the file restoring, then online — the lower copy kept, one event`, async () => {
    await withFixture(async (f) => {
      const { service, store, base, clock, drain } = f;
      const { near, assetId, fileId } = await nearLined(f);

      const request = (await service.requestRestore(librarian, assetId))!;
      assert.equal(request.state, 'restoring');
      assert.equal(request.etaSeconds, 1, 'ten bytes at the default rate: under a second');
      assert.equal((await store.file(fileId))!.storage.status, 'restoring');
      const again = await service.requestRestore(librarian, assetId);
      assert.equal(again!.id, request.id, 'asking again is the same restore');
      assert.deepEqual(await service.settleRestores(), { completed: 0, failed: 0, overdue: 0 });

      clock.now += 500;
      assert.equal(await service.work('w1', 5, 'other'), 0, 'not in the other lane');
      assert.equal(await service.work('w1', 5, 'restore'), 1);
      clock.now += 500;
      assert.deepEqual(await service.settleRestores(), { completed: 1, failed: 0, overdue: 0 });
      assert.deepEqual(await service.settleRestores(), { completed: 0, failed: 0, overdue: 0 });

      const file = (await store.file(fileId))!;
      assert.deepEqual([file.storage.tier, file.storage.status], ['online', 'available']);
      assert.deepEqual(
        (await store.replicasOf(fileId)).map((r) => [r.targetId, r.tier, r.sha256]),
        [[near.id, 'near-line', sha('the master')]],
      );
      assert.equal((await filesUnder(join(base, 'second'))).length, 1, 'the lower copy stays');
      assert.equal((await service.restoreFor(librarian, request.id)).state, 'completed');

      const events = await drain();
      for (const e of events) assert.equal(validatePayload(e.type, e.payload).valid, true, e.type);
      const done = events.filter((e) => e.type === 'restore.completed');
      assert.deepEqual(
        done.map((e) => e.payload),
        [
          {
            assetId,
            restoreRequestId: request.id,
            requestedBy: 'u1',
            fileCount: 1,
            sizeBytes: 10,
            etaSeconds: 1,
            durationSeconds: 1,
          },
        ],
      );
      const moved = events.find((e) => e.type === 'file.moved')!.payload as { toTier: string };
      assert.equal(moved.toTier, 'online', 'and MAM is told where the file is');
      assert.equal(await service.requestRestore(librarian, assetId), undefined, 'all online now');
    });
  });

  test(`[${name}] RESTORE: down again takes the kept copy after reading it back; one that rotted is replaced`, async () => {
    await withFixture(async (f) => {
      const { service, store, base } = f;
      const { near, assetId, fileId } = await nearLined(f);
      const restore = async (): Promise<void> => {
        await service.requestRestore(librarian, assetId);
        await service.work('w1', 5);
        await service.settleRestores();
      };
      const down = async (): Promise<void> => {
        await service.requestOperation({ kind: 'move', fileId, toTargetId: near.id }, 'test');
        await service.work('w1', 1);
        await service.work('w1', 5);
      };
      await restore();
      const kept = await filesUnder(join(base, 'second'));
      let writes = 0;
      f.faults.onWrite = () => void writes++;
      await down();
      assert.equal(writes, 0, 'nothing was written');
      assert.deepEqual(await filesUnder(join(base, 'second')), kept);
      assert.deepEqual(await filesUnder(join(base, 'online')), [], 'the online bytes went');
      assert.equal((await store.file(fileId))!.storage.tier, 'near-line');
      assert.deepEqual(await store.replicasOf(fileId), []);

      await restore();
      await writeFile(kept[0]!, 'THE MASTER'); // the kept copy rots
      await down();
      const file = (await store.file(fileId))!;
      assert.deepEqual([file.storage.tier, file.storage.status], ['near-line', 'available']);
      const { stream } = await service.content(CH, assetId, 'original');
      const back: Buffer[] = [];
      for await (const c of stream) back.push(c as Buffer);
      assert.equal(Buffer.concat(back).toString(), 'the master', 'copied afresh, not trusted');
      assert.equal((await filesUnder(join(base, 'second'))).length, 1, 'the rotten copy released');
    });
  });

  test(`[${name}] RESTORE: a request that is done but not yet settled does not stand in for a new one`, async () => {
    await withFixture(async (f) => {
      const { service, store } = f;
      const { near, assetId, fileId } = await nearLined(f);
      const first = (await service.requestRestore(librarian, assetId))!;
      await service.work('w1', 1);
      await service.requestOperation({ kind: 'move', fileId, toTargetId: near.id }, 'test');
      await service.work('w1', 5); // down again, before any settling pass
      assert.equal((await store.file(fileId))!.storage.tier, 'near-line');

      const second = (await service.requestRestore(librarian, assetId))!;
      assert.notEqual(second.id, first.id);
      assert.equal((await service.requestRestore(librarian, assetId))!.id, second.id);
      await service.work('w1', 1);
      assert.equal((await store.file(fileId))!.storage.tier, 'online');
      assert.equal((await service.settleRestores()).completed, 2);
    });
  });

  test(`[${name}] RESTORE: two people at once make one restore; a file already restoring joins the next request`, async () => {
    await withFixture(async (f) => {
      const { service, store } = f;
      const { near, assetId } = await nearLined(f);
      const { file: master } = await service.place(
        placement({ assetId, kind: 'broadcast' }),
        bytes('broadcast'),
        () => true,
      );
      await service.requestOperation(
        { kind: 'move', fileId: master.id, toTargetId: near.id },
        'test',
      );
      await service.work('w1', 5);
      const [a, b] = await Promise.all([
        service.requestRestore(librarian, assetId, ['original']),
        service.requestRestore(librarian, assetId, ['original']),
      ]);
      assert.equal(a!.id, b!.id);

      const both = (await service.requestRestore(librarian, assetId))!;
      assert.notEqual(both.id, a!.id);
      assert.deepEqual(both.files.map((x) => x.kind).sort(), ['broadcast', 'original']);
      assert.equal(
        both.files.find((x) => x.kind === 'original')!.operationId,
        a!.files[0]!.operationId,
        'the original is restored once, for both',
      );
      await service.work('w1', 5, 'restore');
      assert.deepEqual(await service.settleRestores(), { completed: 2, failed: 0, overdue: 0 });
      assert.deepEqual(
        (await service.restores(librarian, { limit: 10 })).map((r) => r.state),
        ['completed', 'completed'],
      );
      assert.deepEqual(await service.restores(librarian, { state: 'failed', limit: 10 }), []);
      assert.equal((await store.restoreBacklog()).size, 0);
    });
  });

  test(`[${name}] RESTORE: past its ETA it alerts once; given up, the file says where it is and can be asked for again`, async () => {
    await withFixture(async (f) => {
      const { service, store, clock, drain, faults } = f;
      const { near, assetId, fileId } = await nearLined(f);
      const request = (await service.requestRestore(librarian, assetId))!;
      assert.deepEqual([...(await store.restoreBacklog())], [[near.id, 10]]);
      faults.onWrite = () => {
        throw new Error('the online volume is full');
      };
      for (let i = 0; i < 3; i++) {
        await service.work('w1', 1);
        clock.now += 11 * 60_000;
        const tally = await service.settleRestores();
        assert.deepEqual(tally, {
          completed: 0,
          failed: i === 2 ? 1 : 0,
          overdue: i === 0 ? 1 : 0,
        });
      }
      const file = (await store.file(fileId))!;
      assert.deepEqual([file.storage.tier, file.storage.status], ['near-line', 'available']);
      const failed = await service.restoreFor(librarian, request.id);
      assert.equal(failed.state, 'failed');
      assert.match(failed.error!, /volume is full/);
      const alerts = (await drain())
        .filter((e) => e.type === 'alert.raised')
        .map((e) => (e.payload as unknown as EventPayloads['alert.raised']).kind);
      assert.deepEqual(alerts, ['restore-eta-breach', 'restore-failed']);

      delete faults.onWrite;
      const retry = (await service.requestRestore(librarian, assetId))!;
      assert.notEqual(retry.id, request.id);
      await service.work('w1', 1);
      assert.equal((await store.file(fileId))!.storage.tier, 'online');
    });
  });

  test(`[${name}] RESTORE: asset:restore on files, in the caller's channel; a quarantined file is refused`, async () => {
    await withFixture(async (f) => {
      const { service } = f;
      const { assetId } = await nearLined(f);
      await assert.rejects(service.requestRestore(caller(), assetId), { name: 'Forbidden' });
      const rival = caller([{ id: 'r', permissions: ['asset:read', 'asset:restore'] }], 'ch99');
      await assert.rejects(service.requestRestore(rival, assetId), { name: 'NotFound' });
      const request = (await service.requestRestore(librarian, assetId))!;
      await assert.rejects(service.restoreFor(rival, request.id), { name: 'NotFound' });
      assert.deepEqual(await service.restores(rival, { limit: 10 }), []);
      await assert.rejects(service.requestRestore(librarian, assetId, ['proxy']), {
        name: 'NotFound',
      });
    });
    await withFixture(async (f) => {
      const { service, store } = f;
      const { assetId, fileId } = await nearLined(f);
      const file = (await store.file(fileId))!;
      const bad = {
        ...file,
        storage: { ...file.storage, status: 'quarantined' as const },
        version: file.version + 1,
      };
      assert.equal(await store.transaction((tx) => tx.putFile(bad, file.version)), true);
      await assert.rejects(service.requestRestore(librarian, assetId), {
        name: 'Conflict',
        message: /its original is quarantined/,
      });
      assert.equal((await store.file(fileId))!.version, bad.version, 'nothing was written');
      assert.deepEqual(await store.openRestores(), []);
    });
  });

  test(`[${name}] ARCHIVE (EP-36.2): a restore waits for the thaw without a lease or an attempt, then runs`, async () => {
    await withFixture(async (f) => {
      const { service, store, clock, faults, drain } = f;
      const { assetId, fileId } = await nearLined(f);
      const thaw: NonNullable<Fixture['faults']['thaw']> = { state: 'thawing', asked: 0 };
      faults.thaw = thaw;
      await assert.rejects(service.content(CH, assetId, 'original'), {
        name: 'Conflict',
        message: /archived — restore it first/,
      });
      const request = (await service.requestRestore(librarian, assetId))!;
      const opId = request.files[0]!.operationId;

      await service.work('w1', 5);
      let op = await service.operation(opId);
      assert.deepEqual([op.state, op.attempts, op.holder], ['waiting', 0, undefined]);
      const first = op.thawRequestedAt;
      assert.ok(first);
      assert.equal(await service.work('w1', 5), 0, 'not due until the next check');
      assert.equal((await store.restoreBacklog()).size, 1, 'and still ahead of the next restore');
      for (let i = 0; i < 4; i++) {
        clock.now += 5 * 60_000;
        assert.equal(await service.work('w1', 5), 1);
      }
      op = await service.operation(opId);
      assert.deepEqual([op.state, op.attempts, op.thawRequestedAt], ['waiting', 0, first]);
      assert.equal(thaw.asked, 5);
      const waits = (await drain()).filter(
        (e) =>
          e.type === 'audit.recorded' &&
          (e.payload as { action?: string }).action === 'file-operation.waiting',
      );
      assert.equal(waits.length, 1, 'one record of the wait, not one per check');

      thaw.state = 'ready';
      clock.now += 5 * 60_000;
      await service.work('w1', 5);
      assert.equal((await store.file(fileId))!.storage.tier, 'online');
      assert.equal((await service.settleRestores()).completed, 1);
    });
  });

  test(`[${name}] ARCHIVE: a thaw that never comes is given up; a kept copy is taken by its size, not thawed`, async () => {
    await withFixture(async (f) => {
      const { service, store, clock, faults, base } = f;
      const { near, assetId, fileId } = await nearLined(f);
      faults.thaw = { state: 'thawing', asked: 0 };
      const request = (await service.requestRestore(librarian, assetId))!;
      await service.work('w1', 5);
      clock.now += 7 * 24 * 3_600_000 + 1;
      await service.work('w1', 5);
      assert.equal((await service.operation(request.files[0]!.operationId)).state, 'dead-letter');
      assert.equal((await store.file(fileId))!.storage.status, 'available', 'where it was');
      assert.equal((await service.settleRestores()).failed, 1);

      faults.thaw.state = 'ready';
      await service.requestRestore(librarian, assetId);
      await service.work('w1', 5);
      faults.thaw = { state: 'thawing', asked: 0 };
      let writes = 0;
      faults.onWrite = () => void writes++;
      const down = async (): Promise<void> => {
        await service.requestOperation({ kind: 'move', fileId, toTargetId: near.id }, 'test');
        await service.work('w1', 1);
        await service.work('w1', 5);
      };
      await down();
      assert.equal((await store.file(fileId))!.storage.tier, 'near-line');
      assert.equal(writes, 0, 'the archived copy was there, whole');
      assert.equal(faults.thaw.asked, 0, 'and was not thawed to find out');

      delete faults.thaw;
      await service.requestRestore(librarian, assetId);
      await service.work('w1', 5);
      const [kept] = await filesUnder(join(base, 'second'));
      await writeFile(kept!, 'cut');
      faults.thaw = { state: 'thawing', asked: 0 };
      await down();
      assert.equal(writes, 2, 'one restore, and a fresh copy in place of the short one');
      assert.equal((await store.file(fileId))!.storage.tier, 'near-line');
    });
  });

  /** A message as the broker hands it to a consumer. */
  const said = (type: string, payload: object, occurredAt: string, channelId = CH) => {
    const envelope = { ...buildEnvelope({ type, channelId, payload: { ...payload } }), occurredAt };
    return { id: envelope.messageId, subject: `atlas.${channelId}.${type}`, body: envelope };
  };
  const DAY = 86_400_000;
  const airing = (mediaId: string, startMs: number) => ({
    mediaId,
    start: new Date(startMs).toISOString(),
    end: new Date(startMs + 3_600_000).toISOString(),
  });

  test(`[${name}] TIERING (EP-36.3): a policy sends what is unused down, says why, and leaves the rest`, async () => {
    await withFixture(async (f) => {
      const { service, store, clock, drain } = f;
      const near = await f.second();
      const place = async (kind: 'original' | 'proxy', assetId = ulid()) =>
        (await service.place(placement({ assetId, kind }), bytes(kind + assetId), () => true)).file;
      const old = await place('original');
      const proxy = await place('proxy', old.assetId);
      const soon = await place('original');
      const admin = caller();
      const input = {
        name: 'cold',
        toTier: 'near-line' as const,
        kinds: ['original' as const],
        rules: { unusedDays: 30 },
        aheadHours: 48,
        minDays: 7,
        enabled: true,
      };
      await assert.rejects(service.createTierPolicy(admin, input), /no default storage target/);
      const {
        id,
        version,
        channelId: _c,
        createdBy: _b,
        createdAt: _a,
        updatedAt: _u,
        ...t
      } = near;
      void [_c, _b, _a, _u];
      await service.updateTarget(admin, id, version, { ...t, isDefault: true });
      await assert.rejects(
        service.createTierPolicy(caller([{ id: 'r', permissions: ['asset:read'] }]), input),
        { name: 'Forbidden' },
      );
      const policy = await service.createTierPolicy(admin, input);

      assert.deepEqual(await service.planTiering('p'), { planned: 0, withoutTarget: 0 });
      clock.now += 31 * DAY;
      const fresh = await place('original');
      await service.recordUse(
        said(
          'schedule.updated',
          { scheduleId: ulid(), version: 1, media: [airing(soon.assetId, clock.now + DAY)] },
          new Date(clock.now).toISOString(),
        ),
      );
      await drain();
      assert.deepEqual(await service.planTiering('p'), { planned: 1, withoutTarget: 0 });
      assert.deepEqual(await service.planTiering('p'), { planned: 0, withoutTarget: 0 }, 'once');
      assert.equal(await store.plannedMoves(CH), 1);
      await service.work('w1', 5);
      await service.work('w1', 5);
      const tiers = async (...files: { id: string }[]) =>
        Promise.all(files.map(async (x) => (await store.file(x.id))!.storage.tier));
      assert.deepEqual(await tiers(old, proxy, soon, fresh), [
        'near-line',
        'online',
        'online',
        'online',
      ]);
      const queued = (await drain()).find(
        (e) =>
          e.type === 'audit.recorded' &&
          (e.payload as { action?: string }).action === 'file-operation.queued',
      )!;
      assert.match(JSON.stringify(queued.payload), /cold: not used for 30 days, since/);

      const off = await service.updateTierPolicy(admin, policy.id, 1, { ...input, enabled: false });
      assert.equal(off.version, 2);
      await assert.rejects(service.updateTierPolicy(admin, policy.id, 1, input), {
        name: 'Conflict',
      });
      const rival = caller([{ id: 'r', permissions: ['storage:admin'] }], 'ch99');
      await assert.rejects(service.tierPolicy(rival, policy.id), { name: 'NotFound' });
      assert.deepEqual(await service.tierPolicies(rival), []);
    });
  });

  test(`[${name}] TIERING: a planned move is asked again before the bytes leave, and after they are copied`, async () => {
    await withFixture(async (f) => {
      const { service, store, clock, base, faults } = f;
      const near = await f.second();
      const {
        id,
        version,
        channelId: _c,
        createdBy: _b,
        createdAt: _a,
        updatedAt: _u,
        ...t
      } = near;
      void [_c, _b, _a, _u];
      await service.updateTarget(caller(), id, version, { ...t, isDefault: true });
      await service.createTierPolicy(caller(), {
        name: 'cold',
        toTier: 'near-line',
        kinds: ['original'],
        rules: { unusedDays: 30 },
        aheadHours: 48,
        minDays: 7,
        enabled: true,
      });
      const { file } = await service.place(
        placement({ kind: 'original' }),
        bytes('the master'),
        () => true,
      );
      const scheduleId = ulid();
      let v = 0;
      const schedule = (media: object[]) =>
        service.recordUse(
          said(
            'schedule.updated',
            { scheduleId, version: ++v, media },
            new Date(clock.now).toISOString(),
          ),
        );
      const stayedOnline = async (): Promise<void> => {
        assert.equal((await store.file(file.id))!.storage.tier, 'online');
        assert.deepEqual(await filesUnder(join(base, 'second')), [], 'nothing left there');
        assert.equal((await filesUnder(join(base, 'online'))).length, 1);
      };
      clock.now += 31 * DAY;

      // Scheduled for tomorrow after it was planned.
      assert.equal(((await service.planTiering('p')) as { planned: number }).planned, 1);
      await schedule([airing(file.assetId, clock.now + DAY)]);
      let writes = 0;
      faults.onWrite = () => void writes++;
      await service.work('w1', 5);
      await stayedOnline();
      assert.equal(writes, 0, 'not even copied');
      assert.equal(await store.plannedMoves(CH), 0, 'and the plan is closed');

      // Scheduled while its bytes were being copied.
      await schedule([]);
      assert.equal(((await service.planTiering('p')) as { planned: number }).planned, 1);
      faults.afterWrite = async () => {
        delete faults.afterWrite;
        await schedule([airing(file.assetId, clock.now + DAY)]);
      };
      await service.work('w1', 5);
      assert.equal(writes, 1);
      await stayedOnline();

      await schedule([]);
      assert.equal(((await service.planTiering('p')) as { planned: number }).planned, 1);
      await service.work('w1', 5);
      assert.equal((await store.file(file.id))!.storage.tier, 'near-line');
    });
  });

  test(`[${name}] USE: a schedule's airings follow its latest version, a retention its latest word, each message once`, async () => {
    await withFixture(async (f) => {
      const { service, store } = f;
      const [a, b] = [ulid(), ulid()];
      const scheduleId = ulid();
      const t0 = Date.parse('2026-09-01T00:00:00.000Z');
      const at = (minutes: number) => new Date(t0 + minutes * 60_000).toISOString();
      const v = (version: number, media: string[], minutes = version) =>
        said(
          'schedule.updated',
          { scheduleId, version, media: media.map((m, i) => airing(m, t0 + i * 3_600_000)) },
          at(minutes),
        );
      const count = async (...ids: string[]) => (await store.airingsOf(CH, ids)).length;

      assert.equal(await service.recordUse(v(2, [a, b, a])), 'applied');
      assert.deepEqual([await count(a), await count(b)], [2, 1], 'every placement is an airing');
      await service.recordUse(v(1, [b, b, b]));
      assert.deepEqual(
        [await count(a), await count(b)],
        [2, 1],
        'an older version changes nothing',
      );
      const third = v(3, [b]);
      await service.recordUse(third);
      assert.deepEqual([await count(a), await count(b)], [0, 1]);
      assert.equal(await service.recordUse(third), 'duplicate');
      assert.deepEqual(await store.airingsOf('ch99', [b]), [], 'its channel only');
      const before = said(
        'schedule.updated',
        {
          scheduleId: ulid(),
          version: 1,
          items: [
            { itemId: ulid(), ...airing(a, t0) },
            { itemId: ulid(), start: at(0), end: at(60), live: true },
          ],
        },
        at(1),
      );
      await service.recordUse(before);
      assert.equal(await count(a), 1, 'an event from before `media` still says its programmes');

      const approve = (minutes: number, payload: object) =>
        service.recordUse(
          said('asset.approved', { assetId: a, approver: 'u', ...payload }, at(minutes)),
        );
      const rights = (minutes: number, allowedBroadcastCount: number | null) =>
        service.recordUse(
          said(
            'asset.updated',
            { assetId: a, changedFields: ['allowedBroadcastCount'], allowedBroadcastCount },
            at(minutes),
          ),
        );
      await rights(20, 5);
      await approve(10, { keepDuration: 'P30D', allowedBroadcastCount: 3 });
      assert.deepEqual(
        await store.retentionOf([a]),
        [{ assetId: a, keepDuration: 'P30D', allowedBroadcastCount: 5 }],
        'the approval is older than the edit, and says the keepDuration first',
      );
      await rights(30, null);
      await approve(40, {});
      assert.deepEqual(await store.retentionOf([a]), [{ assetId: a }], 'cleared is cleared');
      assert.equal(
        await service.recordUse(
          said('asset.updated', { assetId: a, changedFields: ['title'] }, at(50)),
        ),
        'ignored',
      );
      await assert.rejects(
        service.recordUse(said('schedule.updated', { version: 1 }, at(1))),
        /does not match its schema/,
      );
    });
  });

  test(`[${name}] PRE-RESTORE (EP-36.4): the rendition that airs comes back once near air and its own ETA say so, once`, async () => {
    await withFixture(async (f) => {
      const { service, store, clock, drain } = f;
      const { near, assetId, fileId } = await nearLined(f);
      const nothing = { started: 0, late: 0, withoutTarget: 0 };
      const scheduleId = ulid();
      let v = 0;
      const schedule = (...media: object[]) =>
        service.recordUse(
          said(
            'schedule.updated',
            { scheduleId, version: ++v, media },
            new Date(clock.now).toISOString(),
          ),
        );
      const HOUR = DAY / 24;
      const original = (start: number) => ({
        ...airing(assetId, start),
        renditionKind: 'original',
      });

      assert.deepEqual(await service.preRestore(), nothing, 'nothing airs');
      await schedule(airing(assetId, clock.now + HOUR));
      assert.deepEqual(
        await service.preRestore(),
        nothing,
        'the broadcast airs, not this original',
      );
      await schedule(original(clock.now - HOUR / 2));
      assert.deepEqual(await service.preRestore(), nothing, 'on air already');

      // An hour of delay on its target: due 49 hours before air, not 48.
      const { version, channelId: _c, createdBy: _b, createdAt: _a, updatedAt: _u, ...t } = near;
      void [_c, _b, _a, _u];
      await service.updateTarget(caller(), near.id, version, {
        ...t,
        restore: { delaySec: 3600, mbPerSec: 100 },
      });
      const start = clock.now + 50 * HOUR;
      await schedule(original(start));
      assert.deepEqual(await service.preRestore(), nothing, 'an hour too soon');
      clock.now += HOUR;
      await drain();
      const passes = await Promise.all([service.preRestore(), service.preRestore()]);
      assert.equal(passes[0]!.started + passes[1]!.started, 1, 'two replicas, one restore');
      assert.deepEqual(await service.preRestore(), nothing, 'once');

      const [request] = await store.openRestores(assetId);
      assert.equal(request!.requestedBy, 'hsm');
      assert.equal(request!.airsAt, new Date(start).toISOString());
      assert.deepEqual(
        request!.files.map((x) => x.fileId),
        [fileId],
      );
      assert.ok(!types(await drain()).includes('alert.raised'), 'in time: nobody is told');
      await service.work('w1', 1);
      assert.equal((await store.file(fileId))!.storage.tier, 'online');
    });
  });

  test(`[${name}] PRE-RESTORE: too late to make it is a critical alert; one given up is tried again in an hour`, async () => {
    await withFixture(async (f) => {
      const { service, clock, drain, faults } = f;
      const { near, assetId } = await nearLined(f);
      const { version, channelId: _c, createdBy: _b, createdAt: _a, updatedAt: _u, ...t } = near;
      void [_c, _b, _a, _u];
      await service.updateTarget(caller(), near.id, version, {
        ...t,
        restore: { delaySec: 7200, mbPerSec: 100 },
      });
      const start = clock.now + DAY / 24;
      await service.recordUse(
        said(
          'schedule.updated',
          {
            scheduleId: ulid(),
            version: 1,
            media: [
              { ...airing(assetId, start), renditionKind: 'original' },
              { ...airing(assetId, start + DAY), renditionKind: 'original' },
            ],
          },
          new Date(clock.now).toISOString(),
        ),
      );
      await drain();
      assert.deepEqual(await service.preRestore(), { started: 1, late: 1, withoutTarget: 0 });
      const alert = (await drain()).find((e) => e.type === 'alert.raised')!
        .payload as unknown as EventPayloads['alert.raised'];
      assert.equal(alert.kind, 'restore-late-for-air');
      assert.equal(alert.severity, 'critical');
      assert.match(alert.message, new RegExp(`after it airs at ${new Date(start).toISOString()}`));

      faults.onWrite = () => {
        throw new Error('the disk is gone');
      };
      for (let i = 0; i < 3; i++) {
        assert.equal(await service.work('w1', 1), 1);
        clock.now += 11 * 60_000;
      }
      delete faults.onWrite;
      assert.equal((await service.settleRestores()).failed, 1);
      const failed = (await drain()).filter((e) => e.type === 'alert.raised').at(-1)!
        .payload as unknown as EventPayloads['alert.raised'];
      assert.match(failed.message, /failed\. It airs at .* The reason: the disk is gone/);
      assert.equal((await service.preRestore()).started, 0, 'it rests');
      clock.now += DAY / 24;
      assert.deepEqual(await service.preRestore(), { started: 1, late: 0, withoutTarget: 0 });
    });
  });

  test(`[${name}] TASK LEASE: one replica at a time; its own renews; a dead one's is taken`, async () => {
    await withFixture(async ({ service, store, clock }) => {
      const at = (ms: number) => new Date(clock.now + ms).toISOString();
      assert.equal(await store.takeLease('t', 'a', at(0), at(1000)), true);
      assert.equal(await store.takeLease('t', 'b', at(500), at(1500)), false);
      assert.equal(await store.takeLease('t', 'a', at(900), at(1900)), true);
      assert.equal(await store.takeLease('t', 'b', at(1500), at(2500)), false);
      assert.equal(await store.takeLease('t', 'b', at(1901), at(2900)), true);
      assert.notEqual(await service.planTiering('a'), 'busy');
      assert.equal(await service.planTiering('b'), 'busy');
    });
  });

  /** Where a copy's bytes are on disk, to spoil them behind the ledger's back. */
  const onDisk = (base: string, dir: string, path: string) => join(base, dir, ...path.split('/'));
  const sweepAll = async (service: HsmService): Promise<string[]> => {
    const outcomes: string[] = [];
    for (let i = 0; i < 20; i++) {
      const { outcome } = await service.sweepNext('w1');
      if (outcome === 'idle') return outcomes;
      outcomes.push(outcome);
    }
    throw new Error(`the sweep does not end: ${outcomes.join(', ')}`);
  };
  /** An online file with a replica on `second`. */
  async function replicated(f: Fixture, text = 'the master') {
    const target = await f.second();
    const { file } = await f.service.place(
      placement({ kind: 'original' }),
      bytes(text),
      () => true,
    );
    await f.service.requestOperation(
      { kind: 'copy', fileId: file.id, toTargetId: target.id },
      'test',
    );
    await f.service.work('w1', 1);
    await f.drain();
    const [replica] = await f.store.replicasOf(file.id);
    return { file, target, replica: replica! };
  }

  test(`[${name}] SWEEP (EP-36.5): every copy is read once a month, primary and replica, and says so; nothing else changes`, async () => {
    await withFixture(async (f) => {
      const { service, store, clock, drain } = f;
      const { file, target } = await replicated(f);
      assert.deepEqual(await sweepAll(service), [], 'both were written today');
      clock.now += 31 * DAY;
      const { version } = (await store.file(file.id))!;
      assert.equal((await service.sweepNext('w1')).outcome, 'verified');
      assert.equal((await service.sweepNext('w2')).outcome, 'busy', 'one replica sweeps');
      assert.deepEqual(await sweepAll(service), ['verified'], 'the other copy, and no copy twice');

      const at = new Date(clock.now).toISOString();
      const after = (await store.file(file.id))!;
      assert.equal(after.lastVerifiedAt, at);
      assert.equal(after.version, version, 'an operation under way keeps its compare-and-set');
      assert.equal((await store.replicasOf(file.id))[0]!.lastVerifiedAt, at);
      const events = await drain();
      assert.deepEqual(types(events), ['checksum.verified', 'checksum.verified']);
      for (const e of events) assert.ok(validatePayload(e.type, e.payload).valid);
      assert.deepEqual(
        events.map((e) => [e.payload['targetId'], e.payload['replica']]).sort(),
        [
          [file.storage.targetId, false],
          [target.id, true],
        ].sort(),
      );
      clock.now += 29 * DAY;
      assert.deepEqual(await sweepAll(service), []);
      clock.now += 2 * DAY;
      assert.deepEqual(await sweepAll(service), ['verified', 'verified'], 'and again next month');
    });
  });

  test(`[${name}] SWEEP: a corrupt primary is quarantined, and repaired from its good replica`, async () => {
    await withFixture(async (f) => {
      const { service, store, base, clock, drain } = f;
      const { file, replica } = await replicated(f);
      const bad = onDisk(base, 'online', file.storage.path);
      await writeFile(bad, 'the mastor');
      clock.now += 31 * DAY;
      assert.deepEqual((await sweepAll(service)).sort(), ['corrupt', 'verified']);
      assert.equal((await store.file(file.id))!.storage.status, 'quarantined');
      const events = await drain();
      const mismatch = events.find((e) => e.type === 'checksum.mismatch')!;
      assert.ok(validatePayload(mismatch.type, mismatch.payload).valid);
      assert.equal(
        (mismatch.payload['actual'] as { value: string }).value,
        sha('the mastor'),
        'what was found is said',
      );
      const alert = events.find((e) => e.type === 'alert.raised')!
        .payload as unknown as EventPayloads['alert.raised'];
      assert.deepEqual([alert.kind, alert.severity], ['checksum-mismatch', 'critical']);
      assert.match(alert.message, /repaired from one of its other copies \(1\)/);

      assert.equal(await service.queueRepairs('w1'), 1);
      assert.equal(await service.queueRepairs('w1'), 0, 'once');
      assert.equal(await service.work('w1', 5, 'restore'), 1, 'it does not wait behind moves');
      const repaired = (await store.file(file.id))!;
      assert.equal(repaired.storage.status, 'available');
      assert.equal(repaired.storage.targetId, file.storage.targetId);
      assert.notEqual(repaired.storage.path, file.storage.path, 'never written over');
      assert.equal(
        (await readFile(onDisk(base, 'online', repaired.storage.path))).toString(),
        'the master',
      );
      assert.deepEqual(
        (await store.replicasOf(file.id)).map((r) => r.path),
        [replica.path],
        'the replica stays',
      );
      const done = await drain();
      assert.equal(
        done.find((e) => e.type === 'file.moved')!.payload['path'],
        repaired.storage.path,
      );
      assert.ok(done.some((e) => e.payload['action'] === 'file.repaired'));
      await service.work('w1', 5);
      assert.equal(
        (await filesUnder(join(base, 'online'))).length,
        1,
        'the corrupt bytes are gone',
      );
    });
  });

  test(`[${name}] SWEEP: with no other copy a corrupt file stays quarantined, and the alert says what is left to do`, async () => {
    await withFixture(async ({ service, store, base, clock, drain }) => {
      const { file } = await service.place(placement(), bytes('the proxy'), () => true);
      await rm(onDisk(base, 'online', file.storage.path));
      await drain();
      clock.now += 31 * DAY;
      assert.deepEqual(await sweepAll(service), ['corrupt'], 'missing bytes are a mismatch');
      assert.equal((await store.file(file.id))!.storage.status, 'quarantined');
      const alert = (await drain()).find((e) => e.type === 'alert.raised')!
        .payload as unknown as EventPayloads['alert.raised'];
      assert.match(alert.message, /its bytes are missing\. There is no other copy/);
      assert.equal(await service.queueRepairs('w1'), 0);
    });
  });

  test(`[${name}] SWEEP: a corrupt replica is dropped and made again; the file is never touched`, async () => {
    await withFixture(async (f) => {
      const { service, store, base, clock, drain } = f;
      const { file, replica, target } = await replicated(f);
      await writeFile(onDisk(base, 'second', replica.path), 'rot');
      clock.now += 31 * DAY;
      assert.deepEqual((await sweepAll(service)).sort(), ['corrupt', 'verified']);
      assert.equal((await store.file(file.id))!.storage.status, 'available');
      assert.deepEqual(await store.replicasOf(file.id), []);
      const alert = (await drain()).find((e) => e.type === 'alert.raised')!
        .payload as unknown as EventPayloads['alert.raised'];
      assert.equal(alert.severity, 'warning');
      assert.match(alert.message, /storage target "second", is corrupt: .* being made again/);
      for (let i = 0; i < 3; i++) await service.work('w1', 5);
      const [again] = await store.replicasOf(file.id);
      assert.equal(again!.targetId, target.id);
      assert.deepEqual(
        await filesUnder(join(base, 'second')),
        [onDisk(base, 'second', again!.path)],
        'the corrupt one is gone',
      );
    });
  });

  test(`[${name}] SWEEP: a faulty read is not a faulty file, and storage that is down says nothing of its files`, async () => {
    await withFixture(async (f) => {
      const { service, store, clock, drain, faults } = f;
      const { file, target } = await replicated(f);
      const status = async () => (await store.file(file.id))!.storage.status;
      clock.now += 31 * DAY;

      // The online target reads one wrong answer, then the right one.
      let reads = 0;
      faults.onRead = (t) =>
        t.id === file.storage.targetId && ++reads === 1 ? bytes('noise') : undefined;
      let step = await service.sweepNext('w1');
      while (step.copy?.replica) step = await service.sweepNext('w1');
      assert.equal(step.outcome, 'verified');
      assert.match(step.reason!, /hash to/, 'and it is told');
      assert.equal(reads, 2);
      assert.equal(await status(), 'available');
      await sweepAll(service);
      await drain();

      // Storage that is down: left alone with all it holds, while the rest goes on.
      clock.now += 31 * DAY;
      faults.down = file.storage.targetId;
      faults.onRead = (t) => {
        if (t.id === file.storage.targetId) throw new Error('timed out');
      };
      assert.deepEqual((await sweepAll(service)).sort(), ['target-down', 'verified']);
      assert.equal(await status(), 'available');
      assert.ok(!types(await drain()).includes('alert.raised'));

      // It answers again, but this one copy cannot be read: someone is told, and it is tried again
      // tomorrow.
      delete faults.down;
      clock.now += 11 * 60_000;
      assert.deepEqual(await sweepAll(service), ['unreadable']);
      assert.equal(await status(), 'available', 'no proof against the file');
      const alert = (await drain()).find((e) => e.type === 'alert.raised')!
        .payload as unknown as EventPayloads['alert.raised'];
      assert.deepEqual([alert.kind, alert.severity], ['copy-unreadable', 'warning']);
      delete faults.onRead;
      assert.deepEqual(await sweepAll(service), []);
      clock.now += 2 * DAY;
      assert.deepEqual(await sweepAll(service), ['verified']);

      // An archive is not thawed for this: the copy is there, and nothing claims its bytes were read.
      clock.now += 31 * DAY;
      faults.thaw = { state: 'thawing', asked: 0 };
      const last = (await store.replicasOf(file.id))[0]!.lastVerifiedAt;
      assert.deepEqual((await sweepAll(service)).sort(), ['archived', 'verified']);
      assert.equal(faults.thaw.asked, 0);
      const [archived] = await store.replicasOf(file.id);
      assert.equal(archived!.targetId, target.id);
      assert.equal(archived!.lastVerifiedAt, last);
    });
  });

  test(`[${name}] SWEEP: a file moved while it is read is not called corrupt`, async () => {
    await withFixture(async (f) => {
      const { service, store, clock, drain, faults } = f;
      const near = await f.second();
      const { file } = await service.place(
        placement({ kind: 'original' }),
        bytes('the master'),
        () => true,
      );
      clock.now += 31 * DAY;
      await service.requestOperation(
        { kind: 'move', fileId: file.id, toTargetId: near.id },
        'test',
      );
      await drain();
      faults.onRead = async (t) => {
        if (t.id !== file.storage.targetId) return;
        delete faults.onRead;
        await service.work('w2', 1); // the move commits
        await service.work('w2', 1); // and the bytes being read are released
      };
      assert.equal((await service.sweepNext('w1')).outcome, 'changed');
      const after = (await store.file(file.id))!;
      assert.deepEqual([after.storage.tier, after.storage.status], ['near-line', 'available']);
      assert.ok(!types(await drain()).includes('checksum.mismatch'));
    });
  });

  test(`[${name}] REPAIR: the next replica when the first is no good; none at all is a critical alert, tried again in a day`, async () => {
    await withFixture(async (f) => {
      const { service, store, base, clock, drain, faults } = f;
      const { file, replica } = await replicated(f);
      await mkdir(join(base, 'third'), { recursive: true });
      const third = await service.createTarget(
        caller(),
        {
          name: 'third',
          tier: 'offline',
          kind: 'fs',
          root: join(base, 'third'),
          isDefault: false,
          enabled: true,
        },
        false,
      );
      await service.requestOperation(
        { kind: 'copy', fileId: file.id, toTargetId: third.id },
        'test',
      );
      await service.work('w1', 1);
      const spoil = async () => {
        const { path } = (await store.file(file.id))!.storage;
        await writeFile(onDisk(base, 'online', path), 'rot');
        clock.now += 31 * DAY;
      };

      // The near-line copy is on storage that does not answer: the offline one does.
      await spoil();
      faults.onRead = (t) => {
        if (t.id === replica.targetId) throw new Error('timed out');
      };
      faults.down = replica.targetId;
      await sweepAll(service);
      assert.equal(await service.queueRepairs('w1'), 1);
      await service.work('w1', 1);
      assert.equal((await store.file(file.id))!.storage.status, 'available');
      delete faults.onRead;
      delete faults.down;

      // Both copies are bad, and not yet known to be.
      await spoil();
      await service.work('w1', 5);
      await service.requestOperation(
        { kind: 'move', fileId: file.id, toTargetId: third.id },
        'test',
      );
      const paths = Object.fromEntries(
        (await store.replicasOf(file.id)).map((r) => [r.targetId, r.path]),
      );
      await writeFile(onDisk(base, 'second', paths[replica.targetId]!), 'rot');
      await writeFile(onDisk(base, 'third', paths[third.id]!), 'rot');
      await service.work('w1', 1);
      assert.equal(
        (await store.file(file.id))!.storage.status,
        'quarantined',
        'a move finds it as a sweep does',
      );
      await drain();
      assert.equal(await service.queueRepairs('w1'), 1);
      await service.work('w1', 1);
      const alert = (await drain()).find((e) => e.type === 'alert.raised')!
        .payload as unknown as EventPayloads['alert.raised'];
      assert.deepEqual([alert.kind, alert.severity], ['repair-failed', 'critical']);
      assert.equal(await service.queueRepairs('w1'), 0, 'it rests');
      clock.now += DAY + 1;
      assert.equal(await service.queueRepairs('w1'), 1);
    });
  });

  test(`[${name}] LEASE: a worker that outlived its lease cannot remove what the next one committed`, async () => {
    await withFixture(async (f) => {
      const { service, store, clock, base, faults } = f;
      const { fileId, assetId } = await nearLined(f);
      await service.requestRestore(librarian, assetId);
      // The first worker writes, then sleeps past its lease before it can commit.
      let wake!: () => void;
      let written!: () => void;
      const asleep = new Promise<void>((resolve) => (wake = resolve));
      const wrote = new Promise<void>((resolve) => (written = resolve));
      faults.afterWrite = async () => {
        delete faults.afterWrite;
        written();
        await asleep;
      };
      const stale = service.work('w1', 1);
      await wrote;
      clock.now += 60_000;
      await service.work('w2', 1); // takes the lapsed lease back
      clock.now += 60_000;
      assert.equal(await service.work('w2', 1), 1);
      assert.equal((await store.file(fileId))!.storage.tier, 'online');
      wake();
      await stale;
      const { stream } = await service.content(CH, assetId, 'original');
      const back: Buffer[] = [];
      for await (const c of stream) back.push(c as Buffer);
      assert.equal(Buffer.concat(back).toString(), 'the master', 'the committed bytes are there');
      assert.equal((await filesUnder(join(base, 'online'))).length, 1, 'and only those');
    });
  });

  test(`[${name}] a CORRUPT source is quarantined and alerted, never copied`, async () => {
    await withFixture(async ({ service, store, base, drain, second }) => {
      const { file } = await service.place(placement(), bytes('good bytes'), () => true);
      const target = await second();
      // The bytes rot on disk behind the ledger's back.
      await writeFile(join(base, 'online', ...file.storage.path.split('/')), 'rotten bytes');
      await drain();
      const op = await service.requestOperation(
        { kind: 'copy', fileId: file.id, toTargetId: target.id },
        'test',
      );
      await service.work('w1', 10);
      const after = await service.operation(op.id);
      assert.equal(after.state, 'dead-letter', 'a corrupt source is no retry');
      assert.match(after.error!, /does not match its checksum/);
      assert.equal((await store.file(file.id))!.storage.status, 'quarantined');
      assert.deepEqual(await store.replicasOf(file.id), []);
      assert.deepEqual(await filesUnder(join(base, 'second')), [], 'the bad copy is removed');
      const alert = (await drain()).find((e) => e.type === 'alert.raised')!
        .payload as unknown as EventPayloads['alert.raised'];
      assert.deepEqual(
        [alert.kind, alert.severity, alert.subjectRef],
        ['checksum-mismatch', 'critical', { entityType: 'file', entityId: file.id }],
      );
    });
  });

  test(`[${name}] DELETE: the row stays for audit, leaves the live set, and its bytes and replicas are released`, async () => {
    await withFixture(async ({ service, store, base, second }) => {
      const input = placement();
      const { file } = await service.place(input, bytes('to be deleted'), () => true);
      const target = await second();
      await service.requestOperation(
        { kind: 'copy', fileId: file.id, toTargetId: target.id },
        'test',
      );
      await service.work('w1', 10);
      await service.requestOperation({ kind: 'delete', fileId: file.id }, 'test');
      await service.work('w1', 10); // the delete, then the two releases it queued
      await service.work('w1', 10);
      const row = (await store.file(file.id))!;
      assert.ok(row.deletedAt, 'kept, marked deleted');
      assert.equal(await store.liveFile(input.assetId, 'proxy'), undefined);
      assert.deepEqual(await service.location(caller(), input.assetId), []);
      assert.deepEqual(await filesUnder(join(base, 'online')), []);
      assert.deepEqual(await filesUnder(join(base, 'second')), []);
      // The (asset, kind) is free again.
      assert.equal((await service.place(input, bytes('reborn'), () => true)).outcome, 'created');
    });
  });

  test(`[${name}] PURGE (EP-24.6 ◆): asset.deleted deletes EVERY live file of the asset, once — its channel's only`, async () => {
    await withFixture(async ({ service, store, base, second, drain }) => {
      const assetId = ulid();
      const proxy = await service.place(placement({ assetId }), bytes('proxy bytes'), () => true);
      const broadcast = await service.place(
        placement({ assetId, kind: 'broadcast' }),
        bytes('broadcast bytes'),
        () => true,
      );
      const target = await second();
      await service.requestOperation(
        { kind: 'copy', fileId: proxy.file.id, toTargetId: target.id },
        'test',
      );
      const neighbour = await service.place(placement(), bytes('another asset'), () => true);
      await service.work('w1', 10);
      await drain();

      const purge = (channelId: string) => {
        const env = buildEnvelope({
          type: 'asset.deleted',
          channelId,
          payload: { assetId, reason: 'rejected-retention', deletedAt: '2026-10-01T10:00:00.000Z' },
        });
        return { id: env.messageId, subject: `atlas.${channelId}.asset.deleted`, body: env };
      };
      // The same asset id announced from another channel is not this channel's asset.
      assert.equal(await service.purgeAsset(purge('ch99')), 0);
      const msg = purge(CH);
      assert.equal(await service.purgeAsset(msg), 2);
      assert.equal(await service.purgeAsset(msg), 'duplicate', 'a redelivery queues nothing');

      const queued = (await drain())
        .filter((e) => e.type === 'audit.recorded')
        .map((e) => e.payload as unknown as EventPayloads['audit.recorded'])
        .filter((a) => a.action === 'file-operation.queued');
      assert.equal(queued.length, 2, 'each delete audited as it is queued');

      for (let i = 0; i < 4; i++) await service.work('w1', 10); // the deletes, then their releases
      assert.deepEqual(await store.filesOf(CH, assetId), [], 'no live file of the asset is left');
      for (const f of [proxy.file, broadcast.file]) assert.ok((await store.file(f.id))?.deletedAt);
      assert.deepEqual(await filesUnder(join(base, 'second')), [], 'the replica went too');
      const left = await filesUnder(join(base, 'online'));
      assert.equal(left.length, 1, 'only the neighbouring asset is left');
      assert.equal((await store.file(neighbour.file.id))?.deletedAt, undefined);
    });
  });

  test(`[${name}] RETRY: a failure retries with backoff and dead-letters after ${3}; a lapsed lease is taken back`, async () => {
    await withFixture(async ({ service, store, clock, faults, second }) => {
      const { file } = await service.place(placement(), bytes('flaky'), () => true);
      const target = await second();
      faults.onWrite = () => {
        throw new Error('the NAS went away');
      };
      const op = await service.requestOperation(
        { kind: 'copy', fileId: file.id, toTargetId: target.id },
        'test',
      );
      await service.work('w1', 10);
      let now = await service.operation(op.id);
      assert.deepEqual([now.state, now.attempts], ['failed', 1]);
      assert.equal(now.retryAt, new Date(clock.now + 30_000).toISOString());
      assert.equal(await service.work('w1', 10), 0, 'not before retryAt');
      clock.now += 30_000;
      await service.work('w1', 10);
      clock.now += 60_000;
      await service.work('w1', 10);
      now = await service.operation(op.id);
      assert.deepEqual([now.state, now.attempts], ['dead-letter', 3]);

      // A worker that died holding a lease: the lease lapses and the next tick takes it back.
      delete faults.onWrite;
      const op2 = await service.requestOperation(
        { kind: 'copy', fileId: file.id, toTargetId: target.id },
        'test',
      );
      await store.transaction((tx) =>
        tx.putOperation(
          {
            ...op2,
            state: 'running',
            attempts: 1,
            holder: 'w-dead',
            leaseUntil: new Date(clock.now + 30_000).toISOString(),
          },
          'queued',
        ),
      );
      assert.equal(await service.work('w1', 10), 0, 'a live lease is left alone');
      clock.now += 31_000;
      await service.work('w1', 10);
      const taken = await service.operation(op2.id);
      assert.equal(taken.state, 'failed');
      assert.match(taken.error!, /the worker holding it stopped/);
      clock.now += 30_000;
      await service.work('w1', 10);
      assert.equal((await service.operation(op2.id)).state, 'completed');
    });
  });

  // --- EP-31.7 ◆: playout exports -----------------------------------------------------------------------

  const REWRITE = { playoutRoot: '\\\\playout\\media', pathStyle: 'windows' as const };
  const admin = caller([{ id: 'cfg', permissions: ['config:admin'] }]);

  /** Two destinations, their shares mounted, and `count` broadcast files in storage. */
  async function readyToSend(f: Fixture, count = 2): Promise<FileEntry[]> {
    for (const at of ['mcr-a', 'mcr-b']) await mkdir(f.share(at), { recursive: true });
    await f.service.putSetting(
      admin,
      'export.destinations',
      {
        level: 'deployment',
        value: 'mcr-a /storage/export/mcr-a ch12\nmcr-b /storage/export/mcr-b ch12',
      },
      undefined,
    );
    const files: FileEntry[] = [];
    for (let i = 0; i < count; i++) {
      const { file } = await f.service.place(
        placement({ kind: 'broadcast', technical: { fileType: 'mxf', durationSec: 10 } }),
        bytes(`programme ${i}`),
        () => true,
      );
      files.push(file);
    }
    await f.drain();
    return files;
  }

  /** One more broadcast file, the destinations being set. */
  async function readyToSendMore(f: Fixture): Promise<FileEntry[]> {
    const technical = { fileType: 'mxf', durationSec: 10 };
    const { file } = await f.service.place(
      placement({ kind: 'broadcast', technical }),
      bytes('one more programme'),
      () => true,
    );
    return [file];
  }

  /** What Scheduling asks for once HSM has said where each file will be. */
  async function exportOf(
    f: Fixture,
    files: FileEntry[],
    over: Partial<ExportRequest> = {},
  ): Promise<ExportRequest> {
    const answers = await f.service.playoutFiles({
      channelId: CH,
      destination: 'mcr-a',
      pathRewrite: REWRITE,
      files: files.map(({ assetId, kind }) => ({ assetId, kind })),
    });
    return {
      id: ulid(),
      channelId: CH,
      scheduleId: ulid(),
      destination: 'mcr-a',
      format: 'mcrlist',
      pathRewrite: REWRITE,
      playlist: { name: 'ch12-2026-10-02.MCRlist', text: '<mcrs_playlist/>\n' },
      files: answers.map((a) => ({
        assetId: a.assetId,
        kind: a.kind,
        sha256: a.sha256!,
        path: a.path!,
      })),
      ...over,
    };
  }

  /** Run what is due and settle, until neither has anything to do. */
  async function runExports(f: Fixture): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const ran = await f.service.work('w1', 50, 'export');
      const { completed, failed } = await f.service.settleExports();
      const due = await f.store.operationsDue(new Date(f.clock.now).toISOString(), 1, 'export');
      if (ran + completed + failed + due.length === 0) return;
    }
    assert.fail('the exports never came to rest');
  }

  const PLAYLIST = join('ch12', 'ch12-2026-10-02.MCRlist');

  test(`[${name}] EXPORT (EP-31.7 ◆): every file is there, with the time the playlist states, before the playlist is`, async () => {
    await withFixture(async (f) => {
      const files = await readyToSend(f);
      const request = await exportOf(f, files);
      const order: string[] = [];
      f.faults.afterExportWrite = async (key) => void order.push(key);
      const accepted = await f.service.requestExport(request, ulid());
      assert.equal(accepted.state, 'copying');
      assert.deepEqual(await f.service.requestExport(request), accepted, 'asked again: the same');
      await assert.rejects(
        f.service.requestExport({ ...request, scheduleId: ulid() }),
        (err: unknown) => (err as { status?: number }).status === 409,
      );

      // A lane of its own: neither of the other loops takes it.
      assert.equal(await f.service.work('w1', 50, 'restore'), 0);
      assert.equal(await f.service.work('w1', 50, 'other'), 0);
      assert.equal(await f.service.work('w1', 1, 'export'), 1);
      assert.deepEqual(await f.service.settleExports(), { completed: 0, failed: 0 });
      assert.equal((await f.store.playoutExport(request.id))!.state, 'copying', 'one is not all');
      f.clock.now += 90_000;
      await runExports(f);

      assert.equal(order.at(-1), 'ch12/ch12-2026-10-02.MCRlist', 'the playlist is last');
      assert.equal(order.length, files.length + 1);
      assert.equal(await readFile(join(f.share('mcr-a'), PLAYLIST), 'utf8'), '<mcrs_playlist/>\n');
      for (const [i, asked] of request.files.entries()) {
        // The path the playlist carries, walked from the playout's root on the share itself.
        assert.ok(asked.path.startsWith('\\\\playout\\media\\'));
        const place = asked.path.slice('\\\\playout\\media\\'.length).split('\\');
        const there = join(f.share('mcr-a'), ...place);
        assert.equal(await readFile(there, 'utf8'), `programme ${i}`);
        assert.equal((await stat(there)).mtime.toISOString(), files[i]!.createdAt);
      }
      const done = (await f.store.playoutExport(request.id))!;
      assert.equal(done.state, 'completed');

      const events = await f.drain();
      for (const e of events)
        assert.deepEqual(validatePayload(e.type, e.payload).errors, [], e.type);
      const completed = events.filter((e) => e.type === 'playout.export.completed');
      assert.equal(completed.length, 1);
      assert.deepEqual(completed[0]!.payload, {
        scheduleId: request.scheduleId,
        exportId: request.id,
        destination: 'mcr-a',
        format: 'mcrlist',
        fileCount: 2,
        sizeBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
        durationSeconds: 90,
      });
      const actions = events
        .filter((e) => e.type === 'audit.recorded')
        .map((e) => e.payload as { entityType: string; action: string })
        .filter((p) => p.entityType === 'playout-export')
        .map((p) => p.action);
      assert.deepEqual(actions, ['playout-export.requested', 'playout-export.completed']);
      assert.ok(!types(events).includes('file.moved'), 'the ledger did not change');
      for (const file of files) assert.deepEqual(await f.store.file(file.id), file);
    });
  });

  test(`[${name}] EXPORT: sent again, a file that is there is read and not copied; a damaged one is copied over`, async () => {
    await withFixture(async (f) => {
      const files = await readyToSend(f);
      const first = await exportOf(f, files);
      await f.service.requestExport(first);
      await runExports(f);
      const keys = (await f.store.playoutExport(first.id))!.files.map((x) => x.key);
      const damaged = join(f.share('mcr-a'), ...keys[1]!.split('/'));
      const { mtime } = await stat(damaged);
      await writeFile(damaged, 'PROGRAMME 1'); // the same size and time, other bytes
      await utimes(damaged, mtime, mtime);

      const order: string[] = [];
      f.faults.afterExportWrite = async (key) => void order.push(key);
      const again = await exportOf(f, files, {
        playlist: { name: 'ch12-2026-10-02.MCRlist', text: '<mcrs_playlist version="2"/>\n' },
      });
      await f.service.requestExport(again);
      await runExports(f);
      assert.deepEqual(order, [keys[1], 'ch12/ch12-2026-10-02.MCRlist']);
      assert.equal(await readFile(damaged, 'utf8'), 'programme 1');
      assert.match(await readFile(join(f.share('mcr-a'), PLAYLIST), 'utf8'), /version="2"/);
    });
  });

  test(`[${name}] EXPORT: refused whole when a file is not the one the playlist means, or not where it says`, async () => {
    await withFixture(async (f) => {
      const files = await readyToSend(f);
      const good = await exportOf(f, files);
      const [one, two] = good.files as [ExportRequest['files'][0], ExportRequest['files'][0]];
      const refused = async (over: Partial<ExportRequest>, reason: RegExp, status = 409) => {
        await assert.rejects(f.service.requestExport({ ...good, ...over }), (err: unknown) => {
          assert.match((err as Error).message, reason);
          assert.equal((err as { status?: number }).status, status);
          return true;
        });
      };
      await refused({ files: [one, { ...two, sha256: 'f'.repeat(64) }] }, /was replaced/);
      await refused({ files: [{ ...one, path: `${one.path}x` }, two] }, /would be at/);
      await refused({ files: [one, { ...two, assetId: ulid() }] }, /is not in storage/);
      await refused({ channelId: 'ch99' }, /not an export destination for channel ch99/, 422);
      await refused({ destination: 'mcr-z' }, /mcr-z is not an export destination/, 422);
      const near = await f.second();
      await f.service.requestOperation(
        { kind: 'move', fileId: files[1]!.id, toTargetId: near.id },
        'test',
      );
      await f.service.work('w1', 10, 'other');
      await refused({}, new RegExp(`${two.assetId} is available on near-line storage`));
      assert.equal(await f.store.playoutExport(good.id), undefined);
      assert.deepEqual(await filesUnder(join(f.base, 'export')), [], 'nothing was copied');
    });
  });

  test(`[${name}] EXPORT: one file that cannot be sent fails it: the old playlist stays, and an alert says why`, async () => {
    await withFixture(async (f) => {
      const files = await readyToSend(f);
      await f.service.requestExport(await exportOf(f, files));
      await runExports(f);
      await f.drain();
      const second = await exportOf(f, files, {
        destination: 'mcr-a',
        playlist: { name: 'ch12-2026-10-02.MCRlist', text: 'never to be seen' },
      });
      await f.service.requestExport(second);
      // Replaced between the request and the copy: not the bytes the playlist was written from.
      await f.service.place(
        placement({
          assetId: files[0]!.assetId,
          kind: 'broadcast',
          technical: { fileType: 'mxf' },
        }),
        bytes('another cut'),
        () => true,
      );
      await runExports(f);
      const failed = (await f.store.playoutExport(second.id))!;
      assert.equal(failed.state, 'failed');
      assert.match(failed.error!, new RegExp(`${files[0]!.assetId}: the file was replaced`));
      assert.equal(await readFile(join(f.share('mcr-a'), PLAYLIST), 'utf8'), '<mcrs_playlist/>\n');
      const events = await f.drain();
      for (const e of events)
        assert.deepEqual(validatePayload(e.type, e.payload).errors, [], e.type);
      const event = events.find((e) => e.type === 'playout.export.failed')!;
      assert.equal((event.payload as { exportId: string }).exportId, second.id);
      const alert = events.find((e) => e.type === 'alert.raised')!.payload as {
        kind: string;
        severity: string;
      };
      assert.deepEqual([alert.kind, alert.severity], ['playout-export-failed', 'critical']);
    });
  });

  test(`[${name}] EXPORT: a corrupt source is quarantined, and its bytes are never put in place`, async () => {
    await withFixture(async (f) => {
      const files = await readyToSend(f);
      const request = await exportOf(f, files);
      await f.service.requestExport(request);
      f.faults.onRead = (_target, key) =>
        key === files[0]!.storage.path ? bytes('something else') : undefined;
      await runExports(f);
      assert.equal((await f.store.playoutExport(request.id))!.state, 'failed');
      assert.equal((await f.store.file(files[0]!.id))!.storage.status, 'quarantined');
      const sent = (await filesUnder(f.share('mcr-a'))).map((p) => p.split(/[\\/]/).at(-1)!);
      assert.equal(sent.length, 1, 'the other file alone, and no playlist');
      assert.ok(sent[0]!.startsWith(files[1]!.assetId));
    });
  });

  test(`[${name}] EXPORT VERIFIED (EP-31.9 ◆): a copy that reads back wrong is never put in place, and is tried again`, async () => {
    await withFixture(async (f) => {
      const files = await readyToSend(f, 1);
      const request = await exportOf(f, files);
      const [key] = [`ch12/${request.files[0]!.path.split('\\').at(-1)!}`];
      let bad = 1;
      const read: string[] = [];
      f.faults.onReadBack = (at) => {
        read.push(at);
        return bad-- > 0 ? bytes('a flipped bit') : undefined;
      };
      await f.service.requestExport(request);
      assert.equal(await f.service.work('w1', 5, 'export'), 1);
      const op = (await f.store.playoutExport(request.id))!.files[0]!.operationId;
      assert.match((await f.service.operation(op)).error!, /reads back as/);
      assert.deepEqual(await filesUnder(f.share('mcr-a')), [], 'not there, nor a part of it');
      assert.equal(
        (await f.store.file(files[0]!.id))!.storage.status,
        'available',
        'the stored file is not to blame',
      );
      f.clock.now += 11 * 60_000;
      await runExports(f);
      assert.equal((await f.store.playoutExport(request.id))!.state, 'completed');
      assert.deepEqual(read, [key, key, 'ch12/ch12-2026-10-02.MCRlist'], 'the playlist too');

      // A share that always gives back something else: the export fails, and the old list stays.
      const again = await exportOf(f, await readyToSendMore(f), {
        playlist: { name: 'ch12-2026-10-02.MCRlist', text: 'never to be seen' },
      });
      f.faults.onReadBack = () => bytes('a flipped bit');
      await f.service.requestExport(again);
      for (let i = 0; i < 3; i++) {
        await f.service.work('w1', 5, 'export');
        f.clock.now += 11 * 60_000;
      }
      assert.deepEqual(await f.service.settleExports(), { completed: 0, failed: 1 });
      assert.match((await f.store.playoutExport(again.id))!.error!, /reads back as/);
      assert.equal(await readFile(join(f.share('mcr-a'), PLAYLIST), 'utf8'), '<mcrs_playlist/>\n');
    });
  });

  test(`[${name}] EXPORT VERIFIED: a file gone from the share, or not keeping its time, stops the playlist that names it`, async () => {
    await withFixture(async (f) => {
      const files = await readyToSend(f, 3);
      const send = async (over: Partial<ExportRequest> = {}) => {
        const request = await exportOf(f, files, over);
        await f.service.requestExport(request);
        return request;
      };
      const first = await send();
      const there = (await f.store.playoutExport(first.id))!.files.map((x) =>
        join(f.share('mcr-a'), ...x.key.split('/')),
      );
      await f.service.work('w1', 5, 'export');
      await f.service.settleExports();
      // Copied, and the playlist queued: now somebody tidies the share, and touches another file.
      await rm(there[0]!);
      await writeFile(there[1]!, 'cut short');
      await runExports(f);
      const failed = (await f.store.playoutExport(first.id))!;
      assert.equal(failed.state, 'failed');
      assert.match(failed.error!, /^the playlist: 2 of its files were removed or changed/);
      for (const file of files.slice(0, 2)) assert.ok(failed.error!.includes(file.assetId));
      assert.ok(!failed.error!.includes(files[2]!.assetId));
      await assert.rejects(stat(join(f.share('mcr-a'), PLAYLIST)), /ENOENT/);
      const events = await f.drain();
      assert.equal(events.filter((e) => e.type === 'alert.raised').length, 1);

      // Sent again, what is missing is copied and what is damaged is copied over.
      const second = await send();
      await runExports(f);
      assert.equal((await f.store.playoutExport(second.id))!.state, 'completed');

      // A share that takes the time it is given and keeps its own.
      await rm(there[2]!);
      f.faults.afterExportWrite = async (key) => {
        await utimes(join(f.share('mcr-a'), ...key.split('/')), new Date(0), new Date(0));
      };
      const third = await send({ playlist: { name: 'ch12-2026-10-02.MCRlist', text: 'unseen' } });
      await runExports(f);
      const refused = (await f.store.playoutExport(third.id))!;
      assert.match(refused.error!, /did not keep the size and time/);
      assert.equal(await readFile(join(f.share('mcr-a'), PLAYLIST), 'utf8'), '<mcrs_playlist/>\n');
    });
  });

  test(`[${name}] EXPORT: a share that is not mounted is retried, never made; a destination taken away is refused`, async () => {
    await withFixture(async (f) => {
      const files = await readyToSend(f, 1);
      const request = await exportOf(f, files, { destination: 'mcr-b' });
      await rm(f.share('mcr-b'), { recursive: true });
      await f.service.requestExport(request);
      for (let attempt = 1; attempt <= 3; attempt++) {
        assert.equal(await f.service.work('w1', 5, 'export'), 1, `attempt ${attempt}`);
        f.clock.now += 11 * 60_000;
      }
      assert.deepEqual(await f.service.settleExports(), { completed: 0, failed: 1 });
      await assert.rejects(stat(f.share('mcr-b')), /ENOENT/);

      const other = await exportOf(f, files);
      await f.service.requestExport(other);
      const { version } = (await f.store.setting('export.destinations', 'deployment', ''))!;
      await f.service.putSetting(
        admin,
        'export.destinations',
        { level: 'deployment', value: 'mcr-b /storage/export/mcr-b ch12' },
        version,
      );
      await runExports(f);
      const refused = (await f.store.playoutExport(other.id))!;
      assert.equal(refused.state, 'failed');
      assert.match(refused.error!, /mcr-a is not an export destination/);
      assert.deepEqual(await filesUnder(f.share('mcr-a')), []);
    });
  });

  test(`[${name}] EXPORT: a newer one takes over the playlist, and waits for the older one's writer to stop`, async () => {
    await withFixture(async (f) => {
      const files = await readyToSend(f, 1);
      const older = await exportOf(f, files, {
        playlist: { name: 'ch12-2026-10-02.MCRlist', text: 'older' },
      });
      const newer = await exportOf(f, files, {
        playlist: { name: 'ch12-2026-10-02.MCRlist', text: 'newer' },
      });
      await f.service.requestExport(older);
      await f.service.work('w1', 1, 'export');
      await f.service.settleExports();
      assert.equal((await f.store.playoutExport(older.id))!.state, 'publishing');
      await f.drain();

      // The older playlist is on its way when the newer export comes: its write ends late.
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      let arrived: () => void = () => undefined;
      const writing = new Promise<void>((resolve) => (arrived = resolve));
      f.faults.afterExportWrite = async () => {
        arrived();
        await held;
      };
      const late = f.service.work('w-old', 1, 'export');
      await writing;
      f.faults.afterExportWrite = undefined as never;
      await f.service.requestExport(newer);
      assert.equal(await f.service.work('w-new', 1, 'export'), 1, 'its file, there already');
      await f.service.settleExports();
      assert.equal((await f.store.playoutExport(newer.id))!.state, 'copying', 'still waiting');
      release();
      await late;
      await runExports(f);

      assert.equal((await f.store.playoutExport(newer.id))!.state, 'completed');
      assert.equal(await readFile(join(f.share('mcr-a'), PLAYLIST), 'utf8'), 'newer');
      const old = (await f.store.playoutExport(older.id))!;
      assert.equal(old.state, 'failed');
      assert.match(old.error!, new RegExp(`a newer export, ${newer.id}`));
      const events = await f.drain();
      assert.equal(events.filter((e) => e.type === 'playout.export.failed').length, 1);
      assert.ok(!types(events).includes('alert.raised'), 'no one is waiting for the older one');
    });
  });

  test(`[${name}] EXPORT: two asked for one playlist at once leave one open`, async () => {
    await withFixture(async (f) => {
      const files = await readyToSend(f, 1);
      const both = [await exportOf(f, files), await exportOf(f, files)];
      await Promise.all(both.map((request) => f.service.requestExport(request)));
      const open = await f.store.openPlayoutExports();
      assert.equal(open.length, 1);
      await runExports(f);
      const states = [];
      for (const { id } of both) states.push((await f.store.playoutExport(id))!.state);
      assert.deepEqual(states.sort(), ['completed', 'failed']);
    });
  });

  test(`[${name}] LEASE: two workers never run one operation`, async () => {
    await withFixture(async ({ service, second }) => {
      const { file } = await service.place(placement(), bytes('once'), () => true);
      const target = await second();
      const op = await service.requestOperation(
        { kind: 'copy', fileId: file.id, toTargetId: target.id },
        'test',
      );
      const [a, b] = await Promise.all([service.work('w1', 1), service.work('w2', 1)]);
      assert.equal(a + b, 1);
      assert.equal((await service.operation(op.id)).state, 'completed');
    });
  });

  test(`[${name}] TARGETS: one default per scope and tier, roots inside the base, platform-wide behind an unscoped grant, audited`, async () => {
    await withFixture(async ({ service, store, base, online, drain }) => {
      await drain();
      const admin = caller([
        { id: 'a', permissions: ['storage:admin'], scope: { channelIds: [CH] } },
      ]);
      await mkdir(join(base, 'ch12-online'), { recursive: true });
      const own = await service.createTarget(
        admin,
        {
          name: 'ch12 online',
          tier: 'online',
          kind: 'fs',
          root: join(base, 'ch12-online'),
          isDefault: true,
          enabled: true,
        },
        false,
      );
      assert.equal(own.channelId, CH);
      // The channel's own default wins for its placements; the platform's stays the platform's.
      assert.equal((await store.defaultTarget(CH, 'online'))!.id, own.id);
      assert.equal((await store.defaultTarget('ch99', 'online'))!.id, online.id);

      await mkdir(join(base, 'ch12-b'), { recursive: true });
      const next = await service.createTarget(
        admin,
        {
          name: 'ch12 b',
          tier: 'online',
          kind: 'fs',
          root: join(base, 'ch12-b'),
          isDefault: true,
          enabled: true,
        },
        false,
      );
      assert.equal((await store.defaultTarget(CH, 'online'))!.id, next.id);
      assert.equal((await store.target(own.id))!.isDefault, false, 'the previous default yields');

      await assert.rejects(
        service.createTarget(
          admin,
          {
            name: 'p',
            tier: 'online',
            kind: 'fs',
            root: join(base, 'x'),
            isDefault: false,
            enabled: true,
          },
          true,
        ),
        /unscoped storage:admin/,
      );
      await assert.rejects(
        service.createTarget(
          admin,
          {
            name: 'gone',
            tier: 'online',
            kind: 'fs',
            root: join(base, 'does-not-exist'),
            isDefault: false,
            enabled: true,
          },
          false,
        ),
        /not writable/,
      );
      await assert.rejects(
        service.updateTarget(admin, next.id, 1, {
          name: 'x',
          tier: 'near-line',
          kind: 'fs',
          root: next.root!,
          isDefault: false,
          enabled: true,
        }),
        /tier cannot change/,
      );
      await assert.rejects(
        service.updateTarget(admin, next.id, 7, {
          name: 'x',
          tier: 'online',
          kind: 'fs',
          root: next.root!,
          isDefault: true,
          enabled: true,
        }),
        /not at version 7/,
      );
      await assert.rejects(
        service.target(caller(undefined, 'ch99'), own.id),
        /not found|storage target/i,
      );
      await assert.rejects(
        service.targets(caller([{ id: 'r', permissions: ['asset:read'] }])),
        /storage:admin/,
      );

      const audits = (await drain())
        .filter((e) => e.type === 'audit.recorded')
        .map((e) => e.payload as unknown as EventPayloads['audit.recorded'])
        .filter((a) => a.entityType === 'storage-target');
      assert.deepEqual(
        audits.map((a) => a.action),
        ['storage-target.created', 'storage-target.updated', 'storage-target.created'],
      );
      assert.equal(JSON.stringify(audits).includes('secret'), false);
    });
  });

  test(`[${name}] LOCATION: asset:read on files, strictly, in the caller's channel`, async () => {
    await withFixture(async ({ service }) => {
      const input = placement();
      const { file } = await service.place(input, bytes('located'), () => true);
      const found = await service.location(caller(), input.assetId);
      assert.deepEqual(
        found.map((f) => f.file.id),
        [file.id],
      );
      assert.deepEqual(await service.location(caller(undefined, 'ch99'), input.assetId), []);
      await assert.rejects(
        service.location(
          caller([{ id: 'c', permissions: ['asset:read'], fieldGroups: ['core'] }]),
          input.assetId,
        ),
        /asset:read/,
      );
      await assert.rejects(
        service.location(
          caller([
            { id: 'cat', permissions: ['asset:read'], scope: { categoryPaths: ['/news/'] } },
          ]),
          input.assetId,
        ),
        /asset:read|category/,
      );
    });
  });
}
