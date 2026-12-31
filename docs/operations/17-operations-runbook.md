# Operations Runbook

> How Atlas is **installed, upgraded, backed up, recovered, and cut over** — the procedures that
> turn the [availability targets](../requirements/06-non-functional-requirements.md#availability)
> (RTO < 1 h, RPO < 5 min metadata) from numbers into repeatable steps. This is the ops counterpart
> to the [hardware requirements](../requirements/07-hardware-requirements.md) (sizing) and the
> [system implementation plan](../roadmap/16-system-implementation-plan.md) (building).
>
> **Installing or restoring a site now? Use the [deployment guide](deployment-guide.md)** — every command,
> in order. This runbook holds the principles, targets and scenarios behind it.
>
> Audience: ops / SRE / deployment engineers. Scope: **on-prem, hybrid, and SaaS**
> ([deployment shapes](../architecture/02-system-architecture.md#7-deployment-shapes)).

## 1. Principles

1. **Everything is a container + a contract.** Services are stateless deployables; **all durable
   state is in the data plane** (Postgres, the media storage, OpenSearch, broker) — so recovery
   is "restore the data plane, redeploy the stateless tier."
2. **Config is data, secrets are mounted.** [Bootstrap config](../architecture/configuration-and-reference-data.md#3-what-this-is-not-bootstrap-configuration)
   is env/secret; [reference data](../architecture/configuration-and-reference-data.md) is seeded and
   promotable. Neither is hand-typed on a live box.
3. **No step assumes the internet.** Every procedure has an **air-gapped path**
   ([A9](../README.md#assumptions-register)).
4. **Rehearse recovery, don't discover it.** Backups are worthless until a restore drill has passed;
   DR is a scheduled exercise, not a first-time event during an incident.
5. **Forward-only schema, expand→migrate→contract.** Upgrades never require downtime for a schema
   change; rollbacks never hit a schema they can't read.

## 2. Topology recap (what has to come up, in order)

```
data plane              →  domain services                       →  edge
Postgres                   IAM, MAM, HSM, MTS, RIM (+ recorders),    API Gateway
NATS (JetStream)           Scheduling, BMS, Notifications,           WebSocket
OpenSearch                 Integration, Logging                      Studio (static files)
Temporal (on Postgres)
```

No manual sequencing: services wait for Postgres for up to two minutes, retry the broker in the
background, and Kubernetes readiness probes keep traffic away until they are ready.

> **Designed, not deployed.** Design documents also name MongoDB, Redis and a vault. No service uses
> them today: structured and document state is in Postgres, MAM's cache is in-process, and secrets are
> Kubernetes Secrets. Nor is there an `atlas` command-line tool: where an older document says
> `atlas migrate`, `atlas ref`, `atlas doctor` or `atlas bundle`, use §3, §4 and §9 here.

## 3. Installation

**The procedure is the [deployment guide](deployment-guide.md)**: images, secrets, storage, the chart,
Studio, TLS, the first administrator, configuration and verification, in order and rehearsed. This
section says which path applies and why.

| Path | Use it for |
|------|------------|
| [Helm chart](../../infra/helm/README.md) + the guide | Every production install, and the pilot |
| [`infra/k8s/overlays/staging`](../../infra/k8s/README.md#the-staging-overlay-ep-075-the-production-shape-as-code) (Kustomize) | Our own staging environment |
| [Offline bundle](offline-bundle.md) | A site with no registry: the chart rendered with its values, every image, `kubectl` to install |
| `npm run k8s:up` ([SETUP](../../SETUP.md)) | A developer's machine |

### 3.1 The MVP pilot

[EP-21.2](../roadmap/21-epic-breakdown.md) installs with the chart
([ADR-0006](../adr/0006-helm-chart.md)) and its pilot profile,
[`infra/helm/profiles/pilot.yaml`](../../infra/helm/profiles/pilot.yaml), sized for the
[minimum viable footprint](../requirements/07-hardware-requirements.md#9-minimum-viable-footprint-for-the-mvp-milestone)
at its small end (3 × 8 vCPU / 32 GiB, two CPU transcode workers). `npm run k8s:check` renders the chart
with that profile in CI and fails if its requests stop fitting three such nodes with a quarter of each
left over, or if one pod would not fit one node. The nodes' local disk must hold each MTS worker's
200 GiB scratch (requested as ephemeral storage).

### 3.2 Migrations, reference data, the first administrator

- **Migrations** run inside each service as it starts, in its own schema, under a lock. There is no
  separate step and nothing to run by hand.
- **Reference data** ships as code defaults, so a new install needs no seed. To carry settings and
  vocabularies from staging to production use `npm run ref` ([tools/ref](../../tools/ref/README.md)).
- **The first administrator** is created once, from inside the IAM pod, with
  `node apps/iam/src/bootstrap-admin.ts` ([deployment guide §8](deployment-guide.md#8-create-the-first-administrator)).
  It is audited like any account creation and refused once an administrator exists. No account is
  seeded, and the dev cluster's `ATLAS_SEED_*` variables must never be set in production.

### 3.3 Air-gapped install ([FR-PLat-7](../requirements/05-functional-requirements.md#platform))

The same install, from the [offline bundle](offline-bundle.md) or from images carried in by hand to a
site registry: [deployment guide §14](deployment-guide.md#14-a-site-with-no-internet). Integrity is by checksum;
signing the delivery is not implemented.

### 3.4 SaaS / hybrid (design; the site connector is not built)
Vendor-hosted control/data plane; the customer runs the **[site connector](../architecture/02-system-architecture.md#saas)**
(a thin HSM edge) so send-to-air can write onto the control-room LAN. The connector is the only
on-prem component and follows the same upgrade cadence.

## 4. Upgrade & rollback

### 4.1 Zero-downtime rule: expand → migrate → contract
Schema changes ship in **three separable steps across releases**, never one:
1. **Expand** — add new columns/indices/tables, nullable/defaulted; old code ignores them.
2. **Migrate** — backfill; dual-write if needed. New code reads new *and* old.
3. **Contract** — a **later** release drops the old shape, once no running code reads it.

This is what makes a rollback safe: release _N+1_ never removes what release _N_ needs.

### 4.2 Procedure
Commands: [deployment guide §12](deployment-guide.md#12-upgrade-roll-back-resize).

1. Pre-flight: every pod Ready, the dead-letter count 0 (`scripts/dlq.mjs count`), free space on every
   volume, last night's backup succeeded.
2. **Back up** the databases (§5) and **snapshot reference data** (`npm run ref -- export`).
3. `helm upgrade` to the new image tag. Each service applies its own **expand** migrations as it starts,
   then takes traffic when ready. Contracts are versioned, so a new producer and an old consumer
   interoperate (tolerant-reader,
   [Messaging §1.3](../architecture/04-messaging-and-data.md#13-message-envelope)). Services with one
   replica (IAM, HSM, RIM and others) are briefly unavailable.
4. Verify (§8); watch error rate + DLQ for the bake period.
5. Schedule the **contract** migration for a subsequent release.

### 4.3 Rollback
- **Code:** redeploy the previous image tag (Helm rollback). Safe because the schema is still in its
  expanded, backward-compatible state.
- **Data:** only if a migration corrupted data — restore the pre-upgrade backup
  ([deployment guide §11](deployment-guide.md#11-restore)). What was written since is lost.
- **Never** run a *contract* migration you cannot roll back without a restore; that is the whole
  point of deferring it.
- **Studio** is static files in an image of its own; roll back by redeploying its previous tag.

## 5. Backup & restore (meeting RPO < 5 min)

> **What exists today:** a nightly logical dump and a rehearsed restore —
> [deployment guide §10–11](deployment-guide.md#10-back-up) has the job and the commands for a site. That
> is an RPO of a day, not five minutes. Continuous WAL archiving is not stood up; a site that needs the
> target runs its own PostgreSQL with point-in-time recovery. The table is the target design.

| Store | What | Method | Cadence → RPO |
|-------|------|--------|---------------|
| **Postgres** (metadata, identity, ledger, schedules) | the SoR for structured state | streaming WAL / PITR + nightly base backup | continuous → **< 5 min** ([NFR-AVAIL-6](../requirements/06-non-functional-requirements.md#availability)) |
| **Temporal** (BMS's running workflows — [ADR-0010](../adr/0010-bms-durable-runtime.md)) | instance state + history | **two databases beside `atlas` on the same Postgres** (`temporal`, `temporal_visibility`) — backed up with it, by the same method; a dump of `atlas` alone restores every definition and loses every running workflow | as Postgres |
| **Object storage** (asset files) | the bytes | tier replication + versioning; masters protected by [tiering + checksum](../architecture/services/hsm.md) | replicated; **RPO = last placement** |
| **OpenSearch** (search + audit/history) | projections | rebuildable from events; snapshot the audit index (compliance) | snapshot hourly; **rebuild** for search |
| **Broker** (JetStream) | in-flight + retained streams | replicated streams; periodic stream backup | replicated |
| **Secrets** (database password, signing keys, storage credentials) | Kubernetes Secrets | a copy in the site's password manager or secrets backend | per change |
| **Reference data** | vocabularies/settings/registries | `npm run ref -- export` bundle (a convenience: it is in Postgres too) | per change |

**Key point:** search and history indices are **projections** — treat them as rebuildable from the
audit/event log rather than as primary backups. Only the audit store itself (compliance record) and
the structured/document/object stores are authoritative.

**Restore drill (quarterly, required before v1.0 GA):** restore Postgres to a scratch
namespace at a chosen PITR timestamp, rebuild indices from events, verify a sample of assets resolve
end-to-end (metadata ↔ file ledger ↔ bytes ↔ checksum). A restore is not "done" until the smoke
suite passes against it.

> **As built — the first drill, rehearsed (EP-21.3, 2026-10-04).** `npm run drill -- --yes`
> ([`scripts/restore-drill.mjs`](../../scripts/restore-drill.mjs)) on the kind dev cluster. It is a
> **logical** drill — `pg_dump` of the one database every service's schema lives in, and a tar of
> HSM's online tier — because continuous WAL archiving (the table above) is not stood up yet; that
> needs its own decision (a tool and an archive target) and an ADR. The order is the one a PITR
> restore must keep too:
>
> 1. **Quiesce** — every service outbox drained (logging has none: it is the sink), every service
>    and the recorder workers stopped, HSM's operation queue idle. HSM stays up only to read its bytes.
> 2. **Back up and fingerprint** — rows per table in every service schema, the audit log's chain head
>    (seq and hash) per channel, and every live file's path and checksum.
> 3. **Destroy** the namespace, volumes included; **reinstall** from the same manifests with every
>    service held at zero.
> 4. **Restore the data plane first**: a fresh database, `pg_restore`; then HSM's bytes, with HSM
>    *started* but not *Ready* — its readiness asks IAM, which is still down, by design.
> 5. **Verify before anything writes**: the same row counts, the same chain heads, the same ledger,
>    and every ledger file's bytes hashing to the ledger's checksum.
> 6. **Start the services.** OpenSearch is NOT restored — the projector rebuilds the hot index from
>    Postgres ([ADR-0005](../adr/0005-audit-log-storage.md)). Then the smoke suite and the MVP journey.
>
> First full run: 2.1 MB database, 757 MB online tier; 55 tables, one chain head
> (`ch12` at seq 5462), 353 files — every check equal, every file's bytes matching, smoke 34/34,
> the journey 12/12. **Destroy to smoke-green: 893 s** (RTO < 1 h). The online tier dominates: 7 min
> to stream 757 MB through `kubectl exec`, 4 min to hash 353 files one exec each — a facility's
> library makes this the step to engineer (restore from replicated object storage, verify by
> sampling), as the table above already says. Found on the way: a restore that waits for HSM to be
> Ready never finishes while IAM is held back; and from Git Bash, a hand-typed
> `kubectl exec … tar -C /storage` is rewritten to a Windows path — set `MSYS_NO_PATHCONV=1` (the
> script calls kubectl directly and is not affected).
>
> **Second run — with BMS and Temporal (EP-22.3, 2026-10-12).** The drill had not been touched
> since BMS shipped, so it neither stopped BMS nor counted its schema; and with Temporal deployed, a
> dump of `atlas` alone would restore every workflow definition and lose every running instance.
> Now BMS and Temporal stop with the services, `bms` is fingerprinted with the other schemas, and
> `temporal`/`temporal_visibility` are dumped, dropped, restored and compared (executions and their
> visibility rows) with `atlas`. 4.2 MB database + 57 kB + 45 kB for Temporal's, 1.6 GB online tier;
> 63 tables, chain head `ch12` at seq 11393, 757 files — every check equal, every file's bytes
> matching, smoke 38/38, the journey 12/12. **Destroy to smoke-green: 612 s.** Temporal's tables
> held no executions yet (no workflow has run in the cluster before EP-22.3's worker), so this run
> proves the mechanics; the crash test (ADR-0010 check 4) is where a waiting instance is restored.
>
> **Third run — a workflow instance across the restore (EP-22.3, 2026-10-12).** The drill now
> starts a one-wait workflow instance before the quiesce and leaves it WAITING; it is in the backup
> (Temporal's executions: 7), comes back with it, and — signalled on the restored cluster after the
> smoke suite and the journey — completes, its history intact. 4.7 MB database, 1.8 GB online tier;
> 66 tables, 835 files; smoke 39/39, the journey 12/12. **Destroy to smoke-green: 712 s.**

### 5.1 Temporal (BMS's runtime — ADR-0010)

One Deployment (`temporal`, one replica — its membership ring is a topology decision, not a replica
count), the server image `temporalio/server`, its state in `temporal` and `temporal_visibility` on
the platform's Postgres. Its **schema initContainer** (`temporalio/admin-tools`, `temporal-sql-tool
--plugin postgres12`) creates both databases if absent and migrates them on every start —
idempotent, so an image upgrade upgrades the schema. It reads `DYNAMIC_CONFIG_FILE_PATH` from the
`temporal-dynamicconfig` ConfigMap and **will not start without it**. Ready = its frontend answers
`SERVING` on its gRPC health service.

```sh
kubectl -n atlas run temporal-probe --rm -i --restart=Never --image=temporalio/admin-tools:1.32.1   --command -- temporal operator cluster health --address temporal:7233      # SERVING
kubectl -n atlas logs deployment/temporal -c schema                            # the migration
```

**BMS** ensures its namespace (`atlas`) when it connects, runs the worker in its own pod, and
reports `temporal` in its readiness (not critical: authoring needs no runtime; starting an instance
answers 503 until Temporal is back). A BMS pod whose worker dies exits and is restarted. The
instances survive both pods dying — `npm run crash:bms` force-kills the server and the worker mid-
timer and checks the instance finishes with a gapless history (ADR-0010 check 4).

Its frontend has **no authentication**: it is a ClusterIP Service, never routed by the gateway or
an Ingress, and only BMS is given its address. A site running its own Temporal sets
`temporal.enabled: false` and `temporal.host` in the chart. Restores: its databases are dumped and
restored with `atlas`, and it is stopped with the services during the quiesce (the drill does both).

## 6. Disaster recovery (meeting RTO < 1 h)

| Scenario | Response |
|----------|----------|
| **Single service/pod loss** | Kubernetes reschedules; HA replicas absorb it ([NFR-AVAIL-2](../requirements/06-non-functional-requirements.md#availability)). No procedure. |
| **Data-plane node loss** | *Today:* each component is one instance. Kubernetes restarts it on another node if its volume can move there; with node-local storage, restore from backup. *Target (EP-42):* automatic failover (Postgres replica promote, JetStream re-replicate). |
| **Zone/site loss** | Fail over to the standby target: restore data plane from PITR + replicated object storage, redeploy the stateless tier from the registry/bundle, repoint the edge. Budget the hour: ~min restore + redeploy + smoke. |
| **Corruption / bad migration** | §4.3 data rollback: restore to the last good PITR, replay events forward. |
| **Checksum mismatch on a master** | HSM quarantines it and repairs it from another copy by itself, within minutes; the alert says when there is none, and `repair-failed` when none would do ([HSM §6.2](../architecture/services/hsm.md#62-integrity-sweep)); no full-DR needed. |

DR runbook per deployment names the standby location, the restore order (data plane → services →
edge, §2), and the owner. **Chaos/failover drills** are scheduled in
[Phase GA](../roadmap/16-system-implementation-plan.md#5-phase--technical-deliverables).

## 7. Cutover (legacy → Atlas)

No legacy data migration ([A11](../README.md#assumptions-register)) — cutover is **operational**, not
a data import:
1. Run Atlas **in parallel**, ingesting new media, while legacy still airs.
2. Move channels one at a time: point ingest sources and the playout hand-off at Atlas; keep legacy
   as fallback for a defined window.
3. Validate a full **ingest → approve → schedule → send-to-air** cycle on the real control room
   before decommissioning the legacy path for that channel.

## 8. Smoke & health verification

- **Health/readiness:** every service exposes `service-kit` `/healthz` (liveness) and `/readyz`
  (dependencies) ([system plan §3.6](../roadmap/16-system-implementation-plan.md#36-observability-baseline)).
- **On a site** (post-install/upgrade/restore): `npm run acceptance` — one real file from upload through
  transcode, search and approval to a validated schedule, with its audit history and live events
  ([deployment guide §9](deployment-guide.md#9-configure-the-site)). It leaves a test asset behind.
- **On the dev cluster:** `npm run smoke` and the other suites, which need its seeded accounts. None of
  them sends a schedule to air: a destination takes a deployment-wide administrator, which the seeded
  account is not. Check it by hand ([deployment guide §9](deployment-guide.md#9-configure-the-site)).
- **Golden signals** per service (latency, error rate, saturation) + Atlas specifics: **DLQ depth,
  restore-ETA accuracy, checksum-mismatch count, export duration** ([HSM §12](../architecture/services/hsm.md#12-observability)).

**Pilot feedback and defects** follow [pilot feedback & triage](pilot-feedback.md): reports carry
Studio's `error ref` (the correlation id), a **critical** report is an incident handled from §6, and
triage runs daily during pilot weeks.

## 9. Routine operations

| Task | How |
|------|-----|
| Add a channel/tenant | Create its first user with the new `channelId`, then its categories and grants ([deployment guide §9](deployment-guide.md#9-configure-the-site)). There is no channel registry. |
| Rotate a secret/credential | Update the Kubernetes Secret and restart the services that mount it. **The database password:** `ALTER ROLE` in Postgres first, then the Secret, then restart every service and Temporal — Postgres ignores a changed Secret. Storage creds live only in HSM ([NFR-SEC-4](../requirements/06-non-functional-requirements.md#security--privacy)). The internal signing keys (`hsm-internal-keys`, `rim-internal-keys`, `hsm-read-keys`, `hsm-export-keys`, `iam-read-keys`, `mam-read-keys`, `media-url-keys` — [ADR-0008](../adr/0008-internal-signed-calls.md)) rotate without downtime: each Secret's `keys` is a list the verifier accepts whole and the signer reads from the front — put the new key FIRST, roll the services that mount it, then remove the old one ([helm README](../../infra/helm/README.md#the-internal-signing-keys--create-them-before-the-first-install)). |
| Change reference data | Admin UI or `npm run ref -- import` → emits `config.changed`; no redeploy. |
| Scale MTS for a spike | Raise `replicas.mts`, or let [KEDA](../../infra/helm/README.md#autoscaling-mts) follow the queue; a removed worker's job goes back on the queue. |
| Drain a node | `kubectl drain --ignore-daemonsets --delete-emptydir-data`. Two-replica services stay up; a single-replica one (IAM, HSM, Postgres, …) is down while it moves, and cannot move if its volume is node-local. |
| Inspect a stuck flow | BMS instance view + the correlation id across logs/traces. |
| Replay a DLQ'd message | After fixing the cause, `scripts/dlq.mjs replay <id>` ([how to reach the broker](deployment-guide.md#13-monitor)); consumers are idempotent. |

## 10. Observability & alerting baseline

Logs/metrics/traces from `service-kit`; the [Logging & Analytics](../architecture/services/logging-analytics.md)
service is the audit + ops sink and raises [`alert.raised`](../architecture/schemas/events/alert.raised.payload.schema.json)
on thresholds (DLQ growth, checksum-mismatch rate, restore-ETA breach, storage-target down) →
[Notifications](../architecture/services/notifications.md). Every access-control **denial** and access
to raw logs is itself audited ([FR-AUD](../requirements/05-functional-requirements.md#audit)).

## 11. Open items

- Multi-site replication **topology** and the DR RPO/RTO drill matrix — tracked in
  [HSM §14](../architecture/services/hsm.md#14-open-questions--future).
- LTO/tape library driver matrix vs cloud-archive-only for the offline tier.
- Per-tenant encryption-key rotation runbook for the dedicated-tenancy tier.

---
_Related: [Deployment Guide](deployment-guide.md) · [Hardware & Infrastructure](../requirements/07-hardware-requirements.md) ·
[System Architecture §7–8](../architecture/02-system-architecture.md#7-deployment-shapes) ·
[System Implementation Plan](../roadmap/16-system-implementation-plan.md) ·
[Configuration & Reference Data](../architecture/configuration-and-reference-data.md) ·
[NFR Availability](../requirements/06-non-functional-requirements.md#availability)._
