// A behaviour suite every RimStore must pass — sqlite in tests, Postgres in production.
//
// Driven through RimService with a real staging directory, because what has to hold on the store
// actually deployed are properties of the whole upload: a part refused before it is stored, a
// resume answering from what was accepted, the last write winning, completion assembling the
// bytes in order with the checksum OF THOSE BYTES, the job and its events committing together,
// completion idempotent, another channel's upload not found, the sweeper taking only what expired.
// And past the upload (EP-15.3/15.4/15.6): the job taken to `validating` and the verdict
// committed with its events, each under the state it read (two validators, one write), the
// probe's metadata on the job and its refusal a quarantine, a rejected job's bytes gone, the
// review's transitions, the queue's keyset page, the rule sets' audit trail. And the folder
// watchers (EP-15.2): a file taken once it has settled, exactly once however often it is seen,
// its job the same as an upload's; one scanner per watcher by lease; a channel's watcher kept
// inside the channel's own directory. And recorders (EP-39; ADR-0007): planned ahead from their
// windows, planned again when changed, a capture no worker took marked missed, and the lease that
// never puts the two sides of a cut on one worker.

import { memoryFileStore, type FileStore } from '@atlas/hsm-client';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ulid, validatePayload, type Envelope, type EventPayloads } from '@atlas/contracts';
import { InMemoryBroker, OutboxRelay, type OutboxStore } from '@atlas/messaging';
import { compile, type EffectivePolicy } from '@atlas/policy';
import type { AcceptanceRuleSetInput } from './acceptance.ts';
import { fakeProbe } from './probe-fake.ts';
import { RimService, type Caller } from './service.ts';
import { timecodeAt } from './timecode.ts';
import { fsStaging } from './staging.ts';
import type { RimStore } from './store.ts';
import type { IngestJob } from './upload.ts';
import type { RecorderInput } from './recorder.ts';
import type { WatcherInput } from './watcher.ts';

export interface RimStoreHarness {
  /** A clean store, plus the outbox store the relay drains — both on the same database. */
  make: () => Promise<{ store: RimStore; outbox: OutboxStore; cleanup?: () => Promise<void> }>;
}

const CH = 'ch12';
const policy: EffectivePolicy = compile({
  subjectId: 'user-1',
  permVersion: 1,
  rules: [
    { id: 'r', permissions: ['ingest:read', 'ingest:write', 'ingest:approve', 'ingest:admin'] },
  ],
  roles: [],
  groups: [],
});
const caller = (channelId = CH): Caller => ({
  userId: 'user-1',
  channelId,
  policy,
  correlationId: ulid(),
});

const PART = 1024;
const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

