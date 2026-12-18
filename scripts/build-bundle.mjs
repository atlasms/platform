#!/usr/bin/env node
// Build the offline install bundle (EP-01.7) — A9 / FR-PLat-7.
//
//   node scripts/build-bundle.mjs --version 0.1.0 -f site.yaml            # a site's install
//   node scripts/build-bundle.mjs --version 0.1.0 -f pilot.yaml -f site.yaml --with-keda 2.21.1
//   node scripts/build-bundle.mjs --version 0.1.0 --dev                    # a demonstration
//
// Produces a self-contained directory that installs Atlas onto a Kubernetes cluster with NO
// network access of any kind: no registry, no npm, no chart repository.
//
// WHAT IT RENDERS (#709). The Helm chart — the production shape: no seeded account, no committed
// key, no NodePort, Studio included — rendered here with the site's values files (`-f`, as many as
// helm takes), so the site still needs `kubectl` and nothing else (ADR-0006). It ships NO
// credential: the chart names the Secrets a site creates, and `install.sh` refuses to apply until
// they exist. The bundle used to render the dev overlay, and so installed `dev` / `dev-password`,
// the database password `atlas` and signing keys published in this repository on whatever site
// received it. That is still available, as `--dev`, for a demonstration or a rehearsal — the smoke
// suite needs its seeded account — and says so when it runs.
//
// `--with-keda <version>` downloads that KEDA release's manifest (or `--keda-manifest <file>` takes
// a copy already fetched), ships its images, and renders the chart's ScaledObject for MTS: installed,
// MTS scales on its queue depth (EP-29.3, mts.md §6.2).
//
// What the bundle deliberately does NOT contain: Kubernetes itself. A site brings its own cluster
// (or a distribution bundle from its vendor); pretending otherwise would mean shipping a whole
// distro and still being wrong about the site's storage and networking.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { buildArgsFor, imageRefsFromManifests, partitionImages } from './lib/manifest-images.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
/** Every value of a repeatable flag: `-f a.yaml -f b.yaml`, in order — helm's precedence. */
const flags = (...names) =>
  args.flatMap((a, i) => (names.includes(a) && args[i + 1] ? [args[i + 1]] : []));

const VERSION = flag('version', readJson('package.json').version);
const OUT_ROOT = flag('out', join('dist', 'bundle'));
const DEV = args.includes('--dev');
/** The dev overlay (or another overlay) — the demonstration path. Absent: the chart. */
const OVERLAY = flag('overlay', DEV ? 'infra/k8s/overlays/dev' : null);
const VALUES = flags('-f', '--values');
const CHART = 'infra/helm/atlas';

const KEDA_VERSION = flag('with-keda', null);
const KEDA_MANIFEST = flag('keda-manifest', null);

