// The manifests, held to their conventions (EP-07.5).
//
// `kubectl kustomize` renders every overlay under infra/k8s/overlays — so an overlay that no
// longer builds (a patch whose path moved, a resource that was renamed) fails here, not on the
// cluster — and then the rendered documents are checked for what ADR-0002 and the base's own
// comments promise: every Atlas workload has probes, resource requests and a memory limit and
// runs with a read-only root filesystem; and the staging overlay is shaped like production —
// images from a registry by a release tag or digest, never `:dev`; no NodePort; no seeded
// account; one Ingress with TLS routing /ws and /; a PodDisruptionBudget for every deployment
// with more than one replica. The dev overlay is allowed its shortcuts; that is what it is for.
//
// A staging Secret is generated from an env file git never sees. For the render, the `.example`
// stands in when the real file is absent, and is removed again afterwards — this script never
// leaves a credential file behind that it did not find.
//
// The HELM CHART (ADR-0006) is held to the same bar, in the same place, because it is the same
// platform: the generator is re-run and its output compared with what is committed, `helm lint`
// passes, and the chart is rendered twice — once with the defaults, once shaped like production
// — and both renders go through the checks above. A convention that held for Kustomize and not
// for the chart would be a convention that half the installs do not get.
//
//   npm run k8s:check

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAllDocuments } from 'yaml';
import { imageRefsFromManifests, partitionImages } from './lib/manifest-images.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const OVERLAYS = join(ROOT, 'infra/k8s/overlays');
const CHART = join(ROOT, 'infra/helm/atlas');

const problems = [];
const problem = (overlay, text) => problems.push(`${overlay}: ${text}`);

function render(dir) {
  try {
    return execFileSync('kubectl', ['kustomize', dir], { encoding: 'utf8', maxBuffer: 64 << 20 });
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`kubectl kustomize ${dir} failed:\n${stderr}`, { cause: err });
  }
}

/** The env files an overlay's secretGenerator reads, from their committed examples if absent. */
function withExampleEnvs(dir, fn) {
  const created = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.env.example')) continue;
    const real = join(dir, name.slice(0, -'.example'.length));
    if (existsSync(real)) continue;
    copyFileSync(join(dir, name), real);
    created.push(real);
  }
  try {
    return fn();
  } finally {
    for (const f of created) rmSync(f, { force: true });
  }
}

const isAtlas = (doc) => doc?.metadata?.labels?.['app.kubernetes.io/part-of'] === 'atlas';
const containersOf = (doc) => doc?.spec?.template?.spec?.containers ?? [];

/** What every Atlas workload — service or data plane — promises in the base. */
function checkWorkload(overlay, doc) {
  const name = `${doc.kind}/${doc.metadata?.name}`;
  for (const c of containersOf(doc)) {
    const where = `${name} container ${c.name}`;
    if (!c.livenessProbe || !c.readinessProbe)
      problem(overlay, `${where}: needs liveness AND readiness probes`);
    if (!c.resources?.requests?.cpu || !c.resources?.requests?.memory)
      problem(overlay, `${where}: needs cpu and memory requests`);
    if (!c.resources?.limits?.memory) problem(overlay, `${where}: needs a memory limit`);
    // The data plane's images (Postgres, NATS, OpenSearch) write to their own filesystems by
    // design; the read-only root is the platform's own services' promise (the Dockerfile) — and
    // an Atlas image is one of those whatever workload runs it (rim-recorder is a StatefulSet).
    const atlasImage = /(^|\/)atlas\//.test(c.image ?? '');
    if (atlasImage) checkEntrypoint(overlay, where, c);
    if (doc.kind === 'Deployment' || atlasImage) {
      if (c.securityContext?.readOnlyRootFilesystem !== true)
        problem(overlay, `${where}: readOnlyRootFilesystem must be true`);
      if (c.securityContext?.allowPrivilegeEscalation !== false)
        problem(overlay, `${where}: allowPrivilegeEscalation must be false`);
    }
    // #712: a credential pasted into the URL is not encoded, so a password with a `/` or `@` broke
    // every service at startup. pg reads PGUSER and PGPASSWORD from the environment instead.
    for (const env of c.env ?? []) {
      if (env.name === 'ATLAS_PG_URL' && String(env.value ?? '').includes('@'))
        problem(overlay, `${where}: ATLAS_PG_URL carries a credential — leave it to PGPASSWORD`);
    }
  }
}