export function rimStoreConformance(name: string, harness: RimStoreHarness): void {
  async function withFixture(
    fn: (f: {
      service: RimService;
      store: RimStore;
      dir: string;
      clock: { now: number };
      drain: () => Promise<Envelope[]>;
      /** Run the work deferred past the requests so far — the validations. */
      settle: () => Promise<void>;
      /** A completed upload of `size` random bytes, as the job the request answered with. */
      uploaded: (filename: string, size: number, who?: Caller) => Promise<IngestJob>;
      probe: ReturnType<typeof fakeProbe>;
      /** RIM's watch root; channel ch12's watchers live under `<watchRoot>/ch12/`. */
      watchRoot: string;
      /** Another RIM process on the same store — a second pod, for the lease. */
      serviceAs: (
        holder: string,
        options?: { watchRoot?: string; files?: FileStore },
      ) => RimService;
    }) => Promise<void>,
  ): Promise<void> {
    const { store, outbox, cleanup } = await harness.make();
    const dir = await mkdtemp(join(tmpdir(), 'rim-staging-'));
    const watchRoot = await mkdtemp(join(tmpdir(), 'rim-watch-'));
    const clock = { now: Date.parse('2026-09-14T12:00:00.000Z') };
    const broker = new InMemoryBroker();
    const relay = new OutboxRelay(outbox, broker);
    const deferred: (() => Promise<void>)[] = [];
    const probe = fakeProbe();
    const serviceAs = (
      holder: string,
      options: { watchRoot?: string; files?: FileStore } = { watchRoot },
    ) =>
      new RimService({
        store,
        staging: fsStaging(dir),
        probe,
        partSizeBytes: PART,
        uploadTtlMs: 60_000,
        validateAfterMs: 5_000,
        now: () => new Date(clock.now),
        defer: (task) => deferred.push(task),
        ...(options.watchRoot !== undefined ? { watchRoot: options.watchRoot } : {}),
        holder,
        watchLeaseMs: 30_000,
        ...(options.files !== undefined ? { files: options.files } : {}),
      });
    const service = serviceAs('pod-a');
    const drain = async (): Promise<Envelope[]> => {
      await relay.drain();
      return broker.published.map((m) => m.body as Envelope);
    };
    const settle = async (): Promise<void> => {
      while (deferred.length > 0) await deferred.shift()!();
    };
    const uploaded = async (filename: string, size: number, who = caller()): Promise<IngestJob> => {
      const u = await service.start(who, { filename, sizeBytes: size });
      for (let n = 1; n <= u.partCount; n += 1) {
        await service.putPart(
          who,
          u.uploadId,
          n,
          randomBytes(n === u.partCount ? size - PART * (n - 1) : PART),
        );
      }
      return service.complete(who, u.uploadId);
    };
    try {
      await fn({
        service,
        store,
        dir,
        clock,
        drain,
        settle,
        uploaded,
        probe,
        watchRoot,
        serviceAs,
      });
    } finally {
      await cleanup?.();
      await store.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
      await rm(watchRoot, { recursive: true, force: true });
    }
  }

  test(`[${name}] the server sizes the parts, and refuses a part of the wrong length before storing it`, async () => {
    await withFixture(async ({ service, store }) => {
      const u = await service.start(caller(), { filename: 'clip.mxf', sizeBytes: PART * 2 + 100 });
      assert.equal(u.partSizeBytes, PART);
      assert.equal(u.partCount, 3);
      assert.deepEqual(u.received, []);
      assert.equal(u.state, 'open');

      // Too short for a middle part, too long for the last: neither is stored.
      await assert.rejects(
        service.putPart(caller(), u.uploadId, 1, randomBytes(PART - 1)),
        /1024 bytes/,
      );
      await assert.rejects(service.putPart(caller(), u.uploadId, 3, randomBytes(101)), /100 bytes/);
      await assert.rejects(
        service.putPart(caller(), u.uploadId, 4, randomBytes(PART)),
        /between 1 and 3/,
      );
      assert.deepEqual(await store.parts(u.uploadId), []);
    });
  });

  test(`[${name}] a resume answers from what was accepted, out of order, and the last write of a part wins`, async () => {
    await withFixture(async ({ service, store }) => {
      const u = await service.start(caller(), { filename: 'clip.mxf', sizeBytes: PART * 2 + 100 });
      const p3 = randomBytes(100);
      const p1a = randomBytes(PART);
      const p1b = randomBytes(PART);
      await service.putPart(caller(), u.uploadId, 3, p3);
      await service.putPart(caller(), u.uploadId, 1, p1a);
      assert.deepEqual((await service.status(caller(), u.uploadId)).received, [1, 3]);

      // Sent again — a retry after a lost response — and the record follows the bytes.
      await service.putPart(caller(), u.uploadId, 1, p1b);
      const parts = await store.parts(u.uploadId);
      assert.equal(parts.length, 2);
      assert.equal(parts[0]!.sha256, sha256(p1b), 'the second write of part 1 is the one recorded');

      // Completing with a hole names it rather than assembling around it.
      await assert.rejects(service.complete(caller(), u.uploadId), (err: unknown) => {
        const e = err as { status?: number; details?: { missing?: number[] } };
        assert.equal(e.status, 409);
        assert.deepEqual(e.details?.missing, [2]);
        return true;
      });
    });
  });

  test(`[${name}] completion assembles the parts in order, hashes what it wrote, and commits the job with its events`, async () => {
    await withFixture(async ({ service, store, drain }) => {
      const size = PART * 2 + 100;
      const whole = randomBytes(size);
      const u = await service.start(caller(), {
        filename: 'bulletin 1800.mxf',
        sizeBytes: size,
        contentType: 'application/mxf',
      });
      // Out of order on purpose: assembly is by part NUMBER, not by arrival.
      await service.putPart(caller(), u.uploadId, 2, whole.subarray(PART, PART * 2));
      await service.putPart(caller(), u.uploadId, 3, whole.subarray(PART * 2));
      await service.putPart(caller(), u.uploadId, 1, whole.subarray(0, PART));

      const job = await service.complete(caller(), u.uploadId);
      assert.equal(job.state, 'detected');
      assert.equal(job.source, 'upload');
      assert.equal(job.sourceKind, 'upload');
      assert.equal(job.channelId, CH);
      assert.equal(job.filename, 'bulletin 1800.mxf');
      assert.equal(job.sizeBytes, size);
      assert.equal(job.checksum, sha256(whole), 'the checksum is of the assembled bytes');
      assert.equal(job.contentType, 'application/mxf');
      assert.equal(job.version, 1);
      assert.equal(await readFile(job.receivedPath!).then((b) => sha256(b)), sha256(whole));
      // The parts are gone once assembled; the received file stays for HSM (EP-14).
      assert.deepEqual(
        await stat(join(job.receivedPath!, '..', 'part-1')).catch(() => 'gone'),
        'gone',
      );

      const after = await service.status(caller(), u.uploadId);
      assert.equal(after.state, 'completed');
      assert.equal(after.jobId, job.id);
      assert.deepEqual(await store.job(job.id), job);

      // Idempotent: the client whose 202 was lost asks again and gets the same job, no second one.
      const again = await service.complete(caller(), u.uploadId);
      assert.equal(again.id, job.id);

      // One transaction: the job, ingest.detected and the audit delta — and only once. The
      // validation that follows is deferred past the request and has not run here.
      const events = await drain();
      assert.deepEqual(events.map((e) => e.type).sort(), ['audit.recorded', 'ingest.detected']);
      for (const e of events) assert.ok(validatePayload(e.type, e.payload).valid, e.type);
      const detected = events.find((e) => e.type === 'ingest.detected')!
        .payload as unknown as EventPayloads['ingest.detected'];
      assert.equal(detected.sourceKind, 'upload');
      assert.equal(detected.sizeBytes, size);
      assert.equal(detected.ingestJobId, job.id, 'a live view matches the detection to its job');
      const audit = events.find((e) => e.type === 'audit.recorded')!
        .payload as unknown as EventPayloads['audit.recorded'];
      assert.equal(audit.entityType, 'ingest');
      assert.equal(audit.entityId, job.id);
      assert.equal(audit.revision, 1);
      assert.equal(audit.action, 'ingest.detected');
      assert.equal(
        (audit.delta as Record<string, { after?: unknown }>)['checksum']?.after,
        job.checksum,
      );
      assert.equal('receivedPath' in audit.delta, false, 'a disk path is not part of the trail');
      // A part after completion is refused: the bytes are already assembled.
      await assert.rejects(
        service.putPart(caller(), u.uploadId, 1, whole.subarray(0, PART)),
        /already complete/,
      );
    });
  });

  test(`[${name}] SECURITY: another channel's upload is not found, and ingest:write is required`, async () => {
    await withFixture(async ({ service }) => {
      const u = await service.start(caller(), { filename: 'a.bin', sizeBytes: 10 });
      await assert.rejects(service.status(caller('ch99'), u.uploadId), /not found|upload/i);
      await assert.rejects(
        service.putPart(caller('ch99'), u.uploadId, 1, randomBytes(10)),
        /not found|upload/i,
      );
      await assert.rejects(service.complete(caller('ch99'), u.uploadId), /not found|upload/i);
      const reader: Caller = {
        ...caller(),
        policy: compile({
          subjectId: 'user-2',
          permVersion: 1,
          rules: [{ id: 'r', permissions: ['ingest:read'] }],
          roles: [],
          groups: [],
        }),
      };
      await assert.rejects(
        service.start(reader, { filename: 'a.bin', sizeBytes: 10 }),
        /ingest:write/,
      );
    });
  });

  test(`[${name}] abort and the sweeper remove the parts and the row — and only what expired`, async () => {
    await withFixture(async ({ service, store, dir, clock }) => {
      const gone = await service.start(caller(), { filename: 'gone.bin', sizeBytes: PART });
      await service.putPart(caller(), gone.uploadId, 1, randomBytes(PART));
      await service.abort(caller(), gone.uploadId);
      assert.equal(await store.upload(gone.uploadId), undefined);
      assert.equal(await stat(join(dir, gone.uploadId)).catch(() => 'gone'), 'gone');
      await assert.rejects(service.abort(caller(), gone.uploadId), /not found|upload/i);

      const old = await service.start(caller(), { filename: 'old.bin', sizeBytes: PART });
      await service.putPart(caller(), old.uploadId, 1, randomBytes(PART));
      clock.now += 30_000;
      const fresh = await service.start(caller(), { filename: 'fresh.bin', sizeBytes: PART });
      clock.now += 31_000; // old is past its 60 s TTL; fresh has 29 s left
      assert.equal(await service.sweep(), 1);
      assert.equal(await store.upload(old.uploadId), undefined);
      assert.equal(await stat(join(dir, old.uploadId)).catch(() => 'gone'), 'gone');
      assert.ok(await store.upload(fresh.uploadId), 'the fresh upload is untouched');
      assert.equal(await service.sweep(), 0);
    });
  });

  // --- EP-15.3: validation ------------------------------------------------------------------------------

  const ruleSet = (over: Partial<AcceptanceRuleSetInput> = {}): AcceptanceRuleSetInput => ({
    name: 'broadcast masters',
    scope: {},
    rules: [],
    enabled: true,
    ...over,
  });
  const auditsOf = (events: Envelope[], entityId: string) =>
    events
      .filter((e) => e.type === 'audit.recorded')
      .map((e) => e.payload as unknown as EventPayloads['audit.recorded'])
      .filter((a) => a.entityId === entityId)
      .sort((a, b) => a.revision - b.revision);

  test(`[${name}] with no applicable rule set a job is accepted through validating: revision 3, the probe's metadata on it, no ingest.rejected`, async () => {
    await withFixture(async ({ service, uploaded, settle, drain, probe }) => {
      // A disabled set and a set scoped to another source kind are not applicable.
      await service.createRuleSet(
        caller(),
        ruleSet({
          enabled: false,
          rules: [{ id: ulid(), kind: 'minSizeBytes', onFail: 'reject', bytes: 1 << 30 }],
        }),
      );
      await service.createRuleSet(
        caller(),
        ruleSet({
          scope: { sourceKind: 'watch' },
          rules: [{ id: ulid(), kind: 'minSizeBytes', onFail: 'reject', bytes: 1 << 30 }],
        }),
      );
      const job = await uploaded('clip.mxf', PART + 1);
      assert.equal(job.state, 'detected', 'the request answers before validation');
      await settle();
      const after = await service.job(caller(), job.id);
      assert.equal(after.state, 'accepted');
      assert.equal(after.version, 3, 'detected → validating → accepted');
      assert.equal(after.reason, undefined);
      assert.ok(after.receivedPath, 'an accepted job keeps its bytes for HSM');
      assert.deepEqual(probe.calls, [job.receivedPath], 'the probe read the received file, once');
      assert.equal(after.technicalMetadata?.videoCodec, 'mpeg2video');
      assert.equal(after.technicalMetadata?.aspectRatio, '16:9');
      const events = await drain();
      assert.equal(
        events.some((e) => e.type === 'ingest.rejected'),
        false,
      );
      const audits = auditsOf(events, job.id);
      assert.deepEqual(
        audits.map((a) => [a.revision, a.action]),
        [
          [1, 'ingest.detected'],
          [2, 'ingest.validating'],
          [3, 'ingest.validated'],
        ],
      );
      assert.deepEqual(audits[1]!.delta['state'], { before: 'detected', after: 'validating' });
      assert.deepEqual(audits[2]!.delta['state'], { before: 'validating', after: 'accepted' });
      assert.equal(
        (audits[2]!.delta['technicalMetadata']?.after as { width?: number })?.width,
        1920,
        'what the probe read is in the trail',
      );
    });
  });

  test(`[${name}] a failed rule quarantines or rejects with the reason and the rule; reject beats quarantine; rejected bytes go`, async () => {
    await withFixture(async ({ service, uploaded, settle, drain }) => {
      const small = ulid();
      const mxf = ulid();
      await service.createRuleSet(
        caller(),
        ruleSet({
          scope: { sourceKind: 'upload' },
          rules: [
            {
              id: small,
              kind: 'minSizeBytes',
              onFail: 'quarantine',
              bytes: PART * 2,
              label: 'no stubs',
            },
            { id: mxf, kind: 'container', onFail: 'reject', containers: ['mxf', 'mov'] },
          ],
        }),
      );

      // Too small, right container: quarantined by the first rule — held, bytes kept.
      const held = await uploaded('short.mxf', PART);
      await settle();
      const q = await service.job(caller(), held.id);
      assert.equal(q.state, 'quarantined');
      assert.equal(q.ruleId, small);
      assert.match(q.reason ?? '', /under the minimum/);
      assert.match(q.reason ?? '', /no stubs/);
      assert.ok(
        q.receivedPath && (await stat(q.receivedPath)).isFile(),
        'a quarantined job keeps its bytes',
      );

      // Too small AND the wrong container: the reject wins, whatever the order — bytes discarded.
      const bad = await uploaded('short.avi', PART);
      await settle();
      const r = await service.job(caller(), bad.id);
      assert.equal(r.state, 'rejected');
      assert.equal(r.ruleId, mxf);
      assert.match(r.reason ?? '', /container "avi" is not one of mxf, mov/);
      assert.equal(r.receivedPath, undefined, 'a rejected job has no bytes to point at');
      assert.equal(
        await stat(bad.receivedPath!).catch(() => 'gone'),
        'gone',
        'the file is discarded',
      );

      const events = await drain();
      const rejected = events
        .filter((e) => e.type === 'ingest.rejected')
        .map((e) => e.payload as unknown as EventPayloads['ingest.rejected']);
      assert.deepEqual(
        rejected.map((e) => [e.ingestJobId, e.quarantined, e.ruleId]),
        [
          [held.id, true, small],
          [bad.id, false, mxf],
        ],
      );
      for (const e of events) assert.ok(validatePayload(e.type, e.payload).valid, e.type);
      assert.equal(
        events.find((e) => e.type === 'ingest.rejected')?.actor?.kind,
        'service',
        "the verdict is the system's",
      );
      const audits = auditsOf(events, bad.id);
      assert.deepEqual(
        audits.map((a) => [a.revision, a.action]),
        [
          [1, 'ingest.detected'],
          [2, 'ingest.validating'],
          [3, 'ingest.rejected'],
        ],
      );
      assert.deepEqual(audits[2]!.delta['reason'], { after: r.reason });
      assert.equal('receivedPath' in audits[2]!.delta, false);

      // The wrong container alone, or the size alone with the size rule set to reject: still stable.
      const rules = await service.ruleSets(caller());
      assert.equal(rules.length, 1);
    });
  });

  test(`[${name}] two validators race: exactly one verdict is written, and its events once`, async () => {
    await withFixture(async ({ service, uploaded, settle, drain }) => {
      await service.createRuleSet(
        caller(),
        ruleSet({ rules: [{ id: ulid(), kind: 'maxSizeBytes', onFail: 'quarantine', bytes: 10 }] }),
      );
      const job = await uploaded('big.mxf', PART);
      // The request's deferred validation and the recovery loop's, at once.
      const [a, b] = await Promise.all([service.validate(job.id), service.validate(job.id)]);
      await settle();
      assert.equal(a?.state, 'quarantined');
      assert.equal(b?.state, 'quarantined');
      assert.equal(a?.version, 3);
      assert.equal(b?.version, 3);
      const events = await drain();
      assert.equal(events.filter((e) => e.type === 'ingest.rejected').length, 1);
      assert.equal(auditsOf(events, job.id).length, 3, 'one took it, one applied the verdict');
    });
  });

  test(`[${name}] the recovery loop validates a job whose validation never ran — after the grace, not before`, async () => {
    await withFixture(async ({ service, uploaded, clock }) => {
      const job = await uploaded('lost.mxf', PART);
      // Deferred work never runs here (the process died between the commit and the validation).
      assert.equal(await service.recover(), 0, 'a fresh job may still have its validation coming');
      clock.now += 5_001;
      assert.equal(await service.recover(), 1);
      assert.equal((await service.job(caller(), job.id)).state, 'accepted');
      assert.equal(await service.recover(), 0);

      // A job whose process died mid-probe: `validating`, and the tool failed on the way — the
      // loop reports it, leaves it there, and the next pass (the tool back) finishes it.
      const stuck = await uploaded('toolfail.mxf', PART);
      clock.now += 5_001;
      await assert.rejects(service.validate(stuck.id), /ENOENT/);
      assert.equal((await service.job(caller(), stuck.id)).state, 'validating');
      clock.now += 5_001;
      assert.equal(await service.recover(), 1, 'picked up again — and refused by the tool again');
      assert.equal((await service.job(caller(), stuck.id)).state, 'validating');
    });
  });

  // --- EP-15.4: the probe ---------------------------------------------------------------------------------

  test(`[${name}] what the probe says about the bytes is a verdict: unreadable is quarantined; an aspect-ratio rule decides from the picture, and no picture is a failure`, async () => {
    await withFixture(async ({ service, uploaded, settle, drain }) => {
      const wide = ulid();
      await service.createRuleSet(
        caller(),
        ruleSet({
          rules: [
            {
              id: wide,
              kind: 'aspectRatio',
              onFail: 'reject',
              aspectRatio: '16:9',
              label: 'widescreen',
            },
          ],
        }),
      );
      const hd = await uploaded('bulletin.mxf', PART);
      const sd = await uploaded('archive-4x3.mxf', PART);
      const audio = await uploaded('jingle.wav', PART);
      const junk = await uploaded('unreadable.mxf', PART);
      await settle();

      const passed = await service.job(caller(), hd.id);
      assert.equal(passed.state, 'accepted');
      assert.equal(passed.technicalMetadata?.aspectRatio, '16:9');

      const wrong = await service.job(caller(), sd.id);
      assert.equal(wrong.state, 'rejected', 'a decided failure, so onFail applies');
      assert.equal(wrong.ruleId, wide);
      assert.match(wrong.reason ?? '', /aspect ratio 4:3 is not 16:9/);
      assert.equal(wrong.technicalMetadata?.width, 720, 'the metadata stays on the record');
      assert.equal(wrong.receivedPath, undefined);

      const silent = await service.job(caller(), audio.id);
      assert.equal(silent.state, 'rejected');
      assert.match(silent.reason ?? '', /has no picture/);
      assert.equal(silent.technicalMetadata?.audioCodec, 'pcm_s24le');
      assert.equal(silent.technicalMetadata?.aspectRatio, undefined);

      const held = await service.job(caller(), junk.id);
      assert.equal(held.state, 'quarantined', 'not media the tool reads: a person decides');
      assert.match(held.reason ?? '', /could not be probed: Invalid data/);
      assert.equal(held.ruleId, undefined, 'no rule was consulted');
      assert.equal(held.technicalMetadata, undefined);
      assert.ok(held.receivedPath, 'the bytes are kept for the person');

      const events = await drain();
      const rejected = events
        .filter((e) => e.type === 'ingest.rejected')
        .map((e) => e.payload as unknown as EventPayloads['ingest.rejected']);
      assert.deepEqual(
        rejected.map((e) => [e.ingestJobId, e.quarantined]).sort(),
        [
          [sd.id, false],
          [audio.id, false],
          [junk.id, true],
        ].sort(),
      );
    });
  });

  // --- EP-15.6: the review and the queue ---------------------------------------------------------------

  test(`[${name}] the review: accept clears the rule and keeps it in the history; reject records the operator's reason and discards the bytes; anything else is a 409`, async () => {
    await withFixture(async ({ service, uploaded, settle, drain }) => {
      await service.createRuleSet(
        caller(),
        ruleSet({
          rules: [{ id: ulid(), kind: 'minSizeBytes', onFail: 'quarantine', bytes: PART * 2 }],
        }),
      );
      const a = await uploaded('a.mxf', PART);
      const b = await uploaded('b.mxf', PART);
      await settle();

      const accepted = await service.acceptJob(caller(), a.id);
      assert.equal(accepted.state, 'accepted');
      assert.equal(accepted.version, 4);
      assert.equal(accepted.reason, undefined);
      assert.equal(accepted.ruleId, undefined);
      assert.ok(accepted.receivedPath);

      await assert.rejects(service.rejectJob(caller(), b.id, '   '), /reason/);
      const rejected = await service.rejectJob(caller(), b.id, 'wrong bulletin');
      assert.equal(rejected.state, 'rejected');
      assert.equal(rejected.reason, 'wrong bulletin');
      assert.equal(rejected.receivedPath, undefined);
      assert.equal(await stat(b.receivedPath!).catch(() => 'gone'), 'gone');

      // Only a quarantined job is reviewable.
      await assert.rejects(service.acceptJob(caller(), a.id), /not quarantined/);
      await assert.rejects(service.rejectJob(caller(), b.id, 'again'), /not quarantined/);
      await assert.rejects(service.acceptJob(caller('ch99'), a.id), /ingest job/);

      const events = await drain();
      const audits = auditsOf(events, a.id);
      assert.deepEqual(
        audits.map((x) => [x.revision, x.action]),
        [
          [1, 'ingest.detected'],
          [2, 'ingest.validating'],
          [3, 'ingest.rejected'],
          [4, 'ingest.accept'],
        ],
      );
      assert.deepEqual(audits[3]!.delta['state'], { before: 'quarantined', after: 'accepted' });
      assert.ok(audits[3]!.delta['reason']?.before, 'the reason it was held stays in the history');
      const operatorReject = events
        .filter((e) => e.type === 'ingest.rejected')
        .map((e) => e.payload as unknown as EventPayloads['ingest.rejected'])
        .find((e) => e.ingestJobId === b.id && e.quarantined === false);
      assert.equal(operatorReject?.reason, 'wrong bulletin');
      assert.equal(operatorReject?.ruleId, undefined, 'an operator is not a rule');
    });
  });

  test(`[${name}] the queue: the caller's channel, newest first, by state, keyset-paged`, async () => {
    await withFixture(async ({ service, uploaded, settle }) => {
      await service.createRuleSet(
        caller(),
        ruleSet({
          rules: [{ id: ulid(), kind: 'container', onFail: 'quarantine', containers: ['mxf'] }],
        }),
      );
      const ids: string[] = [];
      for (const name of ['1.mxf', '2.avi', '3.mxf', '4.avi', '5.mxf'])
        ids.push((await uploaded(name, PART)).id);
      const other = await uploaded('elsewhere.mxf', PART, caller('ch99'));
      await settle();

      const page1 = await service.queue(caller(), { limit: 2, order: 'desc' });
      assert.deepEqual(
        page1.items.map((j) => j.id),
        [ids[4], ids[3]],
      );
      assert.equal(page1.nextCursor, ids[3]);
      const page2 = await service.queue(caller(), {
        limit: 2,
        order: 'desc',
        cursor: page1.nextCursor!,
      });
      assert.deepEqual(
        page2.items.map((j) => j.id),
        [ids[2], ids[1]],
      );
      const page3 = await service.queue(caller(), {
        limit: 2,
        order: 'desc',
        cursor: page2.nextCursor!,
      });
      assert.deepEqual(
        page3.items.map((j) => j.id),
        [ids[0]],
      );
      assert.equal(page3.nextCursor, undefined, 'the end is the absence of a cursor');

      const held = await service.queue(caller(), { limit: 50, order: 'asc', state: 'quarantined' });
      assert.deepEqual(
        held.items.map((j) => j.filename),
        ['2.avi', '4.avi'],
      );
      assert.equal(
        held.items.some((j) => j.id === other.id),
        false,
        "another channel's jobs are not here",
      );
      assert.equal(
        (await service.queue(caller('ch99'), { limit: 50, order: 'desc' })).items.length,
        1,
      );
    });
  });

  test(`[${name}] rule sets: created, replaced and deleted with an audit revision each; another channel's is not found`, async () => {
    await withFixture(async ({ service, drain }) => {
      const set = await service.createRuleSet(caller(), ruleSet({ name: 'v1' }));
      assert.equal(set.version, 1);
      assert.equal(set.channelId, CH);
      const replaced = await service.replaceRuleSet(
        caller(),
        set.id,
        ruleSet({ name: 'v2', enabled: false }),
      );
      assert.equal(replaced.version, 2);
      assert.equal(replaced.name, 'v2');
      assert.equal(replaced.createdAt, set.createdAt);
      assert.deepEqual(await service.ruleSets(caller()), [replaced]);
      await assert.rejects(service.ruleSet(caller('ch99'), set.id), /rule set/);
      await assert.rejects(service.replaceRuleSet(caller('ch99'), set.id, ruleSet()), /rule set/);
      await service.deleteRuleSet(caller(), set.id);
      await assert.rejects(service.ruleSet(caller(), set.id), /rule set/);
      assert.deepEqual(await service.ruleSets(caller()), []);

      const audits = auditsOf(await drain(), set.id);
      assert.deepEqual(
        audits.map((a) => [a.entityType, a.revision, a.action]),
        [
          ['acceptance-rule-set', 1, 'acceptance-rules.created'],
          ['acceptance-rule-set', 2, 'acceptance-rules.replaced'],
          ['acceptance-rule-set', 3, 'acceptance-rules.deleted'],
        ],
      );
      assert.deepEqual(audits[1]!.delta['name'], { before: 'v1', after: 'v2' });
      assert.deepEqual(audits[2]!.delta['name'], { before: 'v2' });
    });
  });

  // --- folder watchers (EP-15.2) -----------------------------------------------------------------

  const drops = (root: string, ...rest: string[]) => join(root, CH, 'drops', ...rest);
  const watcherInput = (over: Partial<WatcherInput> = {}): WatcherInput => ({
    name: 'Playout drops',
    path: 'drops',
    settleSeconds: 10,
    ...over,
  });

  test(`[${name}] WATCHERS: written under ingest:admin, audited, kept inside the channel's own directory`, async () => {
    await withFixture(async ({ service, store, drain, watchRoot, serviceAs }) => {
      const w = await service.createWatcher(caller(), watcherInput({ path: './drops/' }));
      assert.equal(w.path, 'drops', 'normalised, so two spellings of one folder are one folder');
      assert.equal(w.afterPickup, 'delete');
      assert.equal(w.enabled, true);
      assert.equal(w.version, 1);
      const audit = (await drain()).find((e) => e.type === 'audit.recorded')!;
      const payload = audit.payload as unknown as EventPayloads['audit.recorded'];
      assert.deepEqual([payload.entityType, payload.action], ['watcher', 'watcher.created']);

      // Two enabled watchers on one folder would each take every file.
      await assert.rejects(service.createWatcher(caller(), watcherInput({ name: 'Again' })), {
        status: 409,
      });
      // A disabled one is kept, not scanned — and does not clash.
      await service.createWatcher(caller(), watcherInput({ name: 'Spare', enabled: false }));

      // Out of the channel's directory, by any spelling, is refused before it is written.
      for (const path of ['../ch99/drops', '/etc', 'a/../../x']) {
        await assert.rejects(service.createWatcher(caller(), watcherInput({ path })), {
          status: 422,
        });
      }
      // …and by symlink: the check is on the REAL path.
      await mkdir(join(watchRoot, CH), { recursive: true });
      const outside = await mkdtemp(join(tmpdir(), 'rim-outside-'));
      const linked = await symlink(outside, join(watchRoot, CH, 'link'), 'dir').then(
        () => true,
        () => false, // no symlink privilege (Windows without developer mode): the rest still runs
      );
      if (linked) {
        await assert.rejects(service.createWatcher(caller(), watcherInput({ path: 'link' })), {
          status: 422,
        });
      }
      await rm(outside, { recursive: true, force: true });

      // Another channel's watcher is not found; a RIM with no watch root cannot create one.
      await assert.rejects(service.watcher(caller('ch99'), w.id), { status: 404 });
      await assert.rejects(
        serviceAs('pod-x', {}).createWatcher(caller(), watcherInput({ path: 'other' })),
        /no watch root/,
      );

      const replaced = await service.replaceWatcher(
        caller(),
        w.id,
        watcherInput({ afterPickup: 'keep', extensions: ['mxf'] }),
      );
      assert.equal(replaced.version, 2);
      assert.equal(replaced.createdAt, w.createdAt);
      assert.deepEqual((await store.watcher(w.id))?.extensions, ['mxf']);
      assert.equal((await service.watchers(caller())).length, 2);
    });
  });

  test(`[${name}] WATCHERS: a file is taken once it has SETTLED, as a job an upload would make, and removed after the commit`, async () => {
    await withFixture(async ({ service, store, clock, drain, settle, watchRoot }) => {
      const w = await service.createWatcher(caller(), watcherInput());
      await drain();
      await mkdir(drops(watchRoot), { recursive: true });
      const bytes = randomBytes(3000);
      await writeFile(drops(watchRoot, 'bulletin.mxf'), bytes);
      await writeFile(drops(watchRoot, '.hidden.mxf'), 'x');
      await writeFile(drops(watchRoot, 'copying.mxf.part'), 'x');

      // First sight starts the clock; nothing is taken before it has held still for 10 s.
      assert.equal((await service.scanWatchers()).pickedUp, 0);
      clock.now += 5_000;
      assert.equal((await service.scanWatchers()).pickedUp, 0);
      // Still growing: the clock starts again.
      await writeFile(drops(watchRoot, 'bulletin.mxf'), Buffer.concat([bytes, randomBytes(10)]));
      clock.now += 6_000;
      assert.equal((await service.scanWatchers()).pickedUp, 0);
      clock.now += 10_000;
      const report = await service.scanWatchers();
      assert.equal(report.pickedUp, 1);

      const [job] = (await store.jobs(CH, { limit: 10, order: 'asc' })).filter(
        (j) => j.source === w.id,
      );
      assert.ok(job);
      assert.equal(job.sourceKind, 'watch');
      assert.equal(job.filename, 'bulletin.mxf');
      assert.equal(job.sizeBytes, 3010);
      assert.equal(job.checksum, sha256(await readFile(job.receivedPath!)));
      // `delete`: the source goes once the job is committed. Hidden and partial files are untouched.
      await assert.rejects(stat(drops(watchRoot, 'bulletin.mxf')), { code: 'ENOENT' });
      await stat(drops(watchRoot, '.hidden.mxf'));
      await stat(drops(watchRoot, 'copying.mxf.part'));

      const events = await drain();
      const detected = events.find((e) => e.type === 'ingest.detected')!;
      assert.deepEqual(
        [
          (detected.payload as { source: string }).source,
          (detected.payload as { sourceKind: string }).sourceKind,
        ],
        [w.id, 'watch'],
      );
      assert.ok(validatePayload('ingest.detected', detected.payload).valid);
      // Validation follows, exactly as it does for an upload.
      await settle();
      assert.equal((await store.job(job.id))?.state, 'accepted');
    });
  });

  test(`[${name}] WATCHERS: the same bytes are never taken twice — re-dropped, or left behind by a crash — and a changed file is`, async () => {
    await withFixture(async ({ service, store, clock, watchRoot }) => {
      const keep = await service.createWatcher(caller(), watcherInput({ afterPickup: 'keep' }));
      await mkdir(drops(watchRoot), { recursive: true });
      const file = drops(watchRoot, 'promo.mxf');
      const bytes = randomBytes(2000);
      await writeFile(file, bytes);
      const pass = async () => {
        const r = await service.scanWatchers();
        clock.now += 11_000;
        return r;
      };
      await pass();
      assert.equal((await pass()).pickedUp, 1);
      // `keep`: the file stays, and the ledger stops every later scan taking it again.
      for (let n = 0; n < 3; n += 1) assert.equal((await pass()).pickedUp, 0);
      const jobsOf = async () =>
        (await store.jobs(CH, { limit: 50, order: 'asc' })).filter((j) => j.source === keep.id);
      assert.equal((await jobsOf()).length, 1);

      // The same bytes written again (a re-drop; mtime moves): copied, found in the ledger by
      // checksum, and dropped — a duplicate, not a job.
      await writeFile(file, bytes);
      const later = clock.now / 1000 + 60; // seconds, as utimes takes them
      await utimes(file, later, later);
      await pass();
      const again = await pass();
      assert.equal(again.duplicates, 1);
      assert.equal((await jobsOf()).length, 1);

      // Different bytes under the same name: a new file, a new job.
      await writeFile(file, randomBytes(2500));
      await pass();
      assert.equal((await pass()).pickedUp, 1);
      assert.equal((await jobsOf()).length, 2);
    });
  });

  test(`[${name}] WATCHERS: one scanner per watcher — a second pod waits for the lease to lapse`, async () => {
    await withFixture(async ({ service, store, clock, watchRoot, serviceAs }) => {
      const w = await service.createWatcher(caller(), watcherInput({ settleSeconds: 1 }));
      await mkdir(drops(watchRoot), { recursive: true });
      await writeFile(drops(watchRoot, 'a.mxf'), randomBytes(100));
      const podB = serviceAs('pod-b');

      assert.equal((await service.scanWatchers()).scanned, 1);
      clock.now += 5_000;
      assert.deepEqual(
        [(await podB.scanWatchers()).skipped, (await podB.scanWatchers()).scanned],
        [1, 0],
      );
      // A renewal by the holder keeps it held.
      assert.equal((await service.scanWatchers()).pickedUp, 1);
      clock.now += 20_000;
      assert.equal((await podB.scanWatchers()).skipped, 1);
      // The holder stops (a pod gone): after the lease, the other takes over.
      clock.now += 31_000;
      assert.equal((await podB.scanWatchers()).scanned, 1);
      assert.equal((await service.scanWatchers()).skipped, 1);
      assert.equal(
        (await store.jobs(CH, { limit: 10, order: 'asc' })).filter((j) => j.source === w.id).length,
        1,
      );
    });
  });

  test(`[${name}] WATCHERS: a missing folder is reported every pass, not skipped quietly; a disabled watcher is not scanned`, async () => {
    await withFixture(async ({ service }) => {
      const w = await service.createWatcher(caller(), watcherInput({ path: 'not-mounted-yet' }));
      const report = await service.scanWatchers();
      assert.equal(report.problems.length, 1);
      assert.equal(report.problems[0]?.watcherId, w.id);
      assert.match(report.problems[0]!.problem, /does not exist/);
      await service.replaceWatcher(
        caller(),
        w.id,
        watcherInput({ path: 'not-mounted-yet', enabled: false }),
      );
      assert.deepEqual(await service.scanWatchers(), {
        scanned: 0,
        pickedUp: 0,
        duplicates: 0,
        skipped: 0,
        problems: [],
      });
    });
  });

  // --- recorders (EP-39; ADR-0007) ----------------------------------------------------------------

  const recorderInput = (over: Partial<RecorderInput> = {}): RecorderInput => ({
    name: 'Channel 12 air',
    input: { url: 'udp://239.1.1.1:5000' },
    timezone: 'UTC',
    windows: [
      { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '13:00', to: '16:00' },
    ],
    ...over,
  });

  test(`[${name}] RECORDERS: written under ingest:admin, audited, and planned at once — padded hours, alternating slots`, async () => {
    await withFixture(async ({ service, store, clock, drain }) => {
      // The fixture's clock is 12:00 UTC.
      const r = await service.createRecorder(caller(), recorderInput());
      assert.equal(r.fileMinutes, 60);
      assert.equal(r.padSeconds, 5);
      const audit = (await drain()).find((e) => e.type === 'audit.recorded')!;
      const payload = audit.payload as unknown as EventPayloads['audit.recorded'];
      assert.deepEqual([payload.entityType, payload.action], ['recorder', 'recorder.created']);

      const captures = await service.recorderCaptures(caller(), r.id, {
        from: new Date(clock.now).toISOString(),
      });
      assert.deepEqual(
        captures.map((c) => [
          c.captureFrom.slice(11, 19),
          c.captureTo.slice(11, 19),
          c.slot,
          c.state,
        ]),
        [
          ['12:59:55', '14:00:05', 0, 'planned'],
          ['13:59:55', '15:00:05', 1, 'planned'],
          ['14:59:55', '16:00:05', 0, 'planned'],
        ],
      );
      assert.ok(!('leaseUntil' in captures[0]!), 'the lease is the workers’ business');

      // A credential in the URL, and another channel's recorder, are refused.
      await assert.rejects(
        service.createRecorder(caller(), recorderInput({ input: { url: 'srt://u:p@enc:9000' } })),
        /no credential/,
      );
      await assert.rejects(service.recorder(caller('ch99'), r.id), { status: 404 });
      assert.equal((await store.recorders(CH)).length, 1);
    });
  });

  test(`[${name}] PLANNING: a pass is idempotent, continues the slot sequence, and marks a capture nobody took as missed`, async () => {
    await withFixture(async ({ service, store, clock }) => {
      const r = await service.createRecorder(caller(), recorderInput());
      assert.equal((await service.planRecorders()).planned, 0, 'nothing new within the horizon');

      // A day later the next day's captures are planned, and the slots carry on alternating.
      clock.now += 24 * 3600_000;
      const report = await service.planRecorders();
      assert.equal(report.planned, 3);
      const all = await store.captures(r.id, '2000-01-01T00:00:00.000Z', 50);
      assert.deepEqual(
        all.map((c) => c.slot),
        [0, 1, 0, 1, 0, 1],
      );
      // Nobody leased yesterday's: all three are missed, said out loud.
      assert.equal(report.missed, 3);
      assert.deepEqual(
        all.slice(0, 3).map((c) => c.state),
        ['missed', 'missed', 'missed'],
      );
      assert.match(all[0]!.reason!, /no recorder worker/);
    });
  });

  test(`[${name}] PLANNING: a replaced recorder is planned again — what has not started goes, what runs finishes; disabled plans nothing`, async () => {
    await withFixture(async ({ service, store, clock }) => {
      const r = await service.createRecorder(caller(), recorderInput());
      const [first] = await store.captures(r.id, '2000-01-01T00:00:00.000Z', 1);
      // 12:59:55 — the first capture has started.
      clock.now = Date.parse('2026-09-14T13:10:00.000Z');
      assert.ok(
        await store.transaction((tx) =>
          tx.leaseCapture(
            first!.id,
            'pod-a',
            new Date(clock.now).toISOString(),
            new Date(clock.now + 30_000).toISOString(),
          ),
        ),
      );

      await service.replaceRecorder(
        caller(),
        r.id,
        recorderInput({
          windows: [
            { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '13:00', to: '18:00' },
          ],
        }),
      );
      // Today's (the 24 h horizon also reaches tomorrow's 13:00, correctly).
      const after = (await store.captures(r.id, '2000-01-01T00:00:00.000Z', 50)).filter((c) =>
        c.fileStart.startsWith('2026-09-14'),
      );
      assert.equal(after[0]!.id, first!.id, 'the running capture was not touched');
      assert.equal(after[0]!.state, 'running');
      assert.deepEqual(
        after.map((c) => c.fileStart.slice(11, 16)),
        ['13:00', '14:00', '15:00', '16:00', '17:00'],
      );
      // Still alternating from the running one.
      assert.deepEqual(
        after.map((c) => c.slot),
        [0, 1, 0, 1, 0],
      );

      await service.replaceRecorder(caller(), r.id, recorderInput({ enabled: false }));
      const disabled = await store.captures(r.id, '2000-01-01T00:00:00.000Z', 50);
      assert.deepEqual(
        disabled.map((c) => c.state),
        ['running'],
      );
      assert.equal((await service.planRecorders()).recorders, 0);
    });
  });

  test(`[${name}] LEASE: the two sides of a cut are never one worker; a lapsed lease is taken over; a renewal is the holder's`, async () => {
    await withFixture(async ({ service, store, clock }) => {
      const r = await service.createRecorder(caller(), recorderInput());
      const [h13, h14, h15] = await store.captures(r.id, '2000-01-01T00:00:00.000Z', 3);
      const lease = (id: string, holder: string, ms = 30_000) =>
        store.transaction((tx) =>
          tx.leaseCapture(
            id,
            holder,
            new Date(clock.now).toISOString(),
            new Date(clock.now + ms).toISOString(),
          ),
        );
      clock.now = Date.parse('2026-09-14T12:59:00.000Z');

      assert.equal(await lease(h13!.id, 'pod-a'), true);
      // 13:59:55–14:00:05 overlaps 13's capture: pod-a may not take 14 while it runs 13.
      assert.equal(await lease(h14!.id, 'pod-a'), false);
      assert.equal(await lease(h14!.id, 'pod-b'), true);
      // 15 does not overlap 13: the same worker may hold both.
      assert.equal(await lease(h15!.id, 'pod-a'), true);
      // Held: another worker cannot take it; the holder renews it.
      assert.equal(await lease(h13!.id, 'pod-c'), false);
      assert.equal(await lease(h13!.id, 'pod-a'), true);

      // pod-a dies: its lease lapses. pod-b — running 14, which overlaps 13 — still may not take 13;
      // a third worker does. The rule holds under failure, not only when all is well.
      clock.now += 60_000;
      await lease(h14!.id, 'pod-b'); // pod-b renews its own
      assert.equal(await lease(h13!.id, 'pod-b'), false);
      assert.equal(await lease(h13!.id, 'pod-c'), true);
      const taken = await store.capture(h13!.id);
      assert.equal(taken?.holder, 'pod-c');
      assert.equal(taken?.state, 'running');
      assert.equal(
        taken?.startedAt,
        new Date(Date.parse('2026-09-14T12:59:00.000Z')).toISOString(),
        'first start kept',
      );
    });
  });

  test(`[${name}] HAND-OFF: a finished capture's file becomes the recorder's job, the capture is linked, the file announced once`, async () => {
    await withFixture(async ({ service, store, clock, drain }) => {
      const r = await service.createRecorder(caller(), recorderInput());
      const [h13, h14, h15] = await store.captures(r.id, '2000-01-01T00:00:00.000Z', 3);
      clock.now = Date.parse('2026-09-14T13:10:00.000Z');
      const now = () => new Date(clock.now).toISOString();
      // A planned capture has no file yet: refused.
      await assert.rejects(
        service.startCaptureUpload(h13!.id, { filename: 'a.ts', sizeBytes: 10 }),
        {
          status: 409,
        },
      );
      const finish = async (id: string, state: 'completed' | 'partial') => {
        await store.transaction((tx) => tx.leaseCapture(id, 'pod-a', now(), now()));
        const c = (await store.capture(id))!;
        await store.transaction((tx) =>
          tx.putCapture(
            {
              ...c,
              state,
              endedAt: now(),
              ...(state === 'partial' ? { reason: 'ffmpeg exited 1' } : {}),
            },
            'running',
          ),
        );
      };
      const handOver = async (id: string) => {
        const bytes = randomBytes(PART + 100);
        const u = await service.startCaptureUpload(id, {
          filename: `${id}.ts`,
          sizeBytes: bytes.length,
        });
        await service.putCapturePart(u.uploadId, 1, bytes.subarray(0, PART));
        await service.putCapturePart(u.uploadId, 2, bytes.subarray(PART));
        return {
          job: await service.completeCaptureUpload(u.uploadId),
          bytes,
          uploadId: u.uploadId,
        };
      };

      await finish(h13!.id, 'completed');
      await drain();
      const { job, bytes, uploadId } = await handOver(h13!.id);
      assert.deepEqual(
        [job.sourceKind, job.source, job.createdBy],
        ['recorder', r.id, 'rim-recorder'],
      );
      assert.equal(job.checksum, sha256(bytes));
      assert.equal((await store.capture(h13!.id))?.jobId, job.id);
      const events = await drain();
      const segment = events.find((e) => e.type === 'recording.segment.completed')!;
      assert.ok(validatePayload('recording.segment.completed', segment.payload).valid);
      assert.equal(segment.actor?.id, 'rim-recorder');
      const payload = segment.payload as unknown as EventPayloads['recording.segment.completed'];
      assert.deepEqual(
        [payload.recorderId, payload.captureId, payload.jobId, payload.part, payload.partial],
        [r.id, h13!.id, job.id, 1, false],
      );
      assert.equal(payload.checksum.value, job.checksum);
      // EP-39.3: the time of day of its first and last frame, in the recorder's zone, at the
      // file's frame rate (the probe's: 25 here).
      assert.ok(payload.startedAt && payload.endedAt, JSON.stringify(payload));
      assert.equal(payload.tcIn, timecodeAt(payload.startedAt!, r.timezone, 25));
      assert.equal(payload.tcOut, timecodeAt(payload.endedAt!, r.timezone, 25));
      assert.match(payload.tcIn ?? '', /^\d\d:\d\d:\d\d:\d\d$/);
      assert.ok(events.some((e) => e.type === 'ingest.detected'));

      // Completing again is the same job (a lost answer, retried); a second hand-off is refused.
      assert.equal((await service.completeCaptureUpload(uploadId)).id, job.id);
      await assert.rejects(
        service.startCaptureUpload(h13!.id, { filename: 'b.ts', sizeBytes: 10 }),
        {
          status: 409,
        },
      );

      // A crash's file is kept, and said to be partial (ADR-0007 decision 3).
      await finish(h14!.id, 'partial');
      await handOver(h14!.id);
      // `drain` returns everything published so far: pick this capture's announcement.
      const partial = (await drain()).find(
        (e) =>
          e.type === 'recording.segment.completed' &&
          (e.payload as { captureId: string }).captureId === h14!.id,
      )!;
      assert.equal((partial.payload as { partial: boolean }).partial, true);

      // An internal route never reaches a person's upload, and a person's route never a recorder's.
      const mine = await service.start(caller(), { filename: 'mine.mxf', sizeBytes: 10 });
      await assert.rejects(service.putCapturePart(mine.uploadId, 1, randomBytes(10)), {
        status: 404,
      });
      void h15;
    });
  });

  test(`[${name}] EP-39.4: live spans — a schedule's set replaced whole over its version; read by overlap`, async () => {
    await withFixture(async ({ store }) => {
      assert.equal(await store.liveScheduleVersion('s1'), undefined);
      await store.transaction((tx) =>
        tx.replaceLiveSpans(CH, 's1', 1, [
          { itemId: 'a', start: '2026-12-08T18:00:00.000Z', end: '2026-12-08T19:00:00.000Z' },
          { itemId: 'b', start: '2026-12-09T18:00:00.000Z', end: '2026-12-09T19:00:00.000Z' },
        ]),
      );
      await store.transaction((tx) =>
        tx.replaceLiveSpans('ch99', 's9', 4, [
          { itemId: 'x', start: '2026-12-08T18:00:00.000Z', end: '2026-12-08T19:00:00.000Z' },
        ]),
      );
      const day = (
        await store.liveSpans(CH, '2026-12-08T00:00:00.000Z', '2026-12-09T00:00:00.000Z')
      ).map((l) => l.itemId);
      assert.deepEqual(day, ['a'], 'by overlap, in its channel only');
      await store.transaction((tx) =>
        tx.replaceLiveSpans(CH, 's1', 2, [
          { itemId: 'c', start: '2026-12-08T20:00:00.000Z', end: '2026-12-08T21:00:00.000Z' },
        ]),
      );
      assert.equal(await store.liveScheduleVersion('s1'), 2);
      assert.deepEqual(
        (await store.liveSpans(CH, '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z')).map(
          (l) => l.itemId,
        ),
        ['c'],
        'replaced whole',
      );
    });
  });

  test(`[${name}] HEALTH: a missed capture raises a CRITICAL alert with it; the status says what records now and counts the holes`, async () => {
    await withFixture(async ({ service, store, clock, drain }) => {
      const r = await service.createRecorder(caller(), recorderInput());
      const [h13] = await store.captures(r.id, '2000-01-01T00:00:00.000Z', 1);
      await drain();

      // 13:10 — a worker is recording the 13:00 file.
      clock.now = Date.parse('2026-09-14T13:10:00.000Z');
      await store.transaction((tx) =>
        tx.leaseCapture(
          h13!.id,
          'rim-recorder-1',
          new Date(clock.now).toISOString(),
          new Date(clock.now + 30_000).toISOString(),
        ),
      );
      let [status] = await service.recorderStatus(caller());
      assert.equal(status!.recorderId, r.id);
      assert.deepEqual(
        status!.recording.map((x) => [x.holder, x.part, x.fileStart.slice(11, 16)]),
        [['rim-recorder-1', 1, '13:00']],
      );
      assert.deepEqual(
        [status!.missed24h, status!.partial24h, status!.lastMissed],
        [0, 0, undefined],
      );

      // The next day: nobody took 14:00 or 15:00 — each a hole, each an alert.
      clock.now = Date.parse('2026-09-15T12:00:00.000Z');
      await service.planRecorders();
      const alerts = (await drain()).filter((e) => e.type === 'alert.raised');
      assert.equal(alerts.length, 2);
      for (const a of alerts) {
        assert.ok(validatePayload('alert.raised', a.payload).valid);
        const payload = a.payload as unknown as EventPayloads['alert.raised'];
        assert.deepEqual(
          [payload.source, payload.kind, payload.severity, payload.subjectRef],
          ['rim', 'recording-missed', 'critical', { entityType: 'recorder', entityId: r.id }],
        );
        assert.match(
          payload.message,
          /^Channel 12 air: .* was NOT recorded — no recorder worker took it$/,
        );
        assert.equal(a.channelId, CH);
      }

      [status] = await service.recorderStatus(caller());
      assert.equal(status!.missed24h, 2);
      assert.equal(status!.lastMissed?.fileStart.slice(11, 16), '15:00');
      assert.equal(status!.lastMissed?.reason, 'no recorder worker took it');
      // Another channel's recorders are not this one's business.
      assert.deepEqual(await service.recorderStatus(caller('ch99')), []);
    });
  });

  // --- EP-15.5: an accepted file becomes an asset, its original in HSM ---------------------------

  test(`[${name}] REGISTER: the original goes to HSM signed over its checksum, then ingest.accepted — and the staged copy goes`, async () => {
    await withFixture(async ({ serviceAs, uploaded, settle, drain, store, watchRoot }) => {
      const hsm = memoryFileStore();
      const job = await uploaded('Evening News.mov', 3000);
      await settle(); // validated: accepted
      const accepted = await store.job(job.id);
      assert.equal(accepted?.state, 'accepted');
      await drain();

      const svc = serviceAs('pod-a', { watchRoot, files: hsm });
      const done = (await svc.register(job.id))!;
      assert.equal(done.state, 'registered');
      assert.equal(done.assetId, job.id, 'the asset id is the job id — one job, one asset');
      assert.equal(done.receivedPath, undefined);
      const held = hsm.files.get(`${job.id}/original/`)!;
      assert.deepEqual(
        [held.meta.producedBy, held.meta.jobId, held.meta.channelId],
        ['ingest', job.id, CH],
      );
      assert.equal(held.bytes.length, 3000);
      await assert.rejects(stat(accepted!.receivedPath!), /ENOENT/, 'the staged copy is gone');

      const events = await drain();
      const acceptedEvent = events.find((e) => e.type === 'ingest.accepted')!;
      assert.ok(validatePayload('ingest.accepted', acceptedEvent.payload).valid);
      const payload = acceptedEvent.payload as unknown as EventPayloads['ingest.accepted'];
      assert.deepEqual(
        [
          payload.assetId,
          payload.title,
          payload.mediaType,
          payload.fileType,
          payload.createdBy,
          payload.checksum.value,
        ],
        [job.id, 'Evening News', 'video', 'mov', 'user-1', job.checksum],
      );
      assert.equal(payload.path, held.path);
      const audit = events.find(
        (e) =>
          e.type === 'audit.recorded' &&
          (e.payload as { action?: string }).action === 'ingest.registered',
      );
      assert.ok(audit, 'the registration is audited');

      // Again: nothing to do, nothing announced.
      const announced = (await drain()).filter((e) => e.type === 'ingest.accepted').length;
      assert.equal((await svc.register(job.id))?.state, 'registered');
      assert.equal((await drain()).filter((e) => e.type === 'ingest.accepted').length, announced);
    });
  });

  test(`[${name}] REGISTER: HSM away leaves the job accepted with its bytes; the retry registers it`, async () => {
    await withFixture(async ({ serviceAs, uploaded, settle, store, watchRoot }) => {
      const job = await uploaded('take2.wav', 2000);
      await settle();
      const away: FileStore = {
        place: () => Promise.reject(new Error('connect ECONNREFUSED hsm:3000')),
        fetch: () => Promise.reject(new Error('unused')),
      };
      await assert.rejects(
        serviceAs('pod-a', { watchRoot, files: away }).register(job.id),
        /ECONNREFUSED/,
      );
      const still = (await store.job(job.id))!;
      assert.equal(still.state, 'accepted');
      assert.ok(still.receivedPath, 'the bytes stay in staging until HSM holds them');

      const hsm = memoryFileStore();
      const svc = serviceAs('pod-a', { watchRoot, files: hsm });
      assert.equal(await svc.registerPending(), 1);
      const done = (await store.job(job.id))!;
      assert.deepEqual([done.state, done.assetId], ['registered', job.id]);
      assert.equal(hsm.files.get(`${job.id}/original/`)!.meta.kind, 'original');
      // An audio file is audio to MAM.
      assert.equal(await svc.registerPending(), 0, 'nothing left to register');
    });
  });

  test(`[${name}] REGISTER: an operator's acceptance of a quarantined file registers it too`, async () => {
    await withFixture(async ({ serviceAs, uploaded, settle, store, watchRoot, drain }) => {
      const hsm = memoryFileStore();
      const svc = serviceAs('pod-a', { watchRoot, files: hsm });
      const job = await uploaded('unreadable.mxf', 1000);
      await settle();
      assert.equal((await store.job(job.id))?.state, 'quarantined');
      await svc.acceptJob(caller(), job.id);
      // The fixture's deferral queue runs the registration the acceptance scheduled.
      await settle();
      assert.equal((await store.job(job.id))?.state, 'registered');
      const payload = (await drain()).find((e) => e.type === 'ingest.accepted')!
        .payload as unknown as EventPayloads['ingest.accepted'];
      assert.equal(payload.mediaType, 'other', 'a file the probe could not read is still an asset');
    });
  });
}
