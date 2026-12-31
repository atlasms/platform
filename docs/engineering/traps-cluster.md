# Traps — cluster, Temporal and deployment

The kind/Helm deployment, Temporal and BMS, secrets, and readiness. Each one was found the hard way; moved here from
[AGENTS.md](../../AGENTS.md) §6, word for word. **Do not "modernise" any of them.**

## Temporal's worker needs glibc — BMS is not on Alpine

The TypeScript SDK's native core (`@temporalio/core-bridge`) ships linux **gnu** builds only. On `node:24-alpine` it fails to load (`ld-linux-x86-64.so.2` missing); with `gcompat` it fails to relocate (`gnu_get_libc_version`). Measured, not assumed — ADR-0010 evidence, `spikes/temporal/run.sh`. BMS builds on `node:24-slim`; every other service stays Alpine. Do not "unify" the base image, and do not add `gcompat` and call it fixed.

## BMS's worker prefers the build-time workflow bundle

`bundle.mjs` writes `apps/bms/dist/workflow-bundle.js` at image build, and the worker loaded it whenever it EXISTED — so a bundle left on a laptop by an earlier run made every test against a local Temporal run THAT day's workflow code against today's activities, and pass (found in EP-22.4: a week-old bundle). It now loads the bundle only when it is newer than every file in `apps/bms/src` (always, in the image) and logs when it falls back to bundling from source. Don't "optimise" the check away. Related: an activity's error reaches the workflow as `ActivityFailure` ("Activity task failed") — unwrap its `cause` where a person will read the reason.

## A just-registered Temporal namespace is not usable for seconds

BMS registers its namespace at start-up, and the frontend's namespace cache answers `NamespaceNotFound` for a few seconds afterwards — a start in that window failed CI once (#531) and would fail a fresh install's first start. `start()` retries `NamespaceNotFoundError` for a bounded 10 s, then rethrows. Do not widen it to other errors: a namespace that is really missing must still fail.

## Temporal's SQL pools are capped — keep them capped

`temporalio/server`'s defaults (20 per pool, idle connections kept) held **65 of the platform Postgres's 100** on the dev cluster once warm; every service then met `too many clients already` at random — the isolation suite (EP-30.2) found it as a 500 from Notifications' inbox, not a Temporal error. `SQL_MAX_CONNS`/`SQL_MAX_IDLE_CONNS`/`SQL_VIS_*` in `infra/k8s/base/temporal.yaml` (and so the chart). A new service with a pool adds to the same 100: count before raising either.

## The internal signing-key Secrets are OPTIONAL to the chart

`hsm-internal-keys`, `rim-internal-keys`, `hsm-read-keys`, `hsm-export-keys`, `iam-read-keys` and `mam-read-keys` (ADR-0008), and `media-url-keys` (ADR-0012), are referenced `optional: true`, so an install without them STARTS — and then refuses every placement in HSM, every recording hand-off, availability checks, every send-to-air, role/group inbox resolution, every ingest that names a category and every media URL Studio would play. The dev overlay generates them; a site creates them before the first install ([helm README](../../infra/helm/README.md)). A new signed pair adds its Secret there, to the dev overlay and to that table.

## `rollout status` returning is not "reachable through the Service"

The pod is Ready a few hundred ms to a couple of seconds before kube-proxy has programmed its endpoint; a request through the gateway in that window is `502 upstream "mam" unreachable`. Smoke went red on `main` on a docs-only commit: MAM listening at :10.995, the suite's first MAM-bound request at :11.978, three 502s, then green — 0 restarts. Gate on the upstream answering THROUGH the gateway (the smoke suite's third test), not on `kubectl` saying Available.

---

_Back to [AGENTS.md](../../AGENTS.md)._