const BUNDLE = join(OUT_ROOT, `atlas-${VERSION}`);

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function run(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, { encoding: 'utf8', maxBuffer: 1024 * 1024 * 64, ...opts });
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function walk(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const docsOf = (text) =>
  parseAllDocuments(text)
    .map((d) => d.toJS())
    .filter((d) => d && typeof d === 'object');

/** `docker save` an image and record the artifact, pinned by its content-addressed image ID. */
function saveImage(ref, fileName, service) {
  const file = join(BUNDLE, 'images', fileName);
  console.log(`  saving   ${ref}`);
  run('docker', ['save', '-o', file, ref]);
  // The image ID pins the exact content. A tag can be reassigned; this cannot.
  const id = run('docker', ['image', 'inspect', ref, '--format', '{{.Id}}']).trim();
  return { ref, service, file: relative(BUNDLE, file), id };
}

if (OVERLAY && VALUES.length > 0) {
  throw new Error('-f values are for the chart; --dev / --overlay render an overlay instead');
}

console.log(`Building offline bundle atlas-${VERSION}${OVERLAY ? ` from ${OVERLAY}` : ''}\n`);
if (OVERLAY) {
  console.log(
    `  ⚠ ${OVERLAY} is a DEMONSTRATION install: its accounts, database password and signing keys\n` +
      `    are committed to the repository. Never give this bundle to a site.\n`,
  );
}

rmSync(BUNDLE, { recursive: true, force: true });
mkdirSync(join(BUNDLE, 'images'), { recursive: true });
mkdirSync(join(BUNDLE, 'manifests'), { recursive: true });

// --- 1. KEDA, optional (EP-29.3) ---------------------------------------------
// Its release manifest ships as published — an operator in its own namespace, applied server-side
// for its large CRDs — except that an image pinned `Always` becomes `IfNotPresent`, or the
// air-gapped kubelet would ask the registry it cannot reach instead of using the image install.sh
// loaded. Its images join the third-party list like any other.
let keda = null;
if (KEDA_VERSION || KEDA_MANIFEST) {
  if (KEDA_MANIFEST) {
    keda = readFileSync(KEDA_MANIFEST, 'utf8');
  } else {
    const url = `https://github.com/kedacore/keda/releases/download/v${KEDA_VERSION}/keda-${KEDA_VERSION}.yaml`;
    console.log(`  fetching ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`KEDA ${KEDA_VERSION}: ${url} answered ${res.status}`);
    keda = await res.text();
  }
  keda = keda.replace(/imagePullPolicy:[ \t]*Always/g, 'imagePullPolicy: IfNotPresent');
}

// --- 2. render ---------------------------------------------------------------
// Whatever is rendered is what the bundle must ship (#512): the image list below is read from these
// same documents, so it cannot miss one.
let manifests;
let scaledObject = null;
let namespace = flag('namespace', 'atlas');

if (OVERLAY) {
  console.log(`  rendering ${OVERLAY}`);
  manifests = run('kubectl', ['kustomize', OVERLAY]);
  namespace = /^ {2}namespace: (\S+)$/m.exec(manifests)?.[1] ?? namespace;
  if (keda) {
    // MTS's Deployment gives up its fixed `replicas`, as the chart's does: KEDA owns the count, and
    // a re-run of install.sh would otherwise reset it to the overlay's until KEDA next corrected it.
    const docs = manifests.split(/^---$/m);
    const at = docs.findIndex((d) => /^kind: Deployment$/m.test(d) && /^ {2}name: mts$/m.test(d));
    if (at === -1) throw new Error(`--with-keda: ${OVERLAY} renders no mts Deployment`);
    docs[at] = docs[at].replace(/^ {2}replicas: \d+\n/m, '');
    manifests = docs.join('---');
    scaledObject = run('helm', [
      'template',
      'atlas',
      CHART,
      '--namespace',
      namespace,
      '--api-versions',
      'keda.sh/v1alpha1/ScaledObject',
      '--set',
      'autoscaling.mts.enabled=true',
      '--show-only',
      'templates/scaledobject.yaml',
    ]);
  }
} else {
  console.log(
    `  rendering ${CHART}${VALUES.length ? ` with ${VALUES.map((f) => basename(f)).join(', ')}` : ''}`,
  );
  const rendered = run('helm', [
    'template',
    'atlas',
    CHART,
    '--namespace',
    namespace,
    ...VALUES.flatMap((f) => ['-f', f]),
    // The Atlas images are the ones built below, at this version — after the site's values, so a
    // stale `image.tag` in a values file cannot point the install at images the bundle lacks.
    '--set',
    `image.tag=${VERSION}`,
    ...(keda
      ? ['--api-versions', 'keda.sh/v1alpha1/ScaledObject', '--set', 'autoscaling.mts.enabled=true']
      : []),
  ]);
  const docs = docsOf(rendered);
  // A credential in a values file would be a credential in every copy of this bundle.
  const secret = docs.find((d) => d.kind === 'Secret');
  if (secret) {
    throw new Error(
      `the render contains Secret/${secret.metadata?.name}: the bundle ships no credential. ` +
        'Remove postgres.auth.username/password from the values and create the Secret on site.',
    );
  }
  // The bundle loads its images onto the node; a registry prefix would send the kubelet to a
  // registry for them instead. A site with a registry follows deployment-guide.md §14.
  const prefixed = imageRefsFromManifests(rendered).find((r) => /^[^/]+\.[^/]+\/|:\d+\//.test(r));
  if (prefixed) {
    throw new Error(
      `image ${prefixed} carries a registry: the bundle loads images onto the nodes. Leave ` +
        'image.registry empty here, or push the images to the registry instead (deployment guide §14).',
    );
  }
  // The ScaledObject is applied last, after KEDA is serving its API, as before.
  const split = rendered.split(/^---$/m);
  const isScaled = (d) => /^kind: ScaledObject$/m.test(d);
  manifests = split.filter((d) => !isScaled(d)).join('---');
  const scaled = split.filter(isScaled);
  if (scaled.length > 0) scaledObject = `---${scaled.join('---')}`;
}

if (scaledObject) {
  scaledObject = scaledObject
    .replace(/^# Source: .*\n/m, "# The Atlas chart's templates/scaledobject.yaml.\n")
    .replace(/^metadata:\n/m, `metadata:\n  namespace: ${namespace}\n`);
}

const { atlas, thirdParty } = partitionImages(
  imageRefsFromManifests(keda ? `${manifests}\n---\n${keda}` : manifests),
);
console.log(`  ${atlas.length} Atlas images + ${thirdParty.length} third-party images\n`);

// --- 3. the Secrets a site creates -------------------------------------------
// Read from what is rendered: every Secret a pod or the Ingress names. One the render defines
// itself (the dev overlay's) needs nothing from the site. A REQUIRED one stops a pod starting; an
// optional one leaves a feature off, which install.sh says out loud.
const required = new Set();
const optional = new Set();
const defined = new Set();
for (const doc of docsOf(manifests)) {
  if (doc.kind === 'Secret') defined.add(doc.metadata?.name);
  for (const tls of doc.kind === 'Ingress' ? (doc.spec?.tls ?? []) : []) {
    if (tls.secretName) required.add(tls.secretName);
  }
  const spec =
    doc.kind === 'CronJob' ? doc.spec?.jobTemplate?.spec?.template?.spec : doc.spec?.template?.spec;
  if (!spec) continue;
  const note = (name, isOptional) => name && (isOptional ? optional : required).add(name);
  for (const c of [...(spec.containers ?? []), ...(spec.initContainers ?? [])]) {
    for (const e of c.env ?? []) {
      const ref = e.valueFrom?.secretKeyRef;
      if (ref) note(ref.name, ref.optional === true);
    }
    for (const e of c.envFrom ?? []) {
      if (e.secretRef) note(e.secretRef.name, e.secretRef.optional === true);
    }
  }
  for (const v of spec.volumes ?? []) {
    if (v.secret) note(v.secret.secretName, v.secret.optional === true);
  }
}
for (const name of required) optional.delete(name);
const mustExist = [...required].filter((n) => !defined.has(n)).sort();
const mayExist = [...optional].filter((n) => !defined.has(n)).sort();

// --- 4. images ---------------------------------------------------------------
// Atlas images are BUILT from this repository at the bundle's version — never `:dev` or `:latest`,
// because a floating tag inside an air-gapped bundle is a lie: the artifact is fixed at build time,
// so the tag must say which one. Third-party images are PULLED and saved under their own fixed tags.
const imageArtifacts = [];

for (const { service, ref: rendered } of atlas) {
  const ref = `atlas/${service}:${VERSION}`;
  console.log(`  building ${ref}`);
  run('docker', ['build', ...buildArgsFor(service), '-t', ref, '.']);
  imageArtifacts.push(saveImage(ref, `${service}.tar`, service));
  // An overlay tags these `:dev` for local work; the bundle ships the fixed version.
  manifests = manifests.replaceAll(`image: ${rendered}`, `image: ${ref}`);
}

for (const ref of thirdParty) {
  console.log(`  pulling  ${ref}`);
  run('docker', ['pull', ref]);
  // A filename from the ref, with the characters a path cannot carry flattened.
  imageArtifacts.push(saveImage(ref, ref.replace(/[/:]/g, '-') + '.tar', null));
}

// --- 5. manifests ------------------------------------------------------------
// RENDERED, not templated. The installing site needs kubectl and nothing else — no kustomize, no
// helm, no chart repository. It also means what ships is exactly what was reviewed.
writeFileSync(join(BUNDLE, 'manifests', 'atlas.yaml'), manifests);
const manifestFiles = ['manifests/atlas.yaml'];
if (keda) {
  writeFileSync(join(BUNDLE, 'manifests', 'keda.yaml'), keda);
  manifestFiles.unshift('manifests/keda.yaml');
}
if (scaledObject) {
  writeFileSync(join(BUNDLE, 'manifests', 'mts-scaledobject.yaml'), scaledObject);
  manifestFiles.push('manifests/mts-scaledobject.yaml');
}

// --- 6. install script -------------------------------------------------------
writeFileSync(
  join(BUNDLE, 'install.sh'),
  `#!/usr/bin/env sh
# Atlas ${VERSION} — offline install${OVERLAY ? ` (DEMONSTRATION: ${OVERLAY})` : ''}.
#
#   ./install.sh                 # check the Secrets, load images into containerd/docker, apply
#   ./install.sh --load-only     # load the images on THIS machine and stop: once per node
#   ./install.sh --verify-only   # check integrity and stop
#
# Requires: kubectl with a working context, and a container runtime that can load an image
# tarball. The images are loaded where this runs: on a cluster of several nodes, run --load-only on
# every node that will run Atlas first. Nothing else, and no network.
set -eu

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$DIR"
NAMESPACE=${namespace}

echo "Verifying bundle integrity..."
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c SHA256SUMS
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 -c SHA256SUMS
else
  echo "no sha256 tool found; refusing to install an unverified bundle" >&2
  exit 1
fi

[ "\${1:-}" = "--verify-only" ] && { echo "Bundle OK."; exit 0; }

load_images() {
  echo "Loading images..."
  for tar in images/*.tar; do
    echo "  $tar"
    if command -v ctr >/dev/null 2>&1; then
      # A Kubernetes node: containerd's own namespace for the kubelet.
      ctr -n k8s.io images import "$tar"
    elif command -v docker >/dev/null 2>&1; then
      docker load -i "$tar"
    else
      echo "no container runtime found to load images" >&2
      exit 1
    fi
  done
}

[ "\${1:-}" = "--load-only" ] && { load_images; echo "Images loaded on $(hostname)."; exit 0; }

# The bundle carries no credential: the site creates these first (deployment guide §4). Checked
# BEFORE anything is loaded or applied, so a missing one stops the install instead of leaving
# pods that cannot start.
kubectl get namespace "$NAMESPACE" >/dev/null 2>&1 || kubectl create namespace "$NAMESPACE"
missing=""
for s in ${mustExist.join(' ')}; do
  kubectl -n "$NAMESPACE" get secret "$s" >/dev/null 2>&1 || missing="$missing $s"
done
if [ -n "$missing" ]; then
  echo "Create these Secrets in namespace $NAMESPACE first (deployment guide §4):$missing" >&2
  exit 1
fi
for s in ${mayExist.join(' ')}; do
  kubectl -n "$NAMESPACE" get secret "$s" >/dev/null 2>&1 ||
    echo "  note: Secret $s is absent — the feature it keys stays off (infra/helm/README.md)"
done

load_images

if [ -f manifests/keda.yaml ]; then
  # KEDA first, server-side (its CRDs outgrow a client-side apply's annotation), and its API
  # serving before anything names it.
  echo "Applying KEDA..."
  kubectl apply --server-side -f manifests/keda.yaml
  kubectl wait --for condition=established --timeout=120s crd/scaledobjects.keda.sh
  # The operator, its metrics server and its admission webhook — which checks every ScaledObject.
  kubectl -n keda wait --for condition=available --timeout=300s deployment --all
fi

echo "Applying manifests..."
kubectl apply -n "$NAMESPACE" -f manifests/atlas.yaml

if [ -f manifests/mts-scaledobject.yaml ]; then
  # From here KEDA owns MTS's replica count, between the minimum and maximum in the values.
  echo "Applying MTS autoscaling..."
  kubectl apply -f manifests/mts-scaledobject.yaml
fi

echo "Done. Watch rollout with: kubectl -n $NAMESPACE get pods -w"
${
  OVERLAY
    ? ''
    : `echo "Then create the first administrator (deployment guide §8):"
echo "  kubectl -n $NAMESPACE exec -i deploy/iam -- node apps/iam/src/bootstrap-admin.ts <username> <home-channel>"
`
}`,
  { mode: 0o755 },
);

// --- 7. the manifest of record ----------------------------------------------
const bundleManifest = {
  product: 'atlas',
  version: VERSION,
  builtAt: new Date().toISOString(),
  // Provenance: which commit produced this. The first question during an incident is "what is
  // actually installed", and a tag alone cannot answer it.
  gitCommit: (() => {
    try {
      return run('git', ['rev-parse', 'HEAD']).trim();
    } catch {
      return 'unknown';
    }
  })(),
  // A values file by name and content, never by path: the path is the builder's machine.
  source: OVERLAY
    ? { overlay: OVERLAY, demonstration: true }
    : { chart: CHART, values: VALUES.map((f) => ({ file: basename(f), sha256: sha256(f) })) },
  namespace,
  secrets: { required: mustExist, optional: mayExist },
  images: imageArtifacts,
  manifests: manifestFiles,
  keda: keda ? (KEDA_VERSION ?? 'from --keda-manifest') : null,
  notes: [
    'Contains no Kubernetes distribution: the site provides the cluster.',
    'Contains no credential: the site creates the Secrets listed above before install.sh.',
    'Integrity is checksums only. Signing is a separate, unimplemented step (see the runbook).',
  ],
};
writeFileSync(join(BUNDLE, 'bundle.json'), JSON.stringify(bundleManifest, null, 2) + '\n');

// --- 8. checksums ------------------------------------------------------------
// Written last, over everything else. `sha256sum -c` expects paths relative to the bundle root,
// which is why install.sh cd's there first.
const sums = walk(BUNDLE)
  .map((file) => ({ file: relative(BUNDLE, file).replaceAll('\\', '/'), hash: sha256(file) }))
  .sort((a, b) => a.file.localeCompare(b.file))
  .map(({ file, hash }) => `${hash}  ${file}`)
  .join('\n');
writeFileSync(join(BUNDLE, 'SHA256SUMS'), sums + '\n');

const totalBytes = walk(BUNDLE).reduce((n, f) => n + statSync(f).size, 0);
console.log(`\nBundle: ${BUNDLE}`);
console.log(`  ${imageArtifacts.length} images, ${(totalBytes / 1024 / 1024).toFixed(0)} MB total`);
if (mustExist.length) console.log(`  the site creates first: ${mustExist.join(', ')}`);
console.log(`  install with: cd ${BUNDLE} && ./install.sh`);