/**
 * An Atlas image runs `dumb-init -- node apps/<svc>/src/<file>.ts` from WORKDIR /app. Two mistakes
 * crash-looped rim-recorder's first deploy while every test passed: `command` REPLACED dumb-init
 * (which forwards SIGTERM, the drain's trigger) and named `src/recorder-main.ts`, a path that is
 * not there from /app. So: a container that runs node keeps the entrypoint (`args`, not
 * `command`), and every .ts path it names is `apps/<svc>/src/…` and exists in this repository.
 */
function checkEntrypoint(overlay, where, c) {
  const argv = [...(c.command ?? []), ...(c.args ?? [])].map(String);
  if ((c.command ?? []).some((t) => /(^|\/)node$/.test(String(t)))) {
    problem(overlay, `${where}: runs node through \`command\`, replacing dumb-init — use \`args\``);
  }
  for (const token of argv.flatMap((t) => t.split(/\s+/)).filter((t) => t.endsWith('.ts'))) {
    if (!/^apps\/[a-z0-9-]+\/src\/[\w./-]+\.ts$/.test(token)) {
      problem(overlay, `${where}: "${token}" is not apps/<svc>/src/… — paths are relative to /app`);
    } else if (!existsSync(join(ROOT, token))) {
      problem(overlay, `${where}: "${token}" does not exist in this repository`);
    }
  }
}

/**
 * Only HSM touches storage (ADR-0009, EP-14.7; FR-HSM-5, NFR-SEC-4) — as a property of what is
 * deployed, not a promise: no workload but `hsm` may mount the storage volume or read the storage
 * credentials Secret, by a volume, an env reference or an envFrom. Every kind that runs pods is
 * checked, labelled Atlas or not, so a sidecar or a one-off Job cannot slip past.
 */
const POD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Pod']);
function podSpecOf(doc) {
  if (doc.kind === 'Pod') return doc.spec;
  if (doc.kind === 'CronJob') return doc.spec?.jobTemplate?.spec?.template?.spec;
  return doc.spec?.template?.spec;
}
function checkStorageOwnership(overlay, docs) {
  const touches = (name) =>
    typeof name === 'string' && /(^|-)hsm-storage(-credentials)?$/.test(name);
  for (const doc of docs) {
    if (!POD_KINDS.has(doc?.kind)) continue;
    const owner = doc.metadata?.name ?? '';
    if (owner === 'hsm' || owner.endsWith('-hsm')) continue;
    const spec = podSpecOf(doc) ?? {};
    const found = [];
    for (const v of spec.volumes ?? []) {
      if (touches(v.persistentVolumeClaim?.claimName)) found.push(`volume ${v.name}`);
      if (touches(v.secret?.secretName)) found.push(`secret volume ${v.name}`);
      for (const src of v.projected?.sources ?? []) {
        if (touches(src.secret?.name)) found.push(`projected secret in ${v.name}`);
      }
    }
    for (const c of [...(spec.containers ?? []), ...(spec.initContainers ?? [])]) {
      for (const e of c.env ?? []) {
        if (touches(e.valueFrom?.secretKeyRef?.name)) found.push(`env ${e.name} of ${c.name}`);
      }
      for (const e of c.envFrom ?? []) {
        if (touches(e.secretRef?.name)) found.push(`envFrom of ${c.name}`);
      }
    }
    for (const f of found) {
      problem(
        overlay,
        `${doc.kind}/${owner}: ${f} is HSM's storage — only hsm may touch it (ADR-0009)`,
      );
    }
  }
}

