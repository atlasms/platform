# ADR-0014 — The domain services run on NestJS (Fastify adapter), compiled with SWC

- **Status:** Accepted (2026-12-21, by the product owner). Implementation tracked in #736, one PR
  per service: nine of the ten are merged (#737, #738, #740–#746) and `nx g service` generates a
  Nest service (#748). **HSM (#747) awaits its two reviewers and pairing** (AGENTS.md §5.7); until
  it merges, HSM is still bare Fastify on `main`.
- **Restores:** the stack the design chose before implementation:
  [system architecture §9](../architecture/02-system-architecture.md#9-technology-recommendations-non-binding),
  [service catalog §Recommended implementation stack](../architecture/03-service-catalog.md#recommended-implementation-stack),
  [A2](../README.md#assumptions-register). It does not change it.

## Context

The design says **NestJS** for the domain and control-plane services (modules, dependency
injection, decorators, generated OpenAPI) and **Fastify** for the thin edges (the gateway and the
WebSocket service). It also says NestJS "can run on the Fastify adapter, so it's one ecosystem, not
two".

The services were built otherwise. Each of the ten (MAM, IAM, HSM, RIM, MTS, BMS, Scheduling,
Integration, Notifications, Logging) is a bare Fastify app produced by `nx g service`, with the
same 200-line shell copied into each `app.ts` (correlation, tracing, golden signals, access log,
problem documents, probes). The reason was the toolchain: containers run `node src/main.ts` on
Node's strip-only TypeScript, and NestJS needs decorators and their type metadata, which strip-only
cannot run. The per-service docs recorded "Fastify, not NestJS" as they went, but the decision
itself was never revisited. On 2026-12-21 the product owner held the code to the design: **the
docs and the decisions made before implementation stand**, and the services move to NestJS now.

## Decision

1. **The ten domain services run on NestJS 12 with `@nestjs/platform-fastify`.** Fastify stays
   underneath, so its performance, `inject()` for tests and its content-type parsers are unchanged.
   The **gateway and the WebSocket service stay bare Fastify**, as the design's edge row says.
2. **One shell, `@atlas/service-nest`.** The cross-cutting behaviour every `app.ts` copied moves into
   one library, and `createServiceApp(module, options)` installs it:
   - correlation id: a ULID adopted only when well formed;
   - tracing, the golden signals and the access log;
   - one global exception filter that writes the platform's problem document for an `AppError`, a
     Nest `HttpException` or a Fastify error, and reports every 5xx where it is raised;
   - the probes (`/healthz`, `/readyz`, `/metrics`);
   - the served OpenAPI document (point 5).

   The library itself uses **no decorator syntax**. It calls Nest's APIs as functions, so it stays
   a source-only library like every other (`exports` → `./src/index.ts`).
3. **A service is modules, controllers and providers.** Routes are `@Controller` classes with
   `@Get`/`@Post`/… handlers. The logic they call is `@Injectable` providers. What `main.ts` wires
   (stores, brokers, policy client, clock) is provided under tokens: an interface has no runtime
   type, so ports are injected with `@Inject(TOKEN)`, and concrete classes by type.
   `build<Service>App(options)` keeps its signature and returns an initialised
   `NestFastifyApplication`, so every test still builds the app in memory and drives it with
   `app.inject()`. Validation stays with `@atlas/contracts` (the JSON Schemas are the contract);
   there is no `class-validator`. A handler keeps its HTTP status exactly: Nest answers a `POST`
   with 201 by default, so a 200 is written with `@HttpCode(200)`.
4. **Build: SWC.** A Nest service compiles with the one `.swcrc` at the repository root (legacy decorators, decorator metadata,
   `.ts` → `.js` import rewriting) and a `build` target, `swc src -d dist`. The image builds it in a
   build stage and runs `node apps/<svc>/dist/main.js`. The workspace libraries it imports still
   load as source under strip-only TypeScript, as before. Tests run through
   `@swc-node/register/esm-register`, since tsx (esbuild) cannot emit decorator metadata; typecheck
   is `tsc` with `experimentalDecorators` and `emitDecoratorMetadata`. Inside a Nest service's own
   `src/`, a constructor parameter property is allowed (the code is compiled). It stays banned in
   the libraries and the two edges, which still run strip-only.
5. **OpenAPI: the stubs stay the contract.** The hand-written stubs in
   [`docs/architecture/openapi`](../architecture/openapi/) are still written first, and Studio's
   types are still generated from them (`api:types`). Each handler carries
   `@ApiOperation({ operationId })` with the stub's id. The service serves its document at `/docs`
   (the UI) and `/docs-json`. Its test holds that document to the stub: every operation served is in
   the stub with the same method, path and `operationId`. A stub operation not yet built is allowed;
   a served one missing from the stub is not.
6. **No behaviour changes.** Each service's PR keeps its routes, statuses, bodies, problem
   documents, metrics and events as they are, and must pass that service's tests and the Smoke
   workflow on the cluster. One deliberate exception: a request no route answers, a malformed body
   or a body over the limit now gets the platform's problem document rather than Fastify's own
   error body, because every error goes through the one filter. A second: IAM and MAM, which
   adopted any non-empty `x-correlation-id`, now adopt only a ULID, the rule #306 decided (the id is
   input, and the audit contract says ULID) and every generated service already applied. Behind the
   gateway the id always is one.
7. **Order:** Logging first, which carries the shell and this ADR, then Notifications, MTS,
   Scheduling, RIM, BMS, Integration, IAM and MAM. **HSM** is correctness-critical (AGENTS.md §5.7):
   its PR is opened for two reviewers and pairing, not merged by an agent. `nx g service` then
   generates a Nest service.

## Consequences

- The services read the way the design describes them: modules, DI and decorators, with their
  operations listed at `/docs`.
- The copied shell goes away. A fix to correlation, tracing or error mapping is made once.
- A build step returns for the ten services, though not for the libraries. The images gain a build
  stage, and the image runs compiled JavaScript, not the source the tests ran. Source maps are kept,
  so stack traces still point at the `.ts` lines.
- `import type` must not be used for a class that is injected by type: decorator metadata needs
  the runtime value, and erasing the import makes the dependency `undefined` at startup
  ([traps-toolchain](../engineering/traps-toolchain.md)).
- Images grow by NestJS, `@nestjs/swagger` and the Swagger UI assets (a few MB each).
