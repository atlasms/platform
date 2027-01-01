# Traps — toolchain, build and contracts

Imports, the Nx graph, TypeScript config, container images, and the schema/contract checks. Each one was found the hard way; moved here from
[AGENTS.md](../../AGENTS.md) §6, word for word. **Do not "modernise" any of them.**

## Imports carry explicit `.ts` extensions

Correct — required by the no-build-step design. `allowImportingTsExtensions` is on. Don't strip them.

## Cross-package imports must use `@atlas/*`, never relative paths

`reference/` uses `../../contracts/src/index.ts` because it predates workspaces. **Rewrite on lift** and declare the dep in `package.json` — BOTH halves matter: with `useInferencePlugins: false` Nx builds this graph from `package.json` declarations, so an undeclared `@atlas/*` import produces **no graph edge** even though it resolves and typechecks, and a relative one never could. Either silently disables consumer-fanout CI for that package. **Enforced**: `npm run graph:check` (in `verify` and in CI, ahead of `nx affected`) diffs every import in `src/` and `test/` against the graph Nx actually computes, and names the fix.

## `ajv` must be imported by full specifier

Use `ajv/dist/2020.js` for **both** value and types. A bare `'ajv'` can resolve to an **ajv 6** copy (pulled in by eslint), whose `export =` typings are incompatible with v8's class. Runtime is fine; it fails only at type-time. Which copy is hoisted **changes with any dependency update** — ajv@8 sits at the root today, ajv@6 did before — so keep the full specifier regardless of what `node_modules` currently looks like. See [`libs/contracts/README.md`](../../libs/contracts/README.md).

## `docs/` is excluded from prettier

Deliberate — the markdown has hand-aligned tables that prettier would reflow. Don't remove it from `.prettierignore`.

## A missing graph edge can be correct

`messaging` genuinely does not import `contracts` (it is schema-agnostic). Don't "fix" it.

## Nx Cloud is off

