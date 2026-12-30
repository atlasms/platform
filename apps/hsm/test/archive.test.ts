// Cloud archives (EP-36.2): the S3 driver against a server that answers as S3 documents an archived
// object — HEAD's `x-amz-storage-class` and `x-amz-restore`, a 403 `InvalidObjectState` on a read,
// `POST ?restore`. The requests are the real SDK's; the archive is a stand-in, because no server CI
// can run has one. A site's first archive target is still the first real test of it (ADR-0015).

import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import {
  parseTargetInput,
  restoreEtaSeconds,
  s3Driver,
  StorageArchived,
  StorageMissing,
  type S3DriverOptions,
} from '../src/index.ts';

interface Stored {
  body: Buffer;
  storageClass?: string;
  /** Undefined: never asked for. */
  restore?: 'ongoing' | 'done';
}
const objects = new Map<string, Stored>();
const thaws: { key: string; body: string }[] = [];
let answerThaw: 'accept' | 'in-progress' = 'accept';
let server: Server;
let endpoint: string;

const ARCHIVES = ['GLACIER', 'DEEP_ARCHIVE'];

before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://s3');
    const key = url.pathname.slice('/archive/'.length);
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const found = objects.get(key);
      const fail = (status: number, code: string): void => {
        res.writeHead(status, { 'content-type': 'application/xml' });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : `<Error><Code>${code}</Code><Message>x</Message></Error>`,
        );
      };
      if (req.method === 'PUT') {
        const storageClass = req.headers['x-amz-storage-class'] as string | undefined;
        objects.set(key, { body, ...(storageClass !== undefined ? { storageClass } : {}) });
        res.writeHead(200, { etag: '"x"' }).end();
        return;
      }
      if (!found) return fail(404, 'NoSuchKey');
      const archived = ARCHIVES.includes(found.storageClass ?? '');
      if (req.method === 'POST' && url.searchParams.has('restore')) {
        if (answerThaw === 'in-progress') return fail(409, 'RestoreAlreadyInProgress');
        thaws.push({ key, body: body.toString() });
        found.restore = 'ongoing';
        res.writeHead(202).end();
        return;
      }
      if (req.method === 'GET' && archived && found.restore !== 'done') {
        return fail(403, 'InvalidObjectState');
      }
      res.writeHead(200, {
        'content-length': found.body.length,
        ...(found.storageClass !== undefined ? { 'x-amz-storage-class': found.storageClass } : {}),
        ...(found.restore === 'ongoing' ? { 'x-amz-restore': 'ongoing-request="true"' } : {}),
        ...(found.restore === 'done'
          ? {
              'x-amz-restore':
                'ongoing-request="false", expiry-date="Fri, 01 Jan 2027 00:00:00 GMT"',
            }
          : {}),
      });
      res.end(req.method === 'HEAD' ? undefined : found.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
beforeEach(() => {
  objects.clear();
  thaws.length = 0;
  answerThaw = 'accept';
});

const connection = (): S3DriverOptions => ({
  endpoint,
  region: 'us-east-1',
  bucket: 'archive',
  forcePathStyle: true,
  credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
});
const driver = () =>
  s3Driver({
    ...connection(),
    storageClass: 'DEEP_ARCHIVE',
    retrieval: { tier: 'Bulk', days: 5 },
  });
const KEY = 'ch12/asset/original/blob';
const put = (d: ReturnType<typeof driver>) =>
  d.write(KEY, Readable.from([Buffer.from('the master')]));

test('an object is written in the target’s class; reading it says it is archived', async () => {
  const d = driver();
  await put(d);
  assert.equal(objects.get(KEY)!.storageClass, 'DEEP_ARCHIVE');
  await assert.rejects(d.read(KEY), StorageArchived);
  assert.deepEqual(await d.stat(KEY), { sizeBytes: 10 }, 'its size needs no thaw');
});

test('prepare asks for the thaw once, says so while it runs, and then the bytes read', async () => {
  const d = driver();
  await put(d);
  assert.equal(await d.prepare(KEY), 'thawing');
  assert.equal(await d.prepare(KEY), 'thawing');
  assert.equal(thaws.length, 1, 'a check does not ask again');
  assert.match(thaws[0]!.body, /<Days>5<\/Days>/);
  assert.match(thaws[0]!.body, /<Tier>Bulk<\/Tier>/);
  objects.get(KEY)!.restore = 'done';
  assert.equal(await d.prepare(KEY), 'ready');
  const chunks: Buffer[] = [];
  for await (const c of await d.read(KEY)) chunks.push(c as Buffer);
  assert.equal(Buffer.concat(chunks).toString(), 'the master');
});

test('another worker asking first is a thaw under way, and a missing object is missing', async () => {
  const d = driver();
  await put(d);
  answerThaw = 'in-progress';
  assert.equal(await d.prepare(KEY), 'thawing');
  await assert.rejects(d.prepare('ch12/asset/original/none'), StorageMissing);
});

test('an object a bucket rule archived is thawed too, whatever class the target writes', async () => {
  const d = s3Driver(connection());
  await put(d);
  assert.equal(await d.prepare(KEY), 'ready');
  objects.get(KEY)!.storageClass = 'GLACIER';
  assert.equal(await d.prepare(KEY), 'thawing');
  assert.match(thaws[0]!.body, /<Tier>Standard<\/Tier>/, 'the default retrieval');
});

test('a target: an archive class only offline; retrieval only with one, and only what it offers', () => {
  const parse = (tier: string, s3: object) =>
    parseTargetInput(
      { name: 'x', tier, kind: 's3', s3: { bucket: 'atlas-archive', ...s3 } },
      '/storage',
    ).s3;
  assert.deepEqual(parse('offline', { storageClass: 'GLACIER', retrieval: { tier: 'Bulk' } }), {
    region: 'us-east-1',
    bucket: 'atlas-archive',
    storageClass: 'GLACIER',
    retrieval: { tier: 'Bulk', days: 3 },
  });
  assert.equal(parse('near-line', { storageClass: 'GLACIER_IR' })!.storageClass, 'GLACIER_IR');
  assert.throws(() => parse('near-line', { storageClass: 'GLACIER' }), /belongs to an offline/);
  assert.throws(() => parse('offline', { storageClass: 'COLD' }), /storageClass must be one of/);
  assert.throws(() => parse('offline', { retrieval: { tier: 'Bulk' } }), /retrieval belongs to/);
  const deep = (retrieval: object) => parse('offline', { storageClass: 'DEEP_ARCHIVE', retrieval });
  assert.throws(() => deep({ tier: 'Expedited' }), /not offered by DEEP_ARCHIVE/);
  assert.throws(() => deep({ days: 31 }), /whole days from 1 to 30/);
  assert.throws(() => deep({ speed: 1 }), /retrieval\.speed is not/);
});

test('ETA: an archive that says nothing takes its retrieval’s longest; a speed set on the target wins', () => {
  const eta = (storageClass: 'GLACIER' | 'DEEP_ARCHIVE', over: object = {}) =>
    restoreEtaSeconds(
      [{ fromTargetId: 't', sizeBytes: 100_000_000 }],
      new Map([
        [
          't',
          { tier: 'offline' as const, s3: { region: 'r', bucket: 'b', storageClass }, ...over },
        ],
      ]),
      new Map(),
    );
  assert.equal(eta('GLACIER'), 5 * 3600 + 1);
  assert.equal(eta('DEEP_ARCHIVE'), 12 * 3600 + 1);
  assert.equal(eta('DEEP_ARCHIVE', { restore: { delaySec: 60, mbPerSec: 50 } }), 62);
});