/** The staging overlay is the production shape; the dev overlay is allowed its shortcuts. */
function checkStaging(overlay, docs) {
  const deployments = docs.filter((d) => d.kind === 'Deployment' && isAtlas(d));
  for (const d of deployments) {
    const name = `Deployment/${d.metadata.name}`;
    for (const c of containersOf(d)) {
      const image = String(c.image ?? '');
      const [ref, tag] = image.includes('@')
        ? [image.split('@')[0], image.split('@')[1]]
        : image.split(':');
      const registry = ref.split('/')[0];
      if (!registry.includes('.') && !registry.includes(':'))
        problem(overlay, `${name}: image "${image}" has no registry — staging pulls from one`);
      if (!tag || tag === 'dev' || tag === 'latest')
        problem(
          overlay,
          `${name}: image "${image}" must carry a release tag or a digest, not "${tag ?? ''}"`,
        );
      for (const env of c.env ?? []) {
        if (/^ATLAS_SEED_/.test(env.name))
          problem(overlay, `${name}: ${env.name} is set — a seeded account is a dev-only shortcut`);
      }
    }
    const replicas = d.spec?.replicas ?? 1;
    if (replicas > 1) {
      const pdb = docs.find(
        (x) =>
          x.kind === 'PodDisruptionBudget' &&
          x.spec?.selector?.matchLabels?.['app.kubernetes.io/name'] === d.metadata.name,
      );
      if (!pdb) problem(overlay, `${name}: ${replicas} replicas without a PodDisruptionBudget`);
    }
  }
  for (const s of docs.filter((d) => d.kind === 'Service')) {
    if (s.spec?.type === 'NodePort')
      problem(
        overlay,
        `Service/${s.metadata.name}: NodePort — staging is reached through the Ingress`,
      );
  }
  const ingresses = docs.filter((d) => d.kind === 'Ingress');
  if (ingresses.length !== 1) {
    problem(overlay, `expected exactly one Ingress, found ${ingresses.length}`);
  } else {
    const ing = ingresses[0];
    if (!ing.spec?.tls?.length) problem(overlay, 'Ingress: TLS is not configured');
    const paths = (ing.spec?.rules ?? []).flatMap((r) => r.http?.paths ?? []);
    const to = (path) => paths.find((p) => p.path === path)?.backend?.service?.name;
    if (to('/ws') !== 'websocket')
      problem(overlay, 'Ingress: /ws must route to the websocket service');
    if (to('/') !== 'api-gateway')
      problem(overlay, 'Ingress: / must route to the api-gateway service');
  }
  const secrets = docs.filter((d) => d.kind === 'Secret');
  if (!secrets.some((s) => s.metadata?.name === 'postgres-credentials'))
    problem(overlay, 'no postgres-credentials Secret is generated');
}

/**
 * The dev cluster (`k8s:up`) must build and load every image the dev overlay deploys, or a pod waits
 * on an image that exists nowhere (#298). The hand-maintained `k8s:build` / `k8s:load` scripts are
 * held to the manifests: every deployed Atlas image is a buildable service that both scripts name,
 * and neither script names a service nothing deploys. The dev overlay is the only overlay whose
 * Atlas images are local (`atlas/<svc>:dev`), so the check runs on it alone. (The offline bundle
 * renders the chart since #709; its images are held in checkHelmChart.)
 */
function checkBundleImages(label, text) {
  const { atlas, thirdParty } = partitionImages(imageRefsFromManifests(text));
  const deployed = new Set(atlas.map((a) => a.service));
  for (const svc of deployed) {
    if (!existsSync(join(ROOT, 'apps', svc)))
      problem(label, `atlas/${svc} is deployed but apps/${svc} does not exist to build it`);
  }
  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
  const built = new Set(
    [...scripts['k8s:build'].matchAll(/SERVICE=([a-z0-9-]+)/g)].map((m) => m[1]),
  );
  const loaded = new Set(
    [...scripts['k8s:load'].matchAll(/atlas\/([a-z0-9-]+):dev/g)].map((m) => m[1]),
  );
  for (const svc of deployed) {
    if (!built.has(svc)) problem(label, `atlas/${svc} is deployed but k8s:build never builds it`);
    if (!loaded.has(svc)) problem(label, `atlas/${svc} is deployed but k8s:load never loads it`);
  }
  for (const svc of built)
    if (!deployed.has(svc))
      problem(label, `k8s:build builds atlas/${svc} but no overlay deploys it`);
  for (const svc of loaded)
    if (!deployed.has(svc)) problem(label, `k8s:load loads atlas/${svc} but no overlay deploys it`);
  // The #512 regression shipped zero third-party images; a scan that stopped finding them would
  // silently bring it back.
  if (thirdParty.length === 0)
    problem(label, 'no third-party images found in the dev overlay — the image scan is broken');
}

