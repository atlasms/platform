// The storage driver suite against the filesystem driver — everywhere, in a temporary directory.
// driver-s3.test.ts runs the SAME suite against S3-compatible storage (MinIO in CI).

import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import { storageDriverConformance } from '../src/driver-conformance.ts';
import { fsDriver } from '../src/driver-fs.ts';

storageDriverConformance('fsDriver', {
  make: async () => {
    const root = await mkdtemp(join(tmpdir(), 'hsm-fs-'));
    return { driver: fsDriver(root), cleanup: () => rm(root, { recursive: true, force: true }) };
  },
});

test('[fsDriver] a symlink planted in the tree cannot carry a write out of the root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hsm-fs-'));
  const outside = await mkdtemp(join(tmpdir(), 'hsm-out-'));
  try {
    await mkdir(join(root, 'ch12'), { recursive: true });
    try {
      await symlink(outside, join(root, 'ch12', 'evil'), 'dir');
    } catch {
      t.skip('this platform does not let an unprivileged user create a symlink');
      return;
    }
    await assert.rejects(
      fsDriver(root).write('ch12/evil/file', Readable.from([Buffer.from('x')])),
      /escapes the target root/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('[fsDriver] a file is given the time it is named with, and says it; without one, the time it was written', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hsm-fs-'));
  try {
    const driver = fsDriver(root);
    const at = new Date('2026-10-01T09:58:07.123Z');
    await driver.write('ch12/dated', Readable.from([Buffer.from('x')]), { modifiedAt: at });
    const dated = await driver.stat('ch12/dated');
    assert.equal(dated!.modifiedAt.toISOString(), at.toISOString());
    const before = Date.now() - 5_000;
    await driver.write('ch12/plain', Readable.from([Buffer.from('x')]));
    const plain = await driver.stat('ch12/plain');
    assert.ok(plain!.modifiedAt.getTime() > before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[fsDriver] bytes that are not the ones expected are never put in place', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hsm-fs-'));
  try {
    const driver = fsDriver(root);
    const good = await driver.write('ch12/film', Readable.from([Buffer.from('the film')]));
    const wrong = await driver.write('ch12/film', Readable.from([Buffer.from('noise')]), {
      sha256: good.sha256,
    });
    assert.notEqual(wrong.sha256, good.sha256, 'what they were');
    assert.equal(await readFile(join(root, 'ch12', 'film'), 'utf8'), 'the film');
    assert.deepEqual(await readdir(join(root, 'ch12')), ['film'], 'and nothing is left of them');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
