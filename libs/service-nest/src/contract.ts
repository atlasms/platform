// The served document, held to the contract (ADR-0014 §5).
//
// The stubs in docs/architecture/openapi are written FIRST and stay the contract: Studio's types
// are generated from them, not from the code. A Nest service also serves a document projected from
// its controllers. This checks the two agree, so the served one cannot quietly become a second
// contract: every operation served must be in the stub with the same method, path and operationId.
// A stub operation not yet built is allowed (the stubs run ahead of the code).
//
// Used by each service's tests. It reads a file, so it is a test helper, not a runtime one.

import { readFileSync } from 'node:fs';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { parse } from 'yaml';

export interface Operation {
  method: string;
  /** Server-relative, parameters written `{}`: `/history/{}/{}`. Names are not compared. */
  path: string;
  operationId: string | undefined;
}

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'] as const;

type Paths = Record<string, Partial<Record<string, { operationId?: string }>>>;

const operationsOf = (paths: Paths, prefix: string): Operation[] =>
  Object.entries(paths).flatMap(([path, item]) =>
    METHODS.filter((m) => item[m] !== undefined).map((method) => ({
      method,
      path: (path.startsWith(prefix) ? path.slice(prefix.length) : path).replace(
        /\{[^}]+\}/g,
        '{}',
      ),
      operationId: item[method]?.operationId,
    })),
  );

/** The stub's operations, from its YAML file. */
export function stubOperations(stubFile: string | URL): Operation[] {
  const doc = parse(readFileSync(stubFile, 'utf8')) as { paths?: Paths };
  return operationsOf(doc.paths ?? {}, '');
}

/** The operations the app serves, read from its own /docs-json. */
export async function servedOperations(
  app: NestFastifyApplication,
  prefix = '/api/v1',
): Promise<Operation[]> {
  const res = await app.inject({ method: 'GET', url: '/docs-json' });
  const doc = res.json() as { paths?: Paths };
  return operationsOf(doc.paths ?? {}, prefix);
}

/**
 * What the served document says that the stub does not: one line per served operation that is
 * missing from the stub or has another operationId there. Empty means they agree.
 *
 * `allow` names served operations that are deliberately outside the public stub (an internal,
 * signed route of ADR-0008, say) as `METHOD /path`, with `{}` for each parameter.
 */
export async function contractDrift(
  app: NestFastifyApplication,
  stubFile: string | URL,
  options: { prefix?: string; allow?: readonly string[] } = {},
): Promise<string[]> {
  const stub = new Map(
    stubOperations(stubFile).map((op) => [`${op.method.toUpperCase()} ${op.path}`, op.operationId]),
  );
  const allow = new Set(options.allow ?? []);
  const drift: string[] = [];
  for (const op of await servedOperations(app, options.prefix)) {
    const key = `${op.method.toUpperCase()} ${op.path}`;
    if (allow.has(key)) continue;
    if (!stub.has(key)) drift.push(`${key} is served but not in the stub`);
    else if (stub.get(key) !== op.operationId) {
      drift.push(
        `${key} is served as ${op.operationId ?? '(no operationId)'}, the stub says ${stub.get(key) ?? '(none)'}`,
      );
    }
  }
  return drift;
}
