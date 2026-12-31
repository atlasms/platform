# The Atlas Helm chart

`helm install` for a customer site. The chart under [`atlas/`](atlas/) is **generated** from
[`infra/k8s/base`](../k8s/base/) by [`scripts/build-helm-chart.mjs`](../../scripts/build-helm-chart.mjs)
— see [ADR-0006](../../docs/adr/0006-helm-chart.md) for why, and read that before editing anything
in it. Changing a template by hand fails `npm run k8s:check`; change the manifest and run
`npm run helm:build`.

Our own environments still use Kustomize ([ADR-0002](../../docs/adr/0002-deployment-target.md)):
`infra/k8s/overlays/dev` for a kind cluster, `infra/k8s/overlays/staging` for the environment
shaped like production.

## Install

**Installing a real site? Follow the [deployment guide](../../docs/operations/deployment-guide.md)**:
it covers what the chart does not — building and publishing the images, the first administrator,
network policy, backup and restore. This page is the chart's reference.

```sh
# The credentials first: every service reads the database through this Secret, and the chart
# refuses to render without one rather than leaving you with seven crash-looping pods.
kubectl create namespace atlas
kubectl -n atlas create secret generic postgres-credentials \
  --from-literal=username=atlas --from-literal=password="$(openssl rand -hex 24)"

# Then the signing keys (below): the recorder pods do not start without `rim-internal-keys`.

helm install atlas infra/helm/atlas --namespace atlas
```

A real deployment wants an origin and a certificate:

```sh
helm install atlas infra/helm/atlas --namespace atlas \
  --set ingress.enabled=true \
  --set ingress.host=atlas.example.com \
  --set ingress.tls.secretName=atlas-tls
```

That Ingress is the site's one origin: `/ws` to the WebSocket service, `/api`, `/auth`, `/media` and
`/pub` to the gateway, and everything else to **Studio**, which the chart deploys from the
`atlas/studio` image ([`infra/docker/studio.Dockerfile`](../docker/studio.Dockerfile)). With
`studio.enabled: false` there is no Studio and `/` goes to the gateway.