// --- the Helm chart ----------------------------------------------------------

/**
 * The chart's production-shaped values: a registry, a release tag, pull secrets, an Ingress, and
 * one more replica than the defaults — so the PodDisruptionBudget rule is exercised rather than
 * merely present.
 */
const CHART_PRODUCTION_VALUES = [
  'image.registry=registry.example',
  'image.tag=0.1.0',
  'imagePullSecrets[0].name=atlas-registry',
  'storageClass=fast-ssd',
  'ingress.enabled=true',
  'ingress.host=atlas.staging.example',
  'replicas.websocket=2',
  'replicas.mts=2',
];

/**
 * The MVP pilot (EP-21.2): docs/requirements/07 §9's minimum viable footprint, at its SMALL end —
 * three nodes of 8 vCPU / 32 GiB — and the values profile sized for it. A quarter of every node is
 * left for the kubelet, the system and bursts; a request total above the rest is a pilot that does
 * not fit the hardware it was quoted on, found here rather than on the customer's cluster.
 */
const PILOT_PROFILE = join(ROOT, 'infra/helm/profiles/pilot.yaml');
const FOOTPRINT = { nodes: 3, cpu: 8, memoryGi: 32, usable: 0.75, mtsCpuWorkers: 2 };
const PILOT_VALUES = [
  'image.registry=registry.example',
  'image.tag=0.1.0',
  'ingress.enabled=true',
  'ingress.host=atlas.pilot.example',
];

const cpuOf = (v) =>
  v === undefined ? 0 : String(v).endsWith('m') ? Number.parseFloat(v) / 1000 : Number(v);
const memoryGiOf = (v) => {
  if (v === undefined) return 0;
  const units = { Ki: 1 / 1024 ** 2, Mi: 1 / 1024, Gi: 1, Ti: 1024 };
  const m = /^([\d.]+)(Ki|Mi|Gi|Ti)?$/.exec(String(v));
  if (!m) return Number.NaN;
  return m[2] ? Number(m[1]) * units[m[2]] : Number(m[1]) / 1024 ** 3;
};

/** What the scheduler reserves for one pod: the larger of its containers' sum and any init's. */
function podRequest(spec) {
  const sum = (cs, f) => (cs ?? []).reduce((n, c) => n + f(c.resources?.requests ?? {}), 0);
  const max = (cs, f) => Math.max(0, ...(cs ?? []).map((c) => f(c.resources?.requests ?? {})));
  const cpu = (r) => cpuOf(r.cpu);
  const mem = (r) => memoryGiOf(r.memory);
  return {
    cpu: Math.max(sum(spec.containers, cpu), max(spec.initContainers, cpu)),
    memoryGi: Math.max(sum(spec.containers, mem), max(spec.initContainers, mem)),
  };
}

function checkFootprint(label, docs) {
  const node = {
    cpu: FOOTPRINT.cpu * FOOTPRINT.usable,
    memoryGi: FOOTPRINT.memoryGi * FOOTPRINT.usable,
  };
  const total = { cpu: 0, memoryGi: 0 };
  for (const d of docs.filter((x) => x.kind === 'Deployment' || x.kind === 'StatefulSet')) {
    const pod = podRequest(d.spec.template.spec);
    const replicas = d.spec.replicas ?? 1;
    total.cpu += pod.cpu * replicas;
    total.memoryGi += pod.memoryGi * replicas;
    if (pod.cpu > node.cpu || pod.memoryGi > node.memoryGi)
      problem(
        label,
        `${d.kind}/${d.metadata.name}: one pod requests ${pod.cpu} vCPU / ${pod.memoryGi} GiB — more than one ${FOOTPRINT.cpu} vCPU / ${FOOTPRINT.memoryGi} GiB node can give it`,
      );
  }
  const cap = { cpu: node.cpu * FOOTPRINT.nodes, memoryGi: node.memoryGi * FOOTPRINT.nodes };
  if (total.cpu > cap.cpu)
    problem(
      label,
      `requests ${total.cpu.toFixed(2)} vCPU; ${FOOTPRINT.nodes} nodes give ${cap.cpu}`,
    );
  if (total.memoryGi > cap.memoryGi)
    problem(
      label,
      `requests ${total.memoryGi.toFixed(1)} GiB; ${FOOTPRINT.nodes} nodes give ${cap.memoryGi}`,
    );
  const mts = docs.find((x) => x.kind === 'Deployment' && x.metadata?.name === 'mts');
  if ((mts?.spec?.replicas ?? 0) < FOOTPRINT.mtsCpuWorkers)
    problem(
      label,
      `MTS runs ${mts?.spec?.replicas ?? 0} workers; §9's CPU pilot needs ${FOOTPRINT.mtsCpuWorkers}`,
    );
  return total;
}

