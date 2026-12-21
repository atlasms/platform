# @atlas/service-nest — the shell every NestJS service runs in

[ADR-0014](../../docs/adr/0014-nestjs-services.md): the domain services are NestJS on the Fastify
adapter. Before it, each service's `app.ts` carried its own copy of the same shell; this library is
that shell, once.

```ts
import { CallerOf, Correlation, createServiceApp, type Caller } from '@atlas/service-nest';

@Controller('api/v1/things')
class ThingsController {
  constructor(private readonly things: ThingsService) {}

  @Get(':id')
  @ApiOperation({ operationId: 'getThing' }) // the stub's operationId
  get(@CallerOf() caller: Caller, @Param('id') id: string) {
    return this.things.get(caller, id);
  }
}

export const buildThingsApp = (options: ThingsAppOptions) =>
  createServiceApp(ThingsModule.forRoot(options), {
    service: 'things',
    ...shellOptionsOf(options),
  });
```

## What `createServiceApp` installs

- **Correlation:** `x-correlation-id` is adopted when it is a ULID and issued otherwise, then run as
  the async context the service-kit logger reads.
- **Tracing:** a server span per request, named by the route template, continuing the gateway's
  trace. Probes and `/docs` are not traced.
- **Golden signals and the access log (#245):** by route template, never the raw path.
- **One exception filter** (no `@Catch()`, so it catches everything): an `AppError` maps exactly as
  before. A Nest `HttpException` (an unknown route) or a Fastify error (a malformed body, a body
  over the limit) maps by its status. Anything else is an opaque 500, and every 5xx goes to
  `onError` where it is raised.
- **`lenientJson`:** an empty JSON body is `{}`, and `req.rawBody` keeps the bytes.
- **Probes:** `/healthz`, `/readyz` and `/metrics`, registered on Fastify directly.
- **The served document:** `/docs` (Swagger UI) and `/docs-json`, projected from the controllers.
- `configure(fastify)` for anything else (another content-type parser), before init.

It returns an initialised `NestFastifyApplication`. Tests drive it with `app.inject()`, and
`main.ts` calls `app.listen({ port, host })` and `app.close()` on SIGTERM.

## The caller

`@CallerOf()` resolves the gateway's `x-atlas-user` and `x-atlas-channel`, or answers 401 before the
handler runs. `@Correlation()` gives the request's id. `callerOf(headers)` and `INTERNAL_HEADERS`
are the same rule as plain functions.

## The contract check (`@atlas/service-nest/contract`)

The stubs in `docs/architecture/openapi` are the contract (ADR-0014 §5). A service's test asserts:

```ts
assert.deepEqual(
  await contractDrift(
    app,
    new URL('../../../docs/architecture/openapi/things.yaml', import.meta.url),
  ),
  [],
);
```

Every operation served must be in the stub with the same method, path and `operationId`. A stub
operation not yet built is fine; `allow` lists a served route that is deliberately not public.

## Why no decorators here

Libraries have no build step: they load under Node's strip-only TypeScript, which cannot run a
decorator. This library calls Nest's APIs as functions (`createParamDecorator`, a filter without
`@Catch`). Its tests declare controllers, and run through `@swc-node/register` like a service's.