There is no seeded account. Create the first administrator, once, from inside IAM — the password on
stdin ([guide §8](../../docs/operations/deployment-guide.md#8-create-the-first-administrator)):

```sh
kubectl -n atlas exec -i deploy/iam -- node apps/iam/src/bootstrap-admin.ts <username> <home-channel>
```

**`helm uninstall` keeps the data.** The claims the chart creates (`hsm-storage`, `rim-staging`,
`rim-watch`) carry `helm.sh/resource-policy: keep`, and the StatefulSets' claims are not Helm's to
delete; a reinstall under the same release name picks them up. Deleting a claim is a deliberate
`kubectl delete pvc`, and with a StorageClass that reclaims by `Delete` it takes the volume with it:
set the media library's volume to `Retain` ([how](../../docs/operations/deployment-guide.md#12-upgrade-roll-back-resize)).

### The internal signing keys — create them before the first install

Services that call each other's `/internal/` routes sign the request with a shared key
([ADR-0008](../../docs/adr/0008-internal-signed-calls.md)). Each pair has its OWN Secret, mounted
into exactly the services that sign and verify with it. The chart references them **optionally**,
so an install without them starts cleanly — and then refuses those calls, which is easy to miss. The
one exception is `rim-internal-keys`, which the recorder pods require:

| Secret              | Mounted into                      | Without it                                                                 |
| ------------------- | --------------------------------- | -------------------------------------------------------------------------- |
| `hsm-internal-keys` | `hsm`, `mts`, `rim`               | nothing is placed in storage: no originals from ingest, no renditions      |
| `rim-internal-keys` | `rim`, `rim-recorder`             | `rim-recorder` does not start (`CreateContainerConfigError`)                    |
| `hsm-read-keys`     | `hsm`, `scheduling`               | schedule validation reports availability as `unchecked`                    |
| `hsm-export-keys`   | `hsm`, `scheduling`               | no schedule can be sent to air: the request is a 503 (EP-31.7)             |
| `iam-read-keys`     | `iam`, `notifications`            | inboxes show only tasks assigned by name (`partial: true`), and a task offered to a role cannot be claimed |
| `mam-read-keys`     | `mam`, `rim`                      | an upload, watch folder or recorder that names a category is a 503 (EP-34.2) |
| `media-url-keys`    | `mam`, `hsm`                      | Studio plays no media: a media URL is a 503, and HSM refuses every `/media/` request (ADR-0012) |

Each holds one key `keys`: a comma-separated list, at least 32 bytes each. The verifier accepts any
of them and the signer uses the first, so a key rotates without downtime — put the new key first,
roll the services, then drop the old one.

```sh
for s in hsm-internal-keys rim-internal-keys hsm-read-keys hsm-export-keys iam-read-keys mam-read-keys media-url-keys; do
  kubectl -n atlas create secret generic "$s" --from-literal=keys="$(openssl rand -hex 32)"
done
```

An S3-compatible storage target's credentials are another Secret, `hsm-storage-credentials`,
mounted into HSM alone and named by the target's `credentialRef`
([ADR-0009](../../docs/adr/0009-hsm-storage-and-placement.md)); a site with only filesystem targets
needs none. Two keys per target, named after its `credentialRef`:

```sh
kubectl -n atlas create secret generic hsm-storage-credentials \
  --from-literal=minio.accessKeyId=<id> --from-literal=minio.secretAccessKey=<secret>
```

## What the cluster has to provide

The chart installs the platform, not the platform's surroundings:

| Needed                             | Why                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| A default StorageClass             | Postgres, NATS, OpenSearch and RIM's staging area all claim volumes            |
| An Ingress controller              | Only if `ingress.enabled` — otherwise reach Studio and the gateway by `port-forward` |
| A certificate, or cert-manager     | `ingress.tls.secretName` names a Secret; cert-manager users add their issuer   |
| A Secret with database credentials | Or `postgres.auth.username`/`password`, which has the chart create one         |
| The internal signing-key Secrets   | See above — optional to the chart, required for ingest, recording and inboxes  |

## An air-gapped site

Mirror every image into one registry ([how](../../docs/operations/deployment-guide.md#14-a-site-with-no-internet))
and set it once — or, with no registry at all, carry in the [offline bundle](../../docs/operations/offline-bundle.md),
which is this chart rendered with the site's values. `image.registry` applies to the data plane
too — the half a chart usually forgets:

```sh
helm install atlas ./atlas-0.1.0.tgz --namespace atlas \
  --set image.registry=registry.internal \
  --set imagePullSecrets[0].name=registry-pull
```

`npm run helm:package` produces that tarball. Nothing is fetched at render time: the chart has no
dependencies and no repository.

## Using your own data plane

Each of the three data-plane components can be left uninstalled and pointed at what the site
already runs. Nothing else changes — the services only need the address to answer. The
Postgres role must own the database and have `CREATEDB` (Temporal creates two beside it), and there is
no TLS setting for these connections yet:

```yaml
postgres:
  enabled: false
  host: pg.internal
  port: 5432
  database: atlas
  user: atlas
  auth:
    existingSecret: atlas-db-credentials
    userKey: user
    passwordKey: pass

nats:
  enabled: false
  host: nats.internal

opensearch:
  enabled: false
  host: search.internal
  port: 9200
```

## What is deliberately not configurable

`replicas` lists only the workloads that can scale. IAM, RIM and the data plane are pinned in the
manifests, each for a stated reason — IAM generates its signing key ring per process, RIM's staging
area is a ReadWriteOnce volume, the data plane is single-writer — and a value that let you raise
them would be a value that breaks the install. (MTS was pinned too until EP-16.6 made its work area
per-pod scratch; it now scales, by hand or by KEDA — below.) Scaling IAM is [EP-10](../../docs/roadmap/21-epic-breakdown.md)
work, not a values change.

A deployment with more than one replica gets a PodDisruptionBudget, by a rule rather than a list;
one with a single replica must not have one, because a budget over the only pod blocks a node
drain.

## Autoscaling MTS

MTS can follow its queue instead of a fixed `replicas.mts` (EP-29.3,
[mts.md §6.2](../../docs/architecture/services/mts.md#62-elasticity)). It needs
[KEDA](https://keda.sh) in the cluster — the chart does not install it; the offline bundle can
(`--with-keda`):

```yaml
autoscaling:
  mts:
    enabled: true
    minReplicas: 1 # at least 1 — MTS serves the API that enqueues jobs and the depth KEDA reads
    maxReplicas: 8 # the transcode concurrency the nodes can carry
    jobsPerReplica: 1
    scaleDownStabilizationSeconds: 300
```

With KEDA's API served, the chart renders a `ScaledObject` whose `metrics-api` trigger polls
`http://mts.<namespace>.svc:3000/scaling/depth` (jobs waiting plus running) and the Deployment
stops carrying `replicas`, so an upgrade never resets what KEDA chose. Without KEDA nothing
changes: `replicas.mts` stands and the release notes say autoscaling is waiting for KEDA. A pod
removed on scale-in drains — its running job goes back on the queue — which is why scale-in is
slow (the window, then a pod a minute). A cluster with a NetworkPolicy default-deny must let the
`keda` namespace reach MTS on 3000. `minReplicas` above 1 also gets MTS a PodDisruptionBudget.

## Checks

`npm run k8s:check` (in `npm run verify` and in CI) renders every Kustomize overlay AND the chart,
and holds both to the same conventions — probes, resource requests, memory limits, a read-only
root filesystem — plus the chart's own: images from the configured registry, no seeded account, no
credential as a literal environment value or inside `ATLAS_PG_URL`, every claim kept on uninstall,
the PDB rule in both directions, no Ingress unless asked for, and TLS with `/ws`, every gateway
prefix and `/` routed when it is (with Studio on and off). It also asserts every workload in the
manifests is in the chart, so a new service cannot be missing from it, and that every Atlas image the
chart names can be built.
