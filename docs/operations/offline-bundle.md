# The offline install bundle

Atlas installs into air-gapped facilities ([A9 / FR-PLat-7](../requirements/05-functional-requirements.md#platform)),
so the bundle is the only artifact an isolated site ever receives. Built by
[`scripts/build-bundle.mjs`](../../scripts/build-bundle.mjs).

> ⚠️ **Not for production as built.** The bundle is rendered from the **dev** overlay, so it installs the
> accounts `dev` / `dev-password` and `rival` / `rival-password`, the database password `atlas`, signing
> keys published in this repository, and unencrypted NodePorts. It also has no Studio. Use it to
> demonstrate or rehearse. For a real isolated site follow the
> [deployment guide §14](deployment-guide.md#14-a-site-with-no-internet).

```sh
npm run bundle -- --version 0.1.0
# → dist/bundle/atlas-0.1.0/

npm run bundle -- --version 0.1.0 --with-keda 2.21.1   # + MTS autoscaling (EP-29.3)
```

`--with-keda <version>` fetches that KEDA release's manifest (`--keda-manifest <file>` takes a copy
already downloaded), ships its images with the rest, and adds `manifests/keda.yaml` and
`manifests/mts-scaledobject.yaml` — the chart's own ScaledObject, rendered for the overlay's
namespace. The MTS Deployment then carries no `replicas`: KEDA owns the count
([mts.md §6.2](../architecture/services/mts.md#62-elasticity)). `install.sh` applies KEDA first,
server-side, waits for its API, then Atlas, then the ScaledObject. KEDA's `imagePullPolicy: Always`
is rewritten to `IfNotPresent`, or the kubelet would ask the registry it cannot reach instead of
using the image the bundle loaded. Edit min/max in `mts-scaledobject.yaml` before installing.

```
atlas-0.1.0/
├── images/            one tar per image (docker save) — every Atlas service AND every third-party image
├── manifests/         RENDERED Kubernetes YAML — no kustomize or helm needed to install
├── install.sh         verify → load → apply
├── bundle.json        version, git commit, image IDs
└── SHA256SUMS         every file above
```

## Installing

```sh
./install.sh --verify-only    # integrity only
./install.sh                  # load images and apply
```

`install.sh` verifies checksums **before** it loads anything and exits non-zero on any mismatch, so
a corrupted or altered bundle cannot be half-installed. It uses `docker load` where Docker exists
and `ctr -n k8s.io images import` otherwise, which is what a Kubernetes node actually runs.

## Choices worth knowing

**Manifests are rendered, not templated.** The installing site needs `kubectl` and nothing else —
no kustomize, no Helm, no chart repository. It also means what ships is exactly what was reviewed.
The [Helm chart](../../infra/helm/README.md) ([ADR-0006](../adr/0006-helm-chart.md)) is the path for
customer installs.

**Images are tagged with the bundle version, never `:dev` or `:latest`.** A floating tag inside an
air-gapped bundle is a lie: the artifact is fixed at build time, so the tag has to say which one.
`bundle.json` also records each image ID, which a tag cannot be reassigned away from, plus the git
commit that produced it — the first question in an incident is *what is actually installed*.

**The image list is derived from the rendered manifests, not hand-maintained.** Whatever the dev
overlay deploys is what the bundle ships: every Atlas service (built here) and every third-party
image it depends on — Postgres, NATS, OpenSearch, and Temporal's server and schema tools — which an
air-gapped site cannot pull for itself. A hand-kept list drifts, and a missing image fails nothing
until the install is tried; so the bundle reads the same rendered documents it ships, and `k8s:check`
holds the `k8s:build` / `k8s:load` scripts to those manifests, so a service added to the platform
cannot be left out of the bundle unnoticed ([#512](https://github.com/atlasms/platform/issues/512)).

**The bundle contains no Kubernetes.** The site brings its own cluster. Shipping a distribution
would still be wrong about the site's storage, networking and node topology.

**Integrity is checksums, not signatures.** `SHA256SUMS` detects corruption and tampering by
anyone who cannot rewrite the file; it does not prove origin. The
[runbook](17-operations-runbook.md) calls for a verified signature, and that needs a signing key
and a distribution path for the public half — **not yet implemented**, and the bundle does not
pretend otherwise.

## Verified, not asserted

The air-gapped path was exercised, not described:

1. A kind cluster created from scratch, confirmed to hold **no Atlas images**.
2. The bundle copied in and installed with the node's own `ctr` — no registry, no network.
3. Kubernetes reported every image **`already present on machine`**: nothing was pulled.
4. The [smoke suite](../../infra/smoke/smoke.test.mjs) passed **8/8**, including minting a token
   and verifying it against IAM's JWKS.
5. Appending one line to a manifest made `install.sh` fail verification and abort with exit 1
   before loading anything — a checksum that never fails is not a check.

> That drill predates [#512](https://github.com/atlasms/platform/issues/512), when the bundle shipped
> only two of the platform's images; the cluster pulled the rest. The bundle now ships every image
> the overlay deploys, so re-running the air-gapped drill against the full set — confirming nothing
> is pulled — is owed before the next release.
