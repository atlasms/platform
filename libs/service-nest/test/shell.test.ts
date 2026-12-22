import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, Post } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ulid } from '@atlas/contracts';
import { HealthRegistry, MetricRegistry, NotFound, type AccessRecord } from '@atlas/service-kit';
import { CallerOf, Correlation, createServiceApp, type Caller } from '../src/index.ts';
import { contractDrift } from '../src/contract.ts';

const CLOCK = Symbol('clock');

@Injectable()
class Greeter {
  constructor(@Inject(CLOCK) private readonly clock: () => string) {}
  greet(caller: Caller): string {
    return `${caller.userId}@${caller.channelId} ${this.clock()}`;
  }
}

@Controller('api/v1/things')
class ThingsController {
  // By type: the decorator metadata SWC emits is what resolves it.
  constructor(private readonly greeter: Greeter) {}

  @Get('hello')
  @ApiOperation({ operationId: 'hello' })
  hello(@CallerOf() caller: Caller, @Correlation() correlationId: string) {
    return { text: this.greeter.greet(caller), correlationId };
  }

  @Post('echo')
  @HttpCode(200)
  @ApiOperation({ operationId: 'echo' })
  echo(@Body() body: unknown) {
    return { body };
  }

  @Get('missing')
  @ApiOperation({ operationId: 'missing' })
  missing() {
    throw new NotFound('no such thing');
  }

  @Get('broken')
  @ApiOperation({ operationId: 'broken' })
  broken() {
    throw new Error('the database said something private');
  }
}

@Module({
  controllers: [ThingsController],
  providers: [Greeter, { provide: CLOCK, useValue: () => 'noon' }],
})
class ThingsModule {}

const CALLER = { 'x-atlas-user': 'u1', 'x-atlas-channel': 'ch12' };

async function build(extra: Partial<Parameters<typeof createServiceApp>[1]> = {}) {
  return createServiceApp(ThingsModule, { service: 'things', lenientJson: true, ...extra });
}

test('a controller is served with its providers injected, by type and by token', async () => {
  const app = await build();
  const res = await app.inject({ method: 'GET', url: '/api/v1/things/hello', headers: CALLER });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().text, 'u1@ch12 noon');
  await app.close();
});

test('the correlation id is adopted when it is a ULID and issued otherwise', async () => {
  const app = await build();
  const id = ulid();
  const adopted = await app.inject({
    method: 'GET',
    url: '/api/v1/things/hello',
    headers: { ...CALLER, 'x-correlation-id': id },
  });
  assert.equal(adopted.json().correlationId, id);
  const issued = await app.inject({
    method: 'GET',
    url: '/api/v1/things/hello',
    headers: { ...CALLER, 'x-correlation-id': 'not a ulid' },
  });
  assert.notEqual(issued.json().correlationId, 'not a ulid');
  await app.close();
});

test('no caller is a 401 problem document, raised by the param decorator', async () => {
  const app = await build();
  const res = await app.inject({ method: 'GET', url: '/api/v1/things/hello' });
  assert.equal(res.statusCode, 401);
  assert.equal(res.headers['content-type'], 'application/problem+json; charset=utf-8');
  assert.equal(res.json().code, 'UNAUTHORIZED');
  await app.close();
});

test('an AppError keeps its status; anything else is an opaque 500, reported once', async () => {
  const errors: unknown[] = [];
  const app = await build({ onError: (err) => errors.push(err) });
  const missing = await app.inject({ method: 'GET', url: '/api/v1/things/missing' });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().message, 'no such thing');
  const broken = await app.inject({ method: 'GET', url: '/api/v1/things/broken' });
  assert.equal(broken.statusCode, 500);
  assert.equal(broken.json().message, 'Internal error');
  assert.equal(errors.length, 1, 'only the 5xx is reported');
  await app.close();
});

test('framework errors are problem documents too: unknown route, malformed JSON', async () => {
  const app = await build();
  const unknown = await app.inject({ method: 'GET', url: '/api/v1/nowhere' });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().code, 'NOT_FOUND');
  const malformed = await app.inject({
    method: 'POST',
    url: '/api/v1/things/echo',
    headers: { 'content-type': 'application/json' },
    payload: '{nope',
  });
  assert.equal(malformed.statusCode, 400);
  assert.equal(malformed.json().code, 'VALIDATION');
  await app.close();
});

test('lenient JSON: an empty body is {}, and a POST keeps the status it is given', async () => {
  const app = await build();
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/things/echo',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { body: {} });
  await app.close();
});

test('probes, metrics and the access log', async () => {
  const records: AccessRecord[] = [];
  const health = new HealthRegistry().register('db', async () => false, { critical: true });
  const metrics = new MetricRegistry();
  const app = await build({ health, metrics, onAccessLog: (r) => records.push(r) });
  assert.equal((await app.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/readyz' })).statusCode, 503);
  await app.inject({ method: 'GET', url: '/api/v1/things/missing' });
  const exposition = (await app.inject({ method: 'GET', url: '/metrics' })).body;
  assert.match(exposition, /service="things"/);
  assert.deepEqual(
    records.map((r) => [r.route, r.status]),
    [['/api/v1/things/missing', 404]],
    'the probes are not logged; the 404 is, by its route template',
  );
  await app.close();
});

test('the served document is held to the stub', async () => {
  const app = await build();
  const dir = mkdtempSync(join(tmpdir(), 'stub-'));
  const stub = join(dir, 'things.yaml');
  writeFileSync(
    stub,
    [
      'openapi: 3.1.0',
      'paths:',
      '  /things/hello: { get: { operationId: hello } }',
      '  /things/echo: { post: { operationId: echoBack } }',
      '  /things/missing: { get: { operationId: missing } }',
      '  /things/later: { get: { operationId: notBuiltYet } }',
    ].join('\n'),
  );
  assert.deepEqual(await contractDrift(app, stub), [
    'POST /things/echo is served as echo, the stub says echoBack',
    'GET /things/broken is served but not in the stub',
  ]);
  assert.deepEqual(
    await contractDrift(app, stub, { allow: ['POST /things/echo', 'GET /things/broken'] }),
    [],
  );
  const ui = await app.inject({ method: 'GET', url: '/docs' });
  assert.equal(ui.statusCode, 200);
  await app.close();
});

test('an empty JSON body can be no body at all, the rule the generated services had', async () => {
  const app = await build({ emptyJsonBody: 'none' });
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/things/echo',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {}, 'no `body` key: the body was undefined');
  await app.close();
});

test('a 5xx report carries only what loggableUrl lets through of the URL', async () => {
  const urls: string[] = [];
  const app = await build({
    onError: (_err, ctx) => urls.push(ctx.url),
    loggableUrl: (url) => url.split('?')[0] ?? url,
  });
  await app.inject({ method: 'GET', url: '/api/v1/things/broken?sig=secret' });
  assert.deepEqual(urls, ['/api/v1/things/broken']);
  await app.close();
});
