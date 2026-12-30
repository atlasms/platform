# Architecture decision records

One file per decision that is **expensive to reverse**: a datastore, a broker, a protocol, a
framework that ends up in every service. Not every choice needs one — if it can be changed in an
afternoon behind an interface, just change it.

**Naming:** `NNNN-short-slug.md`, numbered in the order decided, never renumbered.

**Status:** `Proposed` → `Accepted` → (`Superseded by NNNN` | `Deprecated`). An accepted ADR is
never edited to change its decision; a new ADR supersedes it and links back. The record of what we
believed *at the time*, and why, is the point.

**Sections:** Context · Options · Evidence · Decision · Consequences · Revisit when.

The *Evidence* section is what separates these from opinion. Where a spike produced numbers, the
numbers go in, along with the harness that produced them, so a future reader can re-run it and
disagree with data.

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-message-broker.md) | NATS JetStream as the message broker | Accepted |
| [0002](0002-deployment-target.md) | Kubernetes + Kustomize as the deployment target | Accepted |
| [0003](0003-observability-stack.md) | Prometheus + Loki + Grafana + Alloy, as an optional overlay | Accepted |
| [0004](0004-tracing-implementation.md) | W3C Trace Context + OTLP written by hand, not the OTel SDK | Accepted |
| [0005](0005-audit-log-storage.md) | The audit log: Postgres as the record, OpenSearch as a derived hot index | Accepted |
| [0006](0006-helm-chart.md) | The Helm chart for distribution, generated from the manifests | Accepted |
| [0008](0008-internal-signed-calls.md) | A service's own components call each other with HMAC-signed internal requests | Accepted |
| [0007](0007-recorders.md) | Recorders: padded, overlapping hour files captured by two alternating workers from IP feeds, handed to ingest by upload | Accepted |
| [0009](0009-hsm-storage-and-placement.md) | HSM: filesystem + S3 drivers behind one port; producers push bytes to HSM, signed over the file's checksum | Accepted (paired review owed) |
| [0010](0010-bms-durable-runtime.md) | BMS runs workflows on Temporal, self-hosted on the platform's Postgres, behind the `Effects` boundary | Accepted (all four checks passed; BMS on `node:24-slim`) |
| [0012](0012-signed-media-urls.md) | A browser reads media through a short-lived URL MAM signs and HSM serves with HTTP Range; the gateway's `/media/` route is public and streamed | Accepted (paired review owed: HSM's read path) |
| [0011](0011-editing-proxy-scrubbing.md) | The editing proxy is short-GOP H.264, scrubbed with `requestVideoFrameCallback` (no WebCodecs in v1) | Accepted (Chrome + Firefox frame-exact via `floor` mapping; GOP 12) |
| [0014](0014-nestjs-services.md) | The domain services run on NestJS (Fastify adapter) inside one shell, compiled with SWC; the OpenAPI stubs stay the contract | Accepted (all ten domain services ported, #736) |
| [0015](0015-hsm-tiering-restore-sweeps.md) | HSM tiering: tiers are targets on the existing drivers (plus S3 archive classes), a restore keeps the lower copy, policies follow placements in schedules | Proposed (reviewed with the EP-36 pull requests) |
| [0013](0013-service-principals.md) | A service calls another service's public API as an IAM service principal, with a 5-minute token from a client secret, through the gateway | Accepted (IAM part flagged for review by people) |
