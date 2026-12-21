// The served document (ADR-0014 §5): every operation IAM serves is the contract's, with the
// stub's operationId. The stub is written first and Studio's types are generated from it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contractDrift } from '@atlas/service-nest/contract';
import { IamService, KeyRing, buildIamApp } from '../src/index.ts';

test('the served document is held to the stub: every operation served is the contract’s', async () => {
  const keyRing = await KeyRing.create('k1');
  const service = new IamService({ keyRing, issuer: 'atlas-iam', audience: 'atlas' });
  const app = await buildIamApp({ service, keyRing });
  const stub = new URL('../../../docs/architecture/openapi/iam.yaml', import.meta.url);
  assert.deepEqual(await contractDrift(app, stub), []);
  await app.close();
});

test('a 5xx is the opaque problem document, and the correlation id it was given', async () => {
  const keyRing = await KeyRing.create('k1');
  const service = new IamService({ keyRing, issuer: 'atlas-iam', audience: 'atlas' });
  service.refresh = async () => {
    throw new Error('the store said something unrepeatable');
  };
  const app = await buildIamApp({ service, keyRing });
  const res = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    payload: { refreshToken: 'anything' },
  });
  assert.equal(res.statusCode, 500);
  assert.match(res.headers['content-type'] as string, /^application\/problem\+json/);
  const problem = res.json<{ code: string; message: string; correlationId: string }>();
  assert.equal(problem.code, 'INTERNAL');
  assert.equal(problem.message, 'Internal error');
  assert.ok(problem.correlationId);
  await app.close();
});
