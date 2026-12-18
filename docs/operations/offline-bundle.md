# The offline install bundle

Atlas installs into air-gapped facilities ([A9 / FR-PLat-7](../requirements/05-functional-requirements.md#platform)),
so the bundle is the only artifact an isolated site ever receives. Built by
[`scripts/build-bundle.mjs`](../../scripts/build-bundle.mjs).

It is the [Helm chart](../../infra/helm/README.md), Studio included, rendered with the site's values
files, plus every image it names. It holds **no credential**: the site creates the Secrets of
[deployment guide §4](deployment-guide.md#4-namespace-and-secrets), and `install.sh` loads and applies
nothing until they exist. The site follows [§14](deployment-guide.md#14-a-site-with-no-internet).

```sh
npm run bundle -- --version 0.1.0 -f infra/helm/profiles/pilot.yaml -f site.yaml
# → dist/bundle/atlas-0.1.0/

npm run bundle -- --version 0.1.0 -f site.yaml --with-keda 2.21.1   # + MTS autoscaling (EP-29.3)
npm run bundle -- --version 0.1.0 --dev                              # a DEMONSTRATION: see below
```

`-f` takes values files as `helm` does, later ones winning; the Atlas images are always the bundle's
version. The build **refuses** a render that would carry a credential (`postgres.auth.password` in a
values file) or a registry (`image.registry`: the bundle loads images onto the nodes, and a site with
a registry uses the chart directly). `bundle.json` records each values file by name and checksum, the
namespace, and the Secrets the site must create. Those are read from the render: every Secret a pod
or the Ingress names, split into the ones a pod cannot start without and the optional ones, which
`install.sh` lists as notes.

`--with-keda <version>` fetches that KEDA release's manifest (`--keda-manifest <file>` takes a copy
already downloaded), ships its images with the rest, and renders the chart as a cluster serving
KEDA's API would: `manifests/keda.yaml`, and `manifests/mts-scaledobject.yaml` from the chart's
`autoscaling.mts` values. The MTS Deployment then carries no `replicas`: KEDA owns the count
([mts.md §6.2](../architecture/services/mts.md#62-elasticity)). `install.sh` applies KEDA first,
server-side, waits for its API, then Atlas, then the ScaledObject. KEDA's `imagePullPolicy: Always`
is rewritten to `IfNotPresent`, or the kubelet would ask the registry it cannot reach instead of
using the image the bundle loaded.

> ⚠️ **`--dev` is a demonstration, never an install.** It renders the **dev** overlay instead of the
> chart: the accounts `dev` / `dev-password` and `rival` / `rival-password`, the database password
> `atlas`, signing keys published in this repository, unencrypted NodePorts and no Studio, because the
> smoke suite needs exactly that. The build says so when it runs, and so does `install.sh`'s header.
> Until [#709](https://github.com/atlasms/platform/issues/709) this was the bundle's only shape.

```
atlas-0.1.0/
├── images/            one tar per image (docker save) — every Atlas image AND every third-party image
├── manifests/         RENDERED Kubernetes YAML — no kustomize or helm needed to install
├── install.sh         verify → check the Secrets → load → apply
├── bundle.json        version, git commit, values files, Secrets, image IDs
└── SHA256SUMS         every file above
```

## Installing

```sh
./install.sh --verify-only     # integrity only
sudo ./install.sh --load-only  # on each node that will run Atlas: its images, where the kubelet looks
./install.sh                   # integrity, the Secrets, load images here, apply
```

`install.sh` verifies checksums **before** it loads anything and exits non-zero on any mismatch, so
a corrupted or altered bundle cannot be half-installed. It then checks the Secrets and stops with the
list of missing ones, before loading or applying anything. It loads with `ctr -n k8s.io images import`
where containerd's `ctr` exists (what a Kubernetes node actually runs) and `docker load` otherwise.
Images are loaded on the machine it runs on, which is why a cluster of several nodes runs
`--load-only` on each first.

## Choices worth knowing

**Manifests are rendered, not templated.** The installing site needs `kubectl` and nothing else —
no kustomize, no Helm, no chart repository. It also means what ships is exactly what was reviewed.
They are rendered from the [Helm chart](../../infra/helm/README.md) ([ADR-0006](../adr/0006-helm-chart.md)),
so a bundle and a Helm install with the same values are the same platform.

**Images are tagged with the bundle version, never `:dev` or `:latest`.** A floating tag inside an
air-gapped bundle is a lie: the artifact is fixed at build time, so the tag has to say which one.
`bundle.json` also records each image ID, which a tag cannot be reassigned away from, plus the git
commit that produced it — the first question in an incident is *what is actually installed*.

**The image list is derived from the rendered manifests, not hand-maintained.** Whatever the render
deploys is what the bundle ships: every Atlas image (built here, Studio from its own Dockerfile) and
every third-party image it depends on — Postgres, NATS, OpenSearch, and Temporal's server and schema
tools — which an air-gapped site cannot pull for itself. A hand-kept list drifts, and a missing image
fails nothing until the install is tried; so the bundle reads the same rendered documents it ships,
and `k8s:check` holds every Atlas image the chart names to something that can build it
([#512](https://github.com/atlasms/platform/issues/512)).

**The Secrets are read from the render too.** A Secret a pod needs is named in the manifests, so the
list `install.sh` checks cannot fall behind the chart.

**The bundle contains no Kubernetes.** The site brings its own cluster. Shipping a distribution
would still be wrong about the site's storage, networking and node topology.

**Integrity is checksums, not signatures.** `SHA256SUMS` detects corruption and tampering by
anyone who cannot rewrite the file; it does not prove origin. The
[runbook](17-operations-runbook.md) calls for a verified signature, and that needs a signing key
and a distribution path for the public half — **not yet implemented**, and the bundle does not
pretend otherwise.

## Verified, not asserted

**2026-12-18, the chart-rendered bundle** (#709), on a fresh single-node kind cluster with Traefik:

1. Built with a site values file (an Ingress with TLS): 13 Atlas images and 5 third-party, 2.2 GB. The
   build refused a values file holding a database password, and one setting `image.registry`.
2. `install.sh --load-only`, run on the node itself, loaded every image with the node's `ctr`.
3. `install.sh` with no Secrets created stopped at once, naming `atlas-tls`, `postgres-credentials` and
   `rim-internal-keys`, and applied nothing.
4. With them created, it applied; every pod came up with no restarts. The cluster recorded 71 image
   events, all **`already present on machine`**, none pulled.
5. Studio answered at `/` and on a deep link through the Ingress, the gateway at `/api` and `/auth`, and
   `/ws` upgraded. The first administrator was created with `bootstrap-admin.ts`.

**Earlier, the dev-overlay bundle** — the same path exercised, not described:

1. A kind cluster created from scratch, confirmed to hold **no Atlas images**.
2. The bundle copied in and installed with the node's own `ctr` — no registry, no network.
3. Kubernetes reported every image **`already present on machine`**: nothing was pulled.
4. The [smoke suite](../../infra/smoke/smoke.test.mjs) passed **8/8**, including minting a token
   and verifying it against IAM's JWKS.
5. Appending one line to a manifest made `install.sh` fail verification and abort with exit 1
   before loading anything — a checksum that never fails is not a check.

> That drill predates [#512](https://github.com/atlasms/platform/issues/512), when the bundle shipped
> only two of the platform's images and the cluster pulled the rest. The 2026-12-18 run above
> confirmed the full set loads with nothing pulled, but its machine was not cut off from the network:
> a run with no network at all is still owed before the next release.
