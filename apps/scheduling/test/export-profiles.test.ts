// EP-31.10 — an export profile's input: the fields named, the destination a name, and a playout
// root the playout host can resolve in its own style; and HSM's allow-list read over a signed call.

import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyInternal } from '@atlas/service-kit';
import { hsmDestinations, parseExportProfileInput, playoutRootProblem } from '../src/index.ts';

const body = (pathRewrite: unknown, extra: Record<string, unknown> = {}) => ({
  name: ' Main ',
  format: 'mcrlist',
  destination: 'mcr-a',
  pathRewrite,
  ...extra,
});

test('a profile input is parsed strictly, and names the field it refuses', () => {
  assert.deepEqual(
    parseExportProfileInput(body({ playoutRoot: '\\\\PLAYOUT01\\media', pathStyle: 'windows' })),
    {
      name: 'Main',
      format: 'mcrlist',
      destination: 'mcr-a',
      pathRewrite: { playoutRoot: '\\\\PLAYOUT01\\media', pathStyle: 'windows' },
    },
  );
  const refused = (value: unknown, reason: RegExp) =>
    assert.throws(() => parseExportProfileInput(value), reason);
  const ok = { playoutRoot: '/mnt/playout', pathStyle: 'posix' };
  refused(null, /body must be an object/);
  refused(body(ok, { id: 'x' }), /id is not an export profile field/);
  refused(body(ok, { name: '' }), /name is required/);
  refused(body(ok, { format: 'xml' }), /format must be one of mcrlist/);
  refused(body(ok, { destination: '/mnt/share' }), /destination must be a destination name/);
  refused(body({ ...ok, extra: 1 }), /pathRewrite.extra is not/);
  refused(body({ playoutRoot: '/x', pathStyle: 'mac' }), /pathStyle must be one of/);
  refused(body({ pathStyle: 'posix' }), /playoutRoot is required/);
});

test('a playout root is absolute in its own style, without . or .. or a trailing separator', () => {
  const fine: Array<[string, 'windows' | 'posix']> = [
    ['\\\\PLAYOUT01\\media', 'windows'],
    ['\\\\playout.local\\share\\Atlas\\ch12', 'windows'],
    ['D:\\', 'windows'],
    ['D:\\Playout\\Media', 'windows'],
    ['/', 'posix'],
    ['/mnt/playout/ch12', 'posix'],
  ];
  for (const [root, style] of fine) assert.equal(playoutRootProblem(root, style), undefined, root);
  const bad: Array<[string, 'windows' | 'posix', RegExp]> = [
    ['\\\\PLAYOUT01', 'windows', /share/],
    ['\\\\PLAYOUT01\\media\\', 'windows', /trailing/],
    ['\\\\PLAYOUT01\\media\\..\\etc', 'windows', /\.\. segment/],
    ['//PLAYOUT01/media', 'windows', /uses \\/],
    ['media\\clips', 'windows', /share|drive/],
    ['D:media', 'windows', /share|drive/],
    ['/mnt/playout/', 'posix', /trailing/],
    ['mnt/playout', 'posix', /absolute/],
    ['/mnt/./playout', 'posix', /\. or \.\. segment/],
    ['/mnt/\u0007', 'posix', /control character/],
    [`/${'a'.repeat(260)}`, 'posix', /at most 260/],
  ];
  for (const [root, style, reason] of bad) {
    assert.match(playoutRootProblem(root, style) ?? '', reason, root);
  }
});

test("HSM's allow-list is read over a signed GET, and an error is thrown, not guessed", async () => {
  const key = 'r'.repeat(40);
  const seen: Array<{ url: string; signature: string | null }> = [];
  const source = hsmDestinations({
    origin: 'http://hsm:3000',
    key,
    fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), signature: headers.get('x-atlas-internal') });
      return new Response(
        JSON.stringify({
          destinations: [{ name: 'mcr-a', channels: ['ch12'] }, { name: 7 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.deepEqual(await source.list(), [{ name: 'mcr-a', channels: ['ch12'] }]);
  assert.equal(seen[0]?.url, 'http://hsm:3000/internal/v1/export-destinations');
  const verdict = verifyInternal(
    [key],
    { method: 'GET', path: '/internal/v1/export-destinations', body: '' },
    seen[0]?.signature ?? undefined,
  );
  assert.equal(verdict.ok, true);

  const failing = hsmDestinations({
    origin: 'http://hsm:3000',
    key,
    fetchImpl: async () => new Response('no', { status: 401 }),
  });
  await assert.rejects(failing.list(), /HSM export destinations: 401/);
});
