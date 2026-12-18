// #713 — an S3 target's credentials, in the names a Secret can actually hold.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driverFactory, readCredentials, type StorageTarget } from '../src/index.ts';

const credentialsDir = () => mkdtemp(join(tmpdir(), 'hsm-credentials-'));

test('reads <ref>.accessKeyId — what `kubectl create secret --from-literal` mounts', async () => {
  const dir = await credentialsDir();
  await writeFile(join(dir, 'minio.accessKeyId'), 'AKID\n');
  await writeFile(join(dir, 'minio.secretAccessKey'), 'SECRET\n');
  assert.deepEqual(await readCredentials(dir, 'minio'), {
    accessKeyId: 'AKID',
    secretAccessKey: 'SECRET',
  });
});

test('still reads <ref>/accessKeyId — a volume with items: paths — and prefers it', async () => {
  const dir = await credentialsDir();
  await mkdir(join(dir, 'minio'));
  await writeFile(join(dir, 'minio', 'accessKeyId'), 'FROM-DIR');
  await writeFile(join(dir, 'minio', 'secretAccessKey'), 'DIR-SECRET');
  assert.deepEqual(await readCredentials(dir, 'minio'), {
    accessKeyId: 'FROM-DIR',
    secretAccessKey: 'DIR-SECRET',
  });
  await writeFile(join(dir, 'minio.accessKeyId'), 'FROM-FLAT');
  await writeFile(join(dir, 'minio.secretAccessKey'), 'FLAT-SECRET');
  assert.equal((await readCredentials(dir, 'minio'))?.accessKeyId, 'FROM-DIR');
});

test('half a pair is no pair, and the error names the entry, never its contents', async () => {
  const dir = await credentialsDir();
  await writeFile(join(dir, 'minio.accessKeyId'), 'AKID-THAT-MUST-NOT-LEAK');
  assert.equal(await readCredentials(dir, 'minio'), undefined);

  const target = {
    id: 'archive',
    kind: 's3',
    tier: 'online',
    s3: { endpoint: 'http://minio:9000', bucket: 'atlas', region: 'us-east-1' },
    credentialRef: 'minio',
    version: 1,
  } as unknown as StorageTarget;
  await assert.rejects(driverFactory({ credentialsDir: dir })(target), (err: Error) => {
    assert.match(err.message, /credentials "minio" are not mounted/);
    assert.match(err.message, /minio\.accessKeyId and minio\.secretAccessKey/);
    assert.doesNotMatch(err.message, /AKID-THAT-MUST-NOT-LEAK/);
    return true;
  });
});