function helm(args) {
  const result = spawnSync('helm', args, { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (result.status !== 0) {
    throw new Error(
      `helm ${args.join(' ')} failed:\n${(result.stderr || result.stdout || '').trim()}`,
    );
  }
  return result.stdout;
}

function parse(text) {
  return parseAllDocuments(text)
    .map((d) => d.toJS())
    .filter((d) => d && typeof d === 'object');
}

/** The chart's own promises, beyond the workload conventions every render is held to. */
function checkChart(label, docs, { production }) {
  const deployments = docs.filter((d) => d.kind === 'Deployment' && isAtlas(d));
  if (deployments.length === 0) problem(label, 'rendered no Atlas deployments');

  for (const d of deployments) {
    const name = `Deployment/${d.metadata.name}`;
    for (const c of containersOf(d)) {
      const image = String(c.image ?? '');
      if (production) {
        if (!image.startsWith('registry.example/'))
          problem(label, `${name}: image "${image}" ignores image.registry`);
        if (/:(dev|latest)$/.test(image))
          problem(label, `${name}: image "${image}" must carry a release tag`);
      }
      // Whatever the values say, a credential is read from a Secret and never inlined.
      for (const env of c.env ?? []) {
        if (/^ATLAS_SEED_/.test(env.name))
          problem(label, `${name}: ${env.name} is set — a seeded account is a dev-only shortcut`);
        if (/PASSWORD|SECRET/i.test(env.name) && env.value !== undefined)
          problem(label, `${name}: ${env.name} is a literal value, not a secretKeyRef`);
      }
    }
    const replicas = d.spec?.replicas ?? 1;
    const pdb = docs.find(
      (x) =>
        x.kind === 'PodDisruptionBudget' &&
        x.spec?.selector?.matchLabels?.['app.kubernetes.io/name'] === d.metadata.name,
    );
    // Both directions: a multi-replica deployment needs a budget, and a single-replica one must
    // NOT have one — a PDB over the only pod blocks a node drain outright.
    if (replicas > 1 && !pdb)
      problem(label, `${name}: ${replicas} replicas without a PodDisruptionBudget`);
    if (replicas === 1 && pdb)
      problem(label, `${name}: one replica with a PodDisruptionBudget would block a drain`);
  }

  for (const s of docs.filter((d) => d.kind === 'Service')) {
    if (s.spec?.type === 'NodePort')
      problem(
        label,
        `Service/${s.metadata.name}: NodePort — the chart is reached through an Ingress`,
      );
  }

  // #708: `helm uninstall` deleted the media library with its claim. Every claim the chart owns is
  // kept; a StatefulSet's are its controller's, which Helm never deletes.
  for (const c of docs.filter((d) => d.kind === 'PersistentVolumeClaim')) {
    if (c.metadata?.annotations?.['helm.sh/resource-policy'] !== 'keep')
      problem(
        label,
        `PersistentVolumeClaim/${c.metadata?.name}: needs helm.sh/resource-policy: keep — an uninstall would delete it`,
      );
  }

  const studio = docs.some((d) => d.kind === 'Deployment' && d.metadata?.name === 'studio');
  const ingresses = docs.filter((d) => d.kind === 'Ingress');
  if (!production) {
    if (ingresses.length !== 0)
      problem(label, 'an Ingress is rendered by default — it must be opt-in');
    return;
  }
  if (ingresses.length !== 1) {
    problem(label, `expected exactly one Ingress, found ${ingresses.length}`);
    return;
  }
  const ing = ingresses[0];
  if (!ing.spec?.tls?.length) problem(label, 'Ingress: TLS is not configured');
  const paths = (ing.spec?.rules ?? []).flatMap((r) => r.http?.paths ?? []);
  const to = (path) => paths.find((p) => p.path === path)?.backend?.service?.name;
  if (to('/ws') !== 'websocket') problem(label, 'Ingress: /ws must route to the websocket service');
  // #710: with Studio, `/` is Studio and the gateway is reached by its own prefixes — every one the
  // gateway's routing table answers at the top level, or a browser gets Studio's index.html for an
  // API call. Without Studio, `/` is the gateway, as before.
  if (studio) {
    if (to('/') !== 'studio') problem(label, 'Ingress: / must route to the studio service');
    for (const prefix of GATEWAY_PREFIXES) {
      if (to(prefix) !== 'api-gateway')
        problem(label, `Ingress: ${prefix} must route to the api-gateway service`);
    }
  } else if (to('/') !== 'api-gateway') {
    problem(label, 'Ingress: / must route to the api-gateway service');
  }
}

/**
 * The top-level path segments the gateway's routing table answers (`apps/api-gateway/src/
 * routing.ts`), read from the source so a new one cannot be left out of the Ingress.
 */
const GATEWAY_PREFIXES = (() => {
  const source = readFileSync(join(ROOT, 'apps/api-gateway/src/routing.ts'), 'utf8');
  const tops = new Set();
  for (const m of source.matchAll(/prefix: '(\/[a-z][a-z0-9-]*)/g)) tops.add(m[1]);
  for (const m of source.matchAll(/'(\/api)\/v1\//g)) tops.add(m[1]);
  return [...tops].sort();
})();

/** Every workload the manifests define is in the chart, under the same name. */
function checkChartParity(label, chartDocs) {
  const baseDocs = parse(render(join(ROOT, 'infra/k8s/base')));
  const key = (d) => `${d.kind}/${d.metadata?.name}`;
  const inChart = new Set(chartDocs.map(key));
  for (const doc of baseDocs) {
    // The Namespace is the release's, and Helm creates it or the operator does.
    if (doc.kind === 'Namespace') continue;
    if (!inChart.has(key(doc)))
      problem(label, `${key(doc)} is in the manifests but not in the chart`);
  }
}

function checkHelmChart() {
  const label = 'helm/atlas';
  if (spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status !== 0) {
    // A laptop without helm is fine; CI without helm means the chart stopped being checked and
    // nothing said so. Same rule as the JetStream conformance suite.
    if (process.env['CI']) {
      throw new Error(
        'helm is not on PATH in CI: the chart would go unchecked. Restore the Helm step in ' +
          '.github/workflows/ci.yml.',
      );
    }
    console.log('  (helm not found — skipping the chart; install it to check it locally)');
    return 0;
  }

  // 1. What is committed is what the manifests generate. Everything below checks the chart; this
  //    checks that the chart is still the manifests.
  const generator = spawnSync(
    process.execPath,
    [join(ROOT, 'scripts/build-helm-chart.mjs'), '--check'],
    {
      encoding: 'utf8',
    },
  );
  if (generator.status !== 0) {
    problem(label, (generator.stdout + generator.stderr).trim());
    return 0;
  }

  helm(['lint', CHART]);

  const defaultsText = helm(['template', 'atlas', CHART]);
  const defaults = parse(defaultsText);
  const production = parse(
    helm(['template', 'atlas', CHART, ...CHART_PRODUCTION_VALUES.flatMap((v) => ['--set', v])]),
  );
  // Studio off (#710): no Studio workload, and `/` is the gateway again.
  const withoutStudio = parse(
    helm([
      'template',
      'atlas',
      CHART,
      ...[...CHART_PRODUCTION_VALUES, 'studio.enabled=false'].flatMap((v) => ['--set', v]),
    ]),
  );
  if (withoutStudio.some((d) => d.metadata?.name === 'studio'))
    problem(`${label} (studio off)`, 'studio.enabled=false still renders Studio');
  checkChart(`${label} (studio off)`, withoutStudio, { production: true });

  // The offline bundle builds every Atlas image the chart names (#709): each must be a service the
  // Node Dockerfile builds, or Studio, which has its own.
  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
  const built = new Set(
    [...scripts['k8s:build'].matchAll(/SERVICE=([a-z0-9-]+)/g)].map((m) => m[1]),
  );
  for (const { service } of partitionImages(imageRefsFromManifests(defaultsText)).atlas) {
    if (service === 'studio') {
      if (!existsSync(join(ROOT, 'infra/docker/studio.Dockerfile')))
        problem(label, 'atlas/studio is rendered but infra/docker/studio.Dockerfile is missing');
    } else if (!built.has(service)) {
      problem(label, `atlas/${service} is rendered but k8s:build never builds it`);
    }
  }

  for (const docs of [defaults, production]) {
    for (const doc of docs) {
      if ((doc.kind === 'Deployment' || doc.kind === 'StatefulSet') && isAtlas(doc))
        checkWorkload(label, doc);
    }
  }
  checkStorageOwnership(`${label} (defaults)`, defaults);
  checkStorageOwnership(`${label} (production values)`, production);
  checkChart(`${label} (defaults)`, defaults, { production: false });
  checkChart(`${label} (production values)`, production, { production: true });
  checkChartParity(label, defaults);

  // EP-21.2: the pilot profile renders, keeps every convention, and fits §9's footprint.
  const pilot = parse(
    helm([
      'template',
      'atlas',
      CHART,
      '-f',
      PILOT_PROFILE,
      ...PILOT_VALUES.flatMap((v) => ['--set', v]),
    ]),
  );
  for (const doc of pilot) {
    if ((doc.kind === 'Deployment' || doc.kind === 'StatefulSet') && isAtlas(doc))
      checkWorkload(`${label} (pilot)`, doc);
  }
  checkStorageOwnership(`${label} (pilot)`, pilot);
  checkChart(`${label} (pilot)`, pilot, { production: true });
  const fit = checkFootprint(`${label} (pilot)`, pilot);
  console.log(
    `  pilot profile requests ${fit.cpu.toFixed(2)} vCPU / ${fit.memoryGi.toFixed(1)} GiB of ` +
      `${FOOTPRINT.nodes} × ${FOOTPRINT.cpu} vCPU / ${FOOTPRINT.memoryGi} GiB ` +
      `(${Math.round(FOOTPRINT.usable * 100)}% of each usable)`,
  );

  return defaults.length + production.length + pilot.length;
}

const overlays = readdirSync(OVERLAYS, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();
if (overlays.length === 0) {
  console.error('no overlays under infra/k8s/overlays');
  process.exit(1);
}

let rendered = 0;
for (const overlay of overlays) {
  const dir = join(OVERLAYS, overlay);
  let docs;
  try {
    const text = withExampleEnvs(dir, () => render(dir));
    docs = parseAllDocuments(text)
      .map((d) => d.toJS())
      .filter((d) => d && typeof d === 'object');
    if (overlay === 'dev') checkBundleImages('dev bundle images', text);
  } catch (err) {
    problem(overlay, err.message);
    continue;
  }
  rendered += docs.length;
  for (const doc of docs) {
    if ((doc.kind === 'Deployment' || doc.kind === 'StatefulSet') && isAtlas(doc))
      checkWorkload(overlay, doc);
  }
  checkStorageOwnership(overlay, docs);
  if (overlay === 'staging') checkStaging(overlay, docs);
}

let chartDocuments = 0;
try {
  chartDocuments = checkHelmChart();
} catch (err) {
  problem('helm/atlas', err.message);
}

if (problems.length > 0) {
  console.error(`${problems.length} manifest problem(s):`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(
  `manifests OK: ${overlays.length} overlay(s) render (${overlays.join(', ')}), ${rendered} documents, ` +
    `every convention holds` +
    (chartDocuments > 0 ? `; the Helm chart matches them and renders ${chartDocuments} more` : ''),
);