Required: the build must work air-gapped ([FR-PLat-7](../../docs/requirements/05-functional-requirements.md#platform)). Keep caching local. `nx.json` says `neverConnectToCloud: true` — without it Nx 24 POSTs to the Nx Cloud API on EVERY run (a GitHub remote is enough) to mint the `cloud.nx.app/connect/…` link at the foot of its performance report. `affected.legacy: true` keeps `nx affected` selecting whole projects (Nx 24 picks tasks), which is what 01.3's consumer fanout is written against.

## `@types/node` tracks the RUNTIME, not `latest`

We run Node **24** (engines, CI `node-version`, `node:24-alpine`), so the types are pinned `^24`. Dependabot will offer 26; that is one major AHEAD and types APIs the runtime does not have. Two majors behind is equally wrong — it hides APIs that exist. Move this pin when the runtime moves, not before.

## `npm run verify` must include `npm ci --dry-run`

CI installs with `npm ci`, which REFUSES a `package-lock.json` out of sync with `package.json`. Nothing else locally does — `npm install` silently reconciles the two, so an override or a dep edit passes every local check and fails CI in 6 seconds. That is what `lock:check` is for; do not drop it from `verify`.

## An override for a package only a workspace asks for does not reach the lock

The root `overrides` hold three packages above what their users ask for, because of security advisories: `minimatch` and `@isaacs/nonrecursive-glob-match` (`nx` and `@nx/devkit` pin exact old versions) and `glob` 15 (`@fastify/static` asks for `^14`, in 10 and 11 alike, and 14 has no fix).

The first two work as expected. `glob` does not: only `@atlas/service-nest` declares `@fastify/static`, and npm 11.6 applies an override to such a package when it resolves without a lock, but ignores it when there is one. Nothing warns you.

- **To move it,** resolve in a scratch copy of the `package.json` files with no lock, copy the entries for `glob` and what it needs into our lock, and run `npm install`. It then stays through an install, an added package and an update of a named one.
- **A bare `npm update` puts `glob` 14 back.** Run `npm ls glob` after one. It should say 15, marked `invalid: "^14.0.0"`: that is the override, not a fault.
- **Deleting only `glob`'s own lock entry removes the package.** `npm ci --dry-run` still passes, and `npm audit` reports 0 vulnerabilities, because it is not there. Every service then fails to start.

The jump to 15 is safe here: `@fastify/static` calls `glob()` only with `wildcard: false`, and `@nestjs/swagger`, its one user, does not set that. Drop the override when `@fastify/static` asks for 15, and the other two when `nx` asks for the fixed versions.

## An Angular bump moves the root `overrides` too

The root `package.json` pins the framework (`@angular/core`, `common`, `compiler`, `forms`,
`platform-browser`, `router`) in `overrides`, so every workspace resolves ONE copy (#588's two-cores
split). Dependabot's Angular group changes only `apps/studio/package.json`. The override then holds
the old version against Studio's new range, and the lock comes out half-moved. In #688,
`@angular/core` stayed hoisted at the old version while `@angular/compiler` nested under Studio:
every Studio spec failed to load ("Cannot find package '@angular/compiler'"), and `npm ci` refused
the lock. To fix it, move the override to the new version, drop the lock's `@angular/*` entries
and re-resolve with `npm install`, then confirm with `npm ci --dry-run` and `npm ls @angular/core`
(one copy).

## No `baseUrl`/`paths` in any tsconfig

`baseUrl` is deprecated in TS 6 and stops working in 7. It only ever anchored `paths`, and `paths` was dead config: these are npm workspaces, so `@atlas/foo` resolves via the `node_modules` symlink and that package`s own `exports`. Do not add either back to "fix" an import — fix the workspace dep instead.

## Never use a constructor parameter property — outside a NestJS service's own code

The libraries and the two edges (the gateway, the WebSocket service) run as source on Node's **strip-only** TypeScript support, which refuses syntax that _emits_ code — parameter properties, enums, namespaces, decorators. One anywhere in their import graph breaks **every** container at startup while every test still passes. Enforced by eslint.

A NestJS service's own `src/` is compiled by SWC ([ADR-0014](../adr/0014-nestjs-services.md)), so a parameter property, Nest's injection idiom, is allowed there: eslint lists the ported services in `NEST_SERVICES`. The libraries it imports are still loaded as source, which is why `@atlas/service-nest` calls Nest's APIs as functions and declares no decorator.

## Anything that starts a NestJS service's file runs its `dist/`

The image runs `dist/main.js` for a Nest service, but a manifest can start another of its files: RIM's recorder worker is RIM's image with `args: [node, …/recorder-main…]`. Pointed at the source, it imports the service's index and with it the decorated controllers, and Node's strip-only TypeScript refuses them at startup. A second entrypoint runs `apps/<svc>/dist/<file>.js`, with `--enable-source-maps`, like the first; RIM's `rim-recorder.yaml` is the precedent. Or, where operators already type the source path (IAM's `bootstrap-admin.ts`, in the guides, the chart's NOTES and the offline bundle), the script imports the modules it needs directly, never the service's `index.ts`, and a test spawns plain `node` on it so a decorator entering its import graph fails CI.

## A NestJS service's tests run through SWC, never `tsx`

`tsx` is esbuild, and esbuild does not emit decorator metadata. Nest then cannot resolve a dependency injected by type, and fails with `Nest can't resolve dependencies of X (?)`. A Nest service's `test` script is `node --import @swc-node/register/esm-register --test …`, which reads the tsconfig's `experimentalDecorators` and `emitDecoratorMetadata`.

## A class injected by type is never an `import type`

Decorator metadata names the constructor's parameter types at RUNTIME. `import type { Thing }` (or an inline `type` specifier) erases the import, the metadata says `undefined`, and the service dies at startup while typecheck passes. eslint's `consistent-type-imports` knows this for the files in `NEST_SERVICES` (its parser options set `emitDecoratorMetadata`), so it does not ask for the `type`. An interface, which has no runtime value, is injected with `@Inject(TOKEN)` instead.

## Nest answers a `POST` with 201

Fastify answered 200 unless told otherwise; Nest's default for `@Post()` is **201**. A port keeps every status as it was, so a POST that answered 200 carries `@HttpCode(200)`. The service's tests are what catch it.

## Nest's own failure is silent unless `abortOnError` is off

With `logger: false` (the services log through service-kit) and Nest's default `abortOnError: true`, a provider Nest cannot resolve makes it call `process.exit(1)` and print nothing. The shell sets `abortOnError: false`, so the error is thrown out of `createServiceApp` with its message. Keep it that way.

## An image installs ONE workspace's dependencies

The Dockerfile runs `npm ci --workspace=@atlas/<service>`: the service, the `@atlas/*` libraries it DECLARES and their dependencies — nothing a sibling needs. It is why no image but BMS carries Temporal's SDK (176 MB). The flip side: a package a service imports without declaring it resolves on a laptop (the whole tree is installed there) and is MISSING in the image. `graph:check` catches an undeclared `@atlas/*` import; a third-party one shows only in the image — declare it (`feelin` in BMS was one).

## Container images copy nested `node_modules`

Not just the root. `ajv@8` lives in `libs/contracts/node_modules` because eslint hoists an incompatible `ajv@6` to the root; an image with only the root tree dies on a package npm installed correctly. See [`infra/docker/Dockerfile`](../../infra/docker/Dockerfile).

## A file in `generated/` must be in `SPECS`

`rim.types.ts` carried the `GENERATED … DO NOT EDIT` banner while `scripts/generate-api-types.mjs` listed only iam and mam, so `api:check` never compared it for a month — and it had drifted, typing three optional contract fields as required (hence `NaN GB` in the ingest queue). Adding a Studio client for a service means adding its contract to `SPECS` in the same change.

## A comma ends an unquoted value inside `{ … }` in YAML

The OpenAPI stubs use flow mappings, and in one `{ type: string, description: Why it failed, or why not. }` is a description of "Why it failed" plus a KEY named "or why not." with a null value. Nothing breaks — JSON Schema ignores unknown keywords — so the contract and every doc comment generated from it silently say half of what was written. Seventeen sat in four contracts. Quote any description with a comma in a flow mapping; `api:check` now fails on a key with no value in ANY contract.

## An `enum` in a schema is a Tier-0 decision; make it once, in `common`

Code branches on a Tier-0 enum; an operator manages a Tier-1/2 list. An `enum` keyword looks identical either way, so the decision is written down: `docs/architecture/schemas/tier0-enums.json`, by pointer, with the reason — and `tier0:check` fails on a new enum that is not there. A shared enum is ONE `$def` in `common.schema.json`, `$ref`'d from every site: "task kind" was three inline copies with two value sets, and the BMS event could not express a task the BMS workflow definition allowed. If the honest reason is "an operator should manage this", it is not an enum.

## CI does not `apt-get install` a tool

The runner's apt goes through Azure's Ubuntu mirror, which at times serves at KB/s. `apt-get install ffmpeg` (~100 packages) then ran out the CI job's 20 minutes on its own, and two unrelated Dependabot PRs went red for it. A tool the tests need comes out of a pinned image instead: the `Install ffmpeg` step in [`ci.yml`](../../.github/workflows/ci.yml) copies two static binaries out of `mwader/static-ffmpeg:<version>@sha256:…`. Docker Hub is where every other image the job uses comes from, and the digest makes every run the same build. Give such a step its own `timeout-minutes`, so a slow download fails in minutes with its own name on it. When you change the tag, change the digest with it.

---

_Back to [AGENTS.md](../../AGENTS.md)._
