// EP-33.5/33.6 — the reference-data CLI against a REAL deployment, as the binary an operator runs.
//
//   ATLAS_BASE_URL=https://atlas.example npm run reference
//
// Export, add to the bundle, dry-run, import, import again, diff — through the gateway, so every
// write is the owning service's own authorized, audited compare-and-set. The unit tests hold the
// logic against a fake gateway; this holds the area adapters to what MAM, Notifications and MTS
// actually answer, which a fake can only agree with. Settings are not written here: a channel
// retention would change what the other suites see. Unique keys per run, and nothing is deleted
// (nothing can be — a term is deprecated, a profile disabled), so a dev cluster can run it daily.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const env = {
  ...process.env,
  ATLAS_BASE_URL: process.env.ATLAS_BASE_URL ?? 'http://localhost:30080',
  ATLAS_USER: process.env.ATLAS_SMOKE_USER ?? 'dev',
  ATLAS_PASSWORD: process.env.ATLAS_SMOKE_PASSWORD ?? 'dev-password',
};
delete env.ATLAS_TOKEN;
delete env.ATLAS_REF_PUBLIC_KEY;

/** The CLI as a child process; answers its exit code and output rather than throwing on non-zero. */
async function ref(...args) {
  try {
    const { stdout, stderr } = await run(process.execPath, ['tools/ref/src/main.ts', ...args], {
      env,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

const dir = await mkdtemp(join(tmpdir(), 'atlas-ref-'));
const at = (name) => join(dir, name);
const stamp = Date.now().toString(36);

test('export, promote, import — additive, idempotent, and no drift after', async () => {
  const exported = await ref('export', '--out', at('live.json'));
  assert.equal(exported.code, 0, exported.stderr);
  const bundle = JSON.parse(await readFile(at('live.json'), 'utf8'));
  assert.deepEqual(Object.keys(bundle.areas), [
    'notification-types',
    'settings.mam',
    'transcode-profiles',
    'vocabularies',
  ]);
  assert.match(bundle.digest, /^sha256:[0-9a-f]{64}$/);

  // What a promotion adds: two terms, one merged into the other, and a disabled profile.
  delete bundle.digest;
  const drama = `genre/ref-${stamp}-drama`;
  const soap = `genre/ref-${stamp}-soap`;
  bundle.areas.vocabularies[drama] = {
    labels: { en: 'Drama', fa: 'درام' },
    sortOrder: 1,
    deprecated: false,
  };
  bundle.areas.vocabularies[soap] = {
    labels: { en: 'Soap' },
    sortOrder: 2,
    deprecated: true,
    replacedBy: `ref-${stamp}-drama`,
  };
  bundle.areas['transcode-profiles'][`channel/ref-${stamp}`] = {
    name: `Ref ${stamp}`,
    kind: 'proxy',
    container: 'mp4',
    video: { codec: 'h264', width: 640, height: 360, quality: 28 },
    enabled: false,
  };
  await writeFile(at('promote.json'), JSON.stringify(bundle));

  const dry = await ref('import', at('promote.json'), '--dry-run');
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, new RegExp(`would create {2}${drama}`));
  assert.match(dry.stdout, /dry run: nothing was written/);
  const stillDrifting = await ref('diff', at('promote.json'), '--fail-on-drift');
  assert.equal(
    stillDrifting.code,
    1,
    'a dry run wrote nothing, so the additions are still missing live',
  );

  const imported = await ref('import', at('promote.json'));
  assert.equal(imported.code, 0, imported.stdout + imported.stderr);
  assert.match(imported.stdout, new RegExp(`created ${drama}`));
  assert.match(imported.stdout, new RegExp(`created ${soap}`));
  assert.match(imported.stdout, new RegExp(`created channel/ref-${stamp}`));

  const again = await ref('import', at('promote.json'));
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.doesNotMatch(
    again.stdout,
    /created|updated/,
    'idempotent: the second import writes nothing',
  );
  for (const line of again.stdout.split('\n').filter((l) => /^\S+: /.test(l))) {
    assert.match(line, /: 0 to create, 0 to update/);
  }

  const clean = await ref('diff', at('promote.json'), '--fail-on-drift');
  assert.equal(clean.code, 0, clean.stdout);
  assert.match(clean.stdout, /No drift/);

  // The merge went through MAM's merge: the export now says so in portable form.
  const after = await ref('export', '--area', 'vocabularies');
  assert.equal(JSON.parse(after.stdout).areas.vocabularies[soap].replacedBy, `ref-${stamp}-drama`);
});

test('a signed bundle verifies; an edited one is refused before anything is written', async () => {
  assert.equal((await ref('keygen', '--out', at('k'))).code, 0);
  const signed = await ref(
    'export',
    '--area',
    'vocabularies',
    '--out',
    at('signed.json'),
    '--sign',
    at('k.private.pem'),
  );
  assert.equal(signed.code, 0, signed.stderr);
  const ok = await ref('import', at('signed.json'), '--verify', at('k.public.pem'), '--dry-run');
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stderr, /signature verified/);

  const bundle = JSON.parse(await readFile(at('signed.json'), 'utf8'));
  bundle.areas.vocabularies[`genre/ref-${stamp}-forged`] = {
    labels: { en: 'Forged' },
    sortOrder: 0,
    deprecated: false,
  };
  await writeFile(at('signed.json'), JSON.stringify(bundle));
  const refused = await ref('import', at('signed.json'), '--verify', at('k.public.pem'));
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /digest mismatch/);
  const live = await ref('export', '--area', 'vocabularies');
  assert.equal(JSON.parse(live.stdout).areas.vocabularies[`genre/ref-${stamp}-forged`], undefined);
});

test('the drift report: the shipped seed against this deployment', async () => {
  const report = await ref('diff', 'seed/reference');
  assert.equal(report.code, 0, report.stderr);
  assert.match(report.stdout, /^## Reference drift/);
  // The smoke suite overrides a notification type and makes a profile, so this is a real report.
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, report.stdout);
});
