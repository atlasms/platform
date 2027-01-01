# Deploying Atlas to a real site

> From an empty Kubernetes cluster to people signed in to Studio over HTTPS, then the operations that
> keep it running: backup, restore, upgrade, monitoring. Follow it top to bottom for a first install.
>
> Audience: whoever installs and operates Atlas at a site. For a developer machine use
> [`SETUP.md`](../../SETUP.md). For the principles, recovery targets and disaster scenarios behind
> these steps, see the [operations runbook](17-operations-runbook.md).
>
> **Rehearsed 2026-12-17** on a fresh single-node Kubernetes 1.34 cluster: a private registry, the
> Helm chart, Traefik with TLS, Studio, the first administrator, the MVP acceptance journey (12/12),
> backup, restore (12/12 again), upgrade and rollback. **Again 2026-12-18**, after the fixes that
> rehearsal found (#708–#715): the chart's own Studio and Ingress, a database password full of URL
> characters, `bootstrap-admin.ts`, S3 credentials from a plain Secret, `helm uninstall` and reinstall
> with the media volume intact, the offline bundle (§14), and the acceptance journey (12/12). What
> neither covered is in [§15](#15-known-limits); read it before you commit to a date.

## 1. The scenario

A TV station with one or two channels, on its own hardware:

- three servers, 8–16 vCPU and 32–64 GB RAM each, running Kubernetes;
- a NAS or SAN for the media library;
- a private container registry;
- one address, `https://atlas.example.com`, that everyone opens in a browser.

```
 browsers ──HTTPS──▶ Ingress (TLS) ─┬─ /                          ▶ studio        (static files, nginx)
                                    ├─ /api /auth /media /pub     ▶ api-gateway ─▶ the services
                                    └─ /ws                        ▶ websocket
 encoders ──multicast / SRT──▶ rim-recorder          services ──▶ Postgres · NATS · OpenSearch · Temporal
 drop folders (NFS/SMB) ─────▶ rim                   hsm ───────▶ the media library (NAS, or S3)
```

Smaller trial, one server: the same steps work on a one-node cluster without the pilot profile's
sizes (§5). Bigger site: size from [hardware requirements](../requirements/07-hardware-requirements.md).

## 2. Before you start

| You need | Detail |
|---|---|
| **A Kubernetes cluster, ≥ 1.27** | Any conformant distribution. Atlas does not install one. The network plugin must enforce `NetworkPolicy` (§7). |
| **A default StorageClass** | For Postgres, NATS, OpenSearch and RIM. Prefer one with `reclaimPolicy: Retain` and `allowVolumeExpansion: true`. A node-local class (such as `local-path`) works, but that data lives on one server's disk and is lost with it. |
| **Local disk** | 200 GiB free per transcode worker, on the nodes that run them (pilot profile). |
| **The media library** | A NAS/SAN share the cluster can mount, or an S3-compatible store. |
| **An Ingress controller** | Rehearsed with Traefik 3. The annotations below are ingress-nginx's; other controllers ignore them. |
| **DNS and a TLS certificate** | For `atlas.example.com`. HTTPS is required: people send passwords to it. |
| **A container registry** | Reachable from every node. Atlas images are not published anywhere: you build and push them (§3). |
| **A workstation** | Git, Node ≥ 24, Docker, `kubectl`, `helm` 3, `openssl`, and a kubeconfig with cluster-admin. Commands are for a POSIX shell; on Windows use Git Bash with `export MSYS_NO_PATHCONV=1`. |
| **Time sync** | NTP on every node. Signed internal calls and token lifetimes compare clocks. |

Network: browsers reach the Ingress on 443; nodes reach the registry; encoders reach the nodes running
`rim-recorder`. Nothing else needs to be reachable from outside the cluster, and no service needs the
internet once its images are in your registry (inbound and outbound partner feeds excepted).

**Choose your channel ids now**: short, stable, letters/digits/`.`/`-`/`_`, e.g. `ch1`. An id is
written on every row and cannot be renamed later.

**Decide where Postgres runs.** It holds everything except the media bytes.

- *In the cluster* (the default): one instance, backed up nightly (§10). Simple; after a disk failure
  you lose what changed since the last backup. Suitable for a pilot.
- *Your own PostgreSQL 17 with replication and point-in-time recovery*: the only way to meet the
  [RPO of 5 minutes](../requirements/06-non-functional-requirements.md#availability) today. See §5.

## 3. Build and publish the images

```sh
git clone https://github.com/atlasms/platform.git atlas && cd atlas
git checkout <commit>            # the commit you have tested; there are no platform release tags yet
npm ci

export REGISTRY=registry.example.com VERSION=0.1.0
docker login $REGISTRY
```

**The twelve services.** `k8s:build` tags them `:dev`; publish them under a real version. Use a new
version for every release: nodes keep an image they already have, so a reused tag runs old code.

```sh
npm run k8s:build
for s in api-gateway bms hsm iam integration logging mam mts newsroom notifications rim scheduling websocket; do
  docker tag atlas/$s:dev $REGISTRY/atlas/$s:$VERSION
  docker push $REGISTRY/atlas/$s:$VERSION
done
```

**The third-party images.** With `image.registry` set, the chart looks for these in your registry too.
The list below is the chart's; print it for the version you are installing with
`helm template atlas infra/helm/atlas | grep 'image:' | sort -u`.

```sh
for i in postgres:17-alpine nats:2.12-alpine opensearchproject/opensearch:2.19.3 \
         temporalio/server:1.32.1 temporalio/admin-tools:1.32.1; do
  docker pull $i && docker tag $i $REGISTRY/$i && docker push $REGISTRY/$i
done
```

**Studio** has a Dockerfile of its own: the production build, served by an unprivileged nginx.

```sh
docker build -f infra/docker/studio.Dockerfile -t $REGISTRY/atlas/studio:$VERSION .
docker push $REGISTRY/atlas/studio:$VERSION
```

Studio calls its own origin, so the image is the same for every site: there is no URL to configure.

## 4. Namespace and secrets

Create every Secret **before** the install. Keep a copy in your password manager or secrets backend:
the database password is needed to restore a backup.

```sh
kubectl create namespace atlas

kubectl -n atlas create secret generic postgres-credentials \
  --from-literal=username=atlas --from-literal=password="$(openssl rand -hex 24)"

# The keys services sign internal calls and media URLs with.
for s in hsm-internal-keys rim-internal-keys hsm-read-keys hsm-export-keys iam-read-keys mam-read-keys media-url-keys; do
  kubectl -n atlas create secret generic "$s" --from-literal=keys="$(openssl rand -hex 32)"
done

kubectl -n atlas create secret tls atlas-tls --cert=fullchain.pem --key=privkey.pem

# Only if your registry needs a login:
kubectl -n atlas create secret docker-registry registry-pull \
  --docker-server=$REGISTRY --docker-username=<user> --docker-password=<password>
```

Without `rim-internal-keys` the recorder pods never start. Without any of the others the install looks
healthy and a feature is silently missing:
[what each key does](../../infra/helm/README.md#the-internal-signing-keys--create-them-before-the-first-install).
With cert-manager, let it create `atlas-tls` instead.

## 5. Storage, sizes and the values file

### Put the media library on the NAS

The chart claims a volume named `hsm-storage` for the media library, and `rim-watch` for drop folders.
To put a claim on a share, create a volume reserved for it **before** installing:

```yaml
# media-volume.yaml — kubectl apply -f media-volume.yaml
apiVersion: v1
kind: PersistentVolume
metadata: { name: atlas-hsm-storage }
spec:
  capacity: { storage: 2Ti }              # at least storage.hsmStorage
  accessModes: [ReadWriteOnce]
  persistentVolumeReclaimPolicy: Retain   # deleting the claim must never delete the library
  storageClassName: standard              # the name of YOUR default StorageClass
  claimRef: { namespace: atlas, name: hsm-storage }
  nfs: { server: nas.example.com, path: /export/atlas/library }
```

The share must be writable by uid and gid **1000**, which the services run as. For drop folders, repeat
with the name `rim-watch` and at least `storage.rimWatch`.

### Or use an S3-compatible store

Install with the default volume, then register the store in §9. Its credentials go in one Secret, with
two keys per store, each named after the `credentialRef` you will give the store. Create it with the
others in §4, so HSM mounts it when it starts:

```sh
kubectl -n atlas create secret generic hsm-storage-credentials \
  --from-literal=minio.accessKeyId=<id> --from-literal=minio.secretAccessKey=<secret>
```

The `credentialRef` to enter in §9 is then `minio`. Only HSM mounts this Secret. If you add a store
later, add its two keys to the Secret and restart HSM (`kubectl -n atlas rollout restart deployment/hsm`).

### The values file

Keep this in your own repository. It holds no secrets.

```yaml
# site.yaml
image:
  registry: registry.example.com
  tag: 0.1.0
imagePullSecrets: [{ name: registry-pull }]   # remove if the registry needs no login

# Empty: the cluster's default StorageClass.
storageClass: ""

# One address for everything: /ws → websocket, /api /auth /media /pub → the gateway, / → Studio.
ingress:
  enabled: true
  className: traefik            # your controller's IngressClass: kubectl get ingressclass
  host: atlas.example.com
  tls: { enabled: true, secretName: atlas-tls }
```

The chart's Ingress carries ingress-nginx's annotations: an idle WebSocket kept open for an hour and
request bodies up to 16 MiB. Another controller ignores them; give it the same two limits its own way,
through `ingress.annotations` or the controller's configuration. (The rehearsal ran Traefik 3 at its
defaults; it did not hold a WebSocket idle for an hour.)

Sizes come from the [pilot profile](../../infra/helm/profiles/pilot.yaml): three 8 vCPU / 32 GB nodes,
two transcode workers, 100 Gi for Postgres, 2 Ti for media. On a one-node trial leave that profile out;
the chart's defaults fit a machine with 8 GB to spare. **Set volume sizes generously now**: those of
Postgres, NATS, OpenSearch and the recorders cannot be changed by a later `helm upgrade` (§12).

**Using your own PostgreSQL**, add:

```yaml
postgres:
  enabled: false
  host: pg.example.com
  port: 5432
  database: atlas
  auth: { existingSecret: postgres-credentials }
```

Create the `atlas` database, owned by the role in that Secret. The role also needs `CREATEDB`, because
Temporal creates `temporal` and `temporal_visibility` beside it. The chart has no TLS setting for this
connection, and it has not been rehearsed against an external server: prove it in staging first.

## 6. Install

```sh
helm upgrade --install atlas infra/helm/atlas -n atlas \
  -f infra/helm/profiles/pilot.yaml -f site.yaml --wait --timeout 15m
kubectl -n atlas get pods              # every pod Running, 1/1
```

Each service creates and migrates its own schema when it starts; there is no separate migration step.
Studio and the Ingress come with the chart. `https://atlas.example.com` should now show Studio's sign-in
page; there is no one to sign in as until §8.

`/pub` is the gateway's prefix for outbound partner feeds (EP-37).

## 7. Secure the edge

**Tell the gateway it is behind a proxy.** It limits each client address to 600 requests a minute.
Until this is set it sees only the Ingress controller's address, so the whole building shares one
allowance and people start getting "too many requests":

```sh
kubectl -n atlas set env deployment/api-gateway ATLAS_TRUST_PROXY=true
```

Only do this when the Ingress is the sole way in and it **overwrites** `X-Forwarded-For` (Traefik and
ingress-nginx do by default). If the controller's Service is a LoadBalancer or NodePort, set its
`externalTrafficPolicy: Local`, or it never sees the real addresses itself.

**Close the namespace.** NATS, OpenSearch and Temporal have **no authentication**: any pod in the
cluster can read and write them until these policies exist.

```yaml
# network-policy.yaml — kubectl apply -f network-policy.yaml
# 1. Nothing outside the namespace reaches a pod in it …
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: same-namespace-only, namespace: atlas }
spec:
  podSelector: {}
  policyTypes: [Ingress]
  ingress:
    - from: [{ podSelector: {} }]
---
# 2. … except the ingress controller, to the three things a browser needs …
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: from-ingress-controller, namespace: atlas }
spec:
  podSelector:
    matchExpressions:
      - { key: app.kubernetes.io/name, operator: In, values: [studio, api-gateway, websocket] }
  policyTypes: [Ingress]
  ingress:
    - from: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: traefik } } }]
---
# 3. … and Prometheus, if you install the monitoring stack (§13).
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: from-observability, namespace: atlas }
spec:
  podSelector: {}
  policyTypes: [Ingress]
  ingress:
    - from: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: atlas-observability } } }]
      ports: [{ port: 3000 }, { port: 8080 }]
```

Check that it took effect; every line must say `blocked`. If one says `OPEN`, the network plugin is not
enforcing policies.

```sh
kubectl run probe --rm -i --restart=Never -n default --image=$REGISTRY/postgres:17-alpine -- sh -c \
  'for t in opensearch:9200 nats:4222 postgres:5432 temporal:7233; do
     nc -z -w3 ${t%:*}.atlas.svc ${t#*:} && echo "$t OPEN" || echo "$t blocked"; done'
```

A policy that covers the recorders would also block an encoder that pushes to them. Add a rule for the
encoder's address, or have the recorder call the encoder (SRT).

## 8. Create the first administrator

No account ships with Atlas, and the API needs an administrator to create one, so the first is made
with a command inside the IAM pod. It takes a username and a home channel, and reads the password
(12 characters or more) from stdin:

```sh
read -rs PASSWORD     # type it; it is not echoed and not in the shell history
printf '%s' "$PASSWORD" | kubectl -n atlas exec -i deploy/iam -- \
  node apps/iam/src/bootstrap-admin.ts admin ch1
```

It works once. When anyone holds the `administrator` role it refuses, and accounts are made in Studio.

Open `https://atlas.example.com`, sign in, and create a named account for each person (**Admin →
Users**). This account can do everything in every channel: keep it for emergencies. Its creation is in
the audit log like any other, made by `iam-bootstrap`.

> **Never** set `ATLAS_SEED_USERNAME` / `ATLAS_SEED_PASSWORD` in production. They are the dev cluster's
> shortcut, and the account they create cannot administer the platform.

## 9. Configure the site

In this order, in Studio's **Admin** panel unless noted:

1. **People.** Groups and role grants. Scope grants to a channel: someone with an unscoped role cannot
   switch channels. `send-to-air` is deliberately separate from `scheduler`.
2. **A second channel**, if any. There is no channel list to edit: a channel exists once a user or a
   grant names its id. Create its first user with that `channelId`:
   `POST /api/v1/users` `{"username":"…","password":"…","channelId":"ch2"}`, as the first administrator.
3. **Categories.** At least one per channel. Every asset must be filed under one, so nothing can be
   catalogued until it exists.
4. **Storage.** HSM creates a default target, `online`, at `/storage/online` on `hsm-storage`. For S3,
   `POST /api/v1/storage-targets` ([contract](../architecture/openapi/hsm.yaml)) with the
   `credentialRef` from §5.
5. **Ingest.** Acceptance rules; drop folders, each under `<channel id>/` on the `rim-watch` volume
   ([how they behave](../../apps/rim/README.md#folder-watchers-ep-152-fr-ing-1)); recorders
   ([ADR-0007](../adr/0007-recorders.md): send **multicast**, or SRT that serves several callers, because
   two workers overlap at each cut and a unicast UDP push reaches only one).
6. **Partner feeds.** `feeds.egressAllowlist` in Integration's settings: the hosts Atlas may call.
   `feeds.receiptRetention` (default `P90D`) is how long the record of each partner pull is kept.
   `feeds.tvaAuthority` is the broadcaster's domain that TV-Anytime programme ids are minted under:
   set it once, before a partner first pulls a TV-Anytime feed (until then such a feed answers 409).
   **Custom feeds of approved assets** read MAM as Integration's own service principal
   ([ADR-0013](../adr/0013-service-principals.md)); without it they answer 409 and everything else
   works. To give a channel those feeds, as an administrator:

   ```sh
   # The principal: a service user, named svc-…, with no password.
   POST /api/v1/users  {"username":"svc-integration","kind":"service","channelId":"ch1"}
   # Its grant: approved assets only, in each channel that publishes custom feeds.
   POST /api/v1/users/<id>/assignments
     {"rule":{"id":"custom-feeds","permissions":["asset:read"],
              "scope":{"channelIds":["ch1"],"states":["approved"]}}}
   # Its secret, shown ONCE: put it straight into the Secret.
   POST /api/v1/users/<id>/client-secrets  {"label":"integration"}
   kubectl -n atlas create secret generic integration-client-secret \
     --from-literal=clientId=<id> --from-literal=clientSecret=<asc_…>
   kubectl -n atlas rollout restart deployment/integration
   ```

   To rotate: issue a second secret, replace the Secret, restart Integration, then revoke the old one
   (`POST /api/v1/users/<id>/client-secrets/<secretId>/revoke`). A service principal holds at most
   two live secrets.
   **Push delivery**: a feed with a push URL POSTs its document when it changes, signed with the secret
   `POST /api/v1/feeds/out/<id>/push/secret` shows once; give it to the partner, and allow their host
   in `feeds.egressAllowlist` or nothing leaves.
7. **Retention** of the audit log, per channel.
8. **Send-to-air**, if a control room plays from Atlas. These have no screens yet, so call the API:
   - Mount the control room's share into HSM's pod under `/storage/export/<name>`, writable, and so
     that a pod without the share does not start: HSM cannot tell an empty mount point from a share.
   - Allow it, with an unscoped `config:admin`: `PUT /api/v1/settings/hsm/export.destinations`
     `{"level":"deployment","value":"mcr-a /storage/export/mcr-a ch1"}`, one line per destination.
   - Say what each channel's playout is: `PUT /api/v1/settings/scheduling/playout.tvFormat`
     `{"level":"channel","value":"1920x1080 16:9 25i"}`, exactly as the playout names it.
   - Create an export profile, `POST /api/v1/export-profiles`, with the share's path **as the playout
     host sees it**.
   - Grant `send-to-air` to whoever may put a schedule on air.
   - **Send a test day and load it in the playout before relying on it.** Atlas has rebuilt a real
     Cinegy playlist exactly, but no Cinegy has loaded one that Atlas made.

Now prove it. This runs one real file from upload to a validated schedule. It leaves a test asset and
schedule behind, so run it before the site goes live. It signs in to one channel and needs a broad
grant; the first administrator has one.

```sh
kubectl -n atlas port-forward svc/api-gateway 18080:8080 &
kubectl -n atlas port-forward svc/websocket 18081:3000 &
ATLAS_BASE_URL=http://127.0.0.1:18080 ATLAS_WS_URL=ws://127.0.0.1:18081 \
ATLAS_SMOKE_USER=admin ATLAS_SMOKE_PASSWORD="$PASSWORD" npm run acceptance     # 12 pass, 0 fail
```

Then by hand: open Studio on a desk PC, upload a clip, play it, and watch the transfer tray move. That
covers DNS, the certificate, `/media` and `/ws` from where people actually sit. `npm run smoke` and
`npm run drill` are for the dev cluster; do not point them at a site.

## 10. Back up

Back up three things: the **databases**, the **media library**, and the **Secrets** (§4). OpenSearch and
NATS are not backed up; both rebuild.

This job dumps the three databases every night and keeps 14 days. Put its volume on **different
hardware** from Postgres (a NAS share, reserved as in §5), or it protects against nothing but mistakes.

```yaml
# backup.yaml — kubectl apply -f backup.yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: atlas-backup, namespace: atlas }
spec:
  accessModes: [ReadWriteOnce]
  resources: { requests: { storage: 100Gi } }
---
apiVersion: batch/v1
kind: CronJob
metadata: { name: atlas-backup, namespace: atlas }
spec:
  schedule: "30 1 * * *"
  concurrencyPolicy: Forbid
  jobTemplate:
    spec:
      backoffLimit: 2
      template:
        spec:
          restartPolicy: Never
          imagePullSecrets: [{ name: registry-pull }]
          securityContext: { runAsNonRoot: true, runAsUser: 999, fsGroup: 999 }
          containers:
            - name: pg-dump
              image: registry.example.com/postgres:17-alpine
              env:
                - { name: PGHOST, value: postgres }
                - { name: PGUSER, valueFrom: { secretKeyRef: { name: postgres-credentials, key: username } } }
                - { name: PGPASSWORD, valueFrom: { secretKeyRef: { name: postgres-credentials, key: password } } }
              command: [sh, -euc]
              args:
                - |
                  dir=/backup/$(date -u +%Y%m%dT%H%M%SZ)
                  mkdir -p "$dir.partial"
                  for db in atlas temporal temporal_visibility; do
                    pg_dump -Fc -d "$db" -f "$dir.partial/$db.dump"
                  done
                  (cd "$dir.partial" && sha256sum ./*.dump > SHA256SUMS)
                  mv "$dir.partial" "$dir"
                  find /backup -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +
                  ls -l "$dir"
              volumeMounts: [{ name: backup, mountPath: /backup }]
          volumes: [{ name: backup, persistentVolumeClaim: { claimName: atlas-backup } }]
```

Take one now and read what it wrote:

```sh
kubectl -n atlas create job --from=cronjob/atlas-backup backup-now
kubectl -n atlas wait --for=condition=complete job/backup-now --timeout=30m
kubectl -n atlas logs job/backup-now
```

**The media library** is too large for a dump: use the NAS's snapshots and replication, or the object
store's. Schedule them **after** the database dump, so every file the database names is in the copy.

A nightly dump means up to a day of metadata can be lost. The 5-minute target needs point-in-time
recovery, which Atlas does not set up for you (§2).

## 11. Restore

This replaces the databases with a backup. Everything written since is lost. Rehearse it in staging
before you need it, and time it.

```sh
k() { kubectl -n atlas "$@"; }

# 1. Stop the backup job and every service. Record the replica counts first.
k patch cronjob atlas-backup -p '{"spec":{"suspend":true}}'
k get deploy,statefulset -l app.kubernetes.io/instance=atlas --no-headers \
  -o custom-columns=K:.kind,N:.metadata.name,R:.spec.replicas \
  | grep -vE ' (postgres|opensearch|nats) ' | tee replicas.txt
while read kind name n; do k scale "$kind/$name" --replicas=0; done < replicas.txt
k get pods                  # wait until only postgres, opensearch and nats remain
```

Start a pod that can see both the backups and Postgres:

```yaml
# restore.yaml — kubectl apply -f restore.yaml
apiVersion: v1
kind: Pod
metadata: { name: atlas-restore, namespace: atlas }
spec:
  restartPolicy: Never
  imagePullSecrets: [{ name: registry-pull }]
  securityContext: { runAsNonRoot: true, runAsUser: 999, fsGroup: 999 }
  containers:
    - name: restore
      image: registry.example.com/postgres:17-alpine
      env:
        - { name: PGHOST, value: postgres }
        - { name: PGUSER, valueFrom: { secretKeyRef: { name: postgres-credentials, key: username } } }
        - { name: PGPASSWORD, valueFrom: { secretKeyRef: { name: postgres-credentials, key: password } } }
      command: [sleep, "86400"]
      volumeMounts: [{ name: backup, mountPath: /backup }]
  volumes: [{ name: backup, persistentVolumeClaim: { claimName: atlas-backup } }]
```

```sh
# 2. Choose a backup, verify it, restore all three databases.
k exec atlas-restore -- ls /backup
BACKUP=<one of them>
k exec atlas-restore -- sh -euc "cd /backup/$BACKUP; sha256sum -c SHA256SUMS
  for db in atlas temporal temporal_visibility; do
    psql -q -d postgres -c \"DROP DATABASE IF EXISTS \$db WITH (FORCE)\" -c \"CREATE DATABASE \$db\"
    pg_restore --exit-on-error --no-owner -d \$db \$db.dump
  done"

# 3. Drop what would now be ahead of the database. Both rebuild. Without this the audit search
#    believes it is up to date and silently stops, and the broker replays events that never happened.
k exec opensearch-0 -- curl -s -X DELETE localhost:9200/atlas-audit
k scale statefulset/nats --replicas=0 && k wait --for=delete pod/nats-0 --timeout=90s
k delete pvc data-nats-0
k scale statefulset/nats --replicas=1 && k rollout status statefulset/nats

# 4. Restore the media library from its own snapshot now, if it was lost too.

# 5. Start everything, then clean up.
while read kind name n; do k scale "$kind/$name" --replicas=$n; done < replicas.txt
while read kind name n; do k rollout status "$kind/$name" --timeout=5m; done < replicas.txt
k delete pod atlas-restore
k patch cronjob atlas-backup -p '{"spec":{"suspend":false}}'
```

Check that people can sign in, a recent asset plays, and an asset's history opens. On a **lost
cluster**, do §4–§7 first (with the saved Secrets, and the library volume reattached), then this
section; skip §8, because the accounts are in the backup.

## 12. Upgrade, roll back, resize

```sh
# 1. Build and push the new version (§3), Studio included. Read what changed since the running one.
# 2. Back up (§10), and wait for it to complete.
# 3. Set image.tag in site.yaml, then:
helm upgrade atlas infra/helm/atlas -n atlas \
  -f infra/helm/profiles/pilot.yaml -f site.yaml --wait --timeout 15m
```

Run `helm upgrade` from a checkout of the **same commit** as the images: the chart is generated from it.
Deployments with two replicas, Studio among them, roll without an outage; IAM, RIM, HSM and the others
with one are briefly unavailable, and Postgres, if its settings changed, restarts. Choose a quiet hour.
**A new permission does not reach the roles you already have.** The starter roles are written once and
are yours from then on. After an upgrade that brings the Newsroom (EP-38), add `news:read` and
`news:write` to Journalist / Editor in Admin › Roles. The new role News producer is added for you.

The gateway setting from §7 survives an upgrade and a rollback, but **not** an uninstall.

Something wrong? Return to the previous release:

```sh
helm history atlas -n atlas
helm rollback atlas <revision> -n atlas --wait
```

Database migrations are not undone by a rollback. They are additive by rule
([runbook §4.1](17-operations-runbook.md#41-zero-downtime-rule-expand--migrate--contract)), so the
previous version keeps working. If data was damaged, restore the backup from step 2.

**Enlarging a volume.** `hsm-storage`, `rim-staging` and `rim-watch` follow `storage.*` if the
StorageClass allows expansion. Changing the size of Postgres, NATS, OpenSearch or the recorders makes
`helm upgrade` fail with `updates to statefulset spec … are forbidden`. Instead, with an expandable
class:

```sh
kubectl -n atlas patch pvc data-postgres-0 -p '{"spec":{"resources":{"requests":{"storage":"200Gi"}}}}'
kubectl -n atlas delete statefulset postgres --cascade=orphan     # the pod and its data stay
# now set storage.postgres: 200Gi and run the helm upgrade
```

**Uninstalling keeps the data.** `helm uninstall` leaves every claim in place: `hsm-storage`,
`rim-staging` and `rim-watch` are marked to be kept, and the StatefulSets' claims are never Helm's to
delete. `helm install` under the same release name and namespace picks them up again. Removing the
data is a separate, deliberate `kubectl -n atlas delete pvc …`.

> ⚠️ A deleted claim still takes its volume with it when the StorageClass reclaims by `Delete`, which is
> the usual default. Before going live, make the media library's volume `Retain`:
>
> ```sh
> PV=$(kubectl -n atlas get pvc hsm-storage -o jsonpath='{.spec.volumeName}')
> kubectl get pv $PV -o jsonpath='{.spec.persistentVolumeReclaimPolicy}{"\n"}'
> kubectl patch pv $PV -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'
> ```
>
> To reattach a retained volume after its claim was deleted, remove `/spec/claimRef/uid` and
> `/spec/claimRef/resourceVersion` from it with `kubectl patch pv $PV --type json`, then install again.

## 13. Monitor

Every service exposes `/healthz`, `/readyz` and `/metrics`, and logs JSON to stdout with a correlation
id (Studio shows it as `error ref`). If you already run Prometheus, scrape the pods annotated
`prometheus.io/scrape: "true"`. Otherwise install the
[bundled stack](../../infra/k8s/observability/README.md) (Prometheus, Loki, Tempo, Grafana with Atlas
dashboards; seven days kept).

It ships dashboards, not alerts. Alert at least on these:

| Watch | Because |
|---|---|
| A pod not Ready for 5 minutes | `kubectl -n atlas get pods` shows which. |
| Free space below 20% on every volume, **and on the NAS** | A full Postgres volume stops everything. |
| The last `atlas-backup` job failed, or is older than 26 hours | Nothing else will tell you. |
| TLS certificate expiry under 14 days | |
| The rate of 5xx and 429 responses at the gateway | 429s across a whole building usually mean §7 was missed. |
| Dead letters above 0 | A consumer gave up on an event. See below. |

```sh
kubectl -n atlas port-forward svc/nats 14222:4222 &
ATLAS_NATS_URL=nats://127.0.0.1:14222 node --import tsx scripts/dlq.mjs list      # count | replay <id>
```

Find one failed request everywhere: `kubectl -n atlas logs -l app.kubernetes.io/part-of=atlas --tail=-1
--max-log-requests=60 --prefix | grep <error ref>`. Rotating keys and other routine work:
[runbook §9](17-operations-runbook.md#9-routine-operations).

## 14. A site with no internet

Prepare everything on a connected machine, then carry it in. Either way, bring a copy of the
repository too: §9 and §13 use its scripts (run `npm ci` before copying, on the same operating system).

**Without a registry on site: the offline bundle.** One directory holding every image, the chart
rendered with your values, and an `install.sh` that needs only `kubectl` and a container runtime. It
holds no password or key: you create §4's Secrets on site, and `install.sh` stops until they exist.

```sh
# Connected side. site.yaml as in §5, but without image.registry or imagePullSecrets.
npm run bundle -- --version $VERSION -f infra/helm/profiles/pilot.yaml -f site.yaml
# → dist/bundle/atlas-$VERSION/   copy the whole directory in

# On site: on EVERY node that will run Atlas, load the images where the kubelet can find them.
sudo ./install.sh --load-only
# Then once, from the workstation, after §4:
./install.sh                   # checks the checksums and the Secrets, applies, prints what's next
```

Then §7 onwards. `install.sh` applies plain manifests; it does not use Helm, so for §12 install the next
version's bundle the same way, and remove by hand anything a release drops. `bundle.json` lists the
images, the values the bundle was rendered with, and the Secrets it expects.

**With a registry on site** (and to keep using Helm): save the images after §3, and carry them in with
the chart.

```sh
# Connected side, after §3:
helm package infra/helm/atlas --destination dist
docker save -o dist/atlas-images.tar $(docker images --format '{{.Repository}}:{{.Tag}}' | grep "^$REGISTRY/")
(cd dist && sha256sum atlas-images.tar atlas-*.tgz > SHA256SUMS)

# On site: verify, load, push to the site's registry.
sha256sum -c SHA256SUMS && docker load -i atlas-images.tar
docker images --format '{{.Repository}}:{{.Tag}}' | grep "^$REGISTRY/" | xargs -n1 docker push
```

Use the site's registry name as `REGISTRY` from the start. The second `grep` also picks up older
versions on the machine, so start from a clean one. Include your Ingress controller's images. Then
follow §4 onwards, with `dist/atlas-0.1.0.tgz` in place of `infra/helm/atlas`.

> ⚠️ `npm run bundle -- --dev` builds a bundle of the **dev** cluster instead: its accounts
> (`dev` / `dev-password`), database password and signing keys are published in the repository. It is
> for demonstrations; never install it at a site. [More on the bundle](offline-bundle.md).

## 15. Known limits

Not available today, whatever a design document says:

- **Send-to-air has limits.** A schedule with a live item cannot be sent: no sample shows how Cinegy
  writes one. Nothing removes old files from the control room's share. Renditions made before this
  release lack what a playlist states of a file, and must be transcoded again. There is no screen for
  it (§9 step 8).
- **High availability.** IAM, HSM, RIM, Postgres, NATS, OpenSearch and Temporal run as one instance. A
  lost node means an outage until they restart elsewhere, which node-local storage prevents (EP-42).
- **Point-in-time recovery**, **email or push notifications**, **single sign-on** with an external
  identity provider.
- **Storage tiers have no screens yet.** Near-line and offline targets, tier policies and restores
  work through the API ([hsm.md §13d](../architecture/services/hsm.md)). With no policy nothing
  moves. Integrity sweeps are on by default, at up to 200 MB/s from 03:00 UTC: lower
  `sweep.throughputMBps` in Admin → Settings if the storage or its network cannot spare that.
- **An IAM restart invalidates access tokens.** Its signing key lives in memory. Studio refreshes by
  itself; a script holding a token must sign in again.
- **HSM's storage code still owes its human review** ([STATUS](../roadmap/STATUS.md)). Do not make
  Atlas the only copy of a master until that is done.

Not rehearsed: more than one node, a real NAS or S3 target, near-line, tape-gateway or archive storage, an external PostgreSQL, the pilot profile at
full size, resizing a volume, the air-gapped transfer, ingress-nginx, real encoders. Prove the ones you
depend on in staging.

## 16. Troubleshooting

| Symptom | Cause → fix |
|---|---|
| `database unavailable` … `password authentication failed` | The Secret changed after Postgres first started. It keeps its first password; change it with `ALTER ROLE` too. |
| `rim-recorder` in `CreateContainerConfigError` | The Secret `rim-internal-keys` is missing (§4). |
| `ImagePullBackOff` on `postgres`, `nats`, `opensearch`, `temporal` | Third-party images are not in your registry (§3). On an Atlas image: the tag, or the pull Secret. |
| `mts` is `Pending` | No node has 3 free vCPU and 200 GiB of ephemeral storage. Lower `resources.mts` and `scratch.mts`. |
| `hsm` is `Pending`, or cannot write | The claim did not bind (§5: `storageClassName`, size), or the share is not writable by uid 1000. |
| The site answers JSON `NOT_FOUND` instead of Studio | `studio.enabled` is `false`, or an Ingress other than the chart's sends `/` to the gateway. |
| `bootstrap-admin.ts` says `an administrator already exists` | Someone holds the `administrator` role, directly or through a group. Sign in as them. |
| An S3 storage target says `credentials "<ref>" are not mounted` | `hsm-storage-credentials` lacks `<ref>.accessKeyId` or `<ref>.secretAccessKey`, or HSM was not restarted after they were added (§5). |
| Studio works but never updates by itself | `/ws` is not reaching `websocket`, or the proxy closes idle connections. |
| Large uploads fail at once with 413 | The Ingress controller's body limit is below 8 MiB. |
| Many people see "too many requests" together | `ATLAS_TRUST_PROXY` is not set, or the controller does not see client addresses (§7). |
| Ingest succeeds but files never appear | `hsm-internal-keys` is missing or differs between services; restart `hsm`, `mts` and `rim` after changing it. |
| Video does not play | `media-url-keys` is missing, or `/media` is not routed to the gateway. |
| The audit history is empty after a restore | The `atlas-audit` index was not deleted (§11, step 3). |

---
_Related: [Operations runbook](17-operations-runbook.md) · [Helm chart](../../infra/helm/README.md) ·
[Hardware requirements](../requirements/07-hardware-requirements.md) ·
[Pilot feedback & triage](pilot-feedback.md)_
