// `npm run ref -- <command>` — reference data as a promotable artifact (EP-33.5) and the drift
// report against a live environment (EP-33.6). configuration-and-reference-data.md §6.
//
// Everything the outside world provides — files, environment, the network, the clock, stdout — is
// injected, so the tests drive the real command against a fake gateway.

import { parseArgs } from 'node:util';
import { areaNamed, AREAS } from './areas.ts';
import type { Area, LiveArea } from './areas.ts';
import {
  BundleError,
  checkBundle,
  generateKeys,
  makeBundle,
  mergeAreas,
  serialize,
  signBundle,
} from './bundle.ts';
import type { AreaEntries } from './bundle.ts';
import { gateway, GatewayError, login } from './client.ts';
import type { Fetch, Gateway } from './client.ts';
import { driftMarkdown, hasDrift, planArea } from './plan.ts';
import type { AreaPlan } from './plan.ts';

export interface Io {
  env: Record<string, string | undefined>;
  fetch: Fetch;
  now(): Date;
  out(text: string): void;
  err(text: string): void;
  readFile(path: string): Promise<string>;
  writeFile(path: string, text: string): Promise<void>;
  /** The `*.json` files of a directory, or undefined when `path` is not a directory. */
  listJson(path: string): Promise<string[] | undefined>;
}

export const USAGE = `atlas reference data — export, import and drift (configuration-and-reference-data.md §6)

  npm run ref -- export [--area a,b] [--out bundle.json] [--sign private.pem]
  npm run ref -- import <bundle|dir> [--area a,b] [--update] [--dry-run] [--verify public.pem]
  npm run ref -- diff   <bundle|dir> [--area a,b] [--json] [--fail-on-drift]
  npm run ref -- keygen --out <prefix>          writes <prefix>.private.pem and <prefix>.public.pem

  Import is ADDITIVE: it creates what is missing, changes what differs only with --update, and
  never deletes. Every write is the owning service's own audited compare-and-set.

  Target:  --url (ATLAS_BASE_URL, default http://localhost:30080)
  Auth:    ATLAS_TOKEN, or ATLAS_USER + ATLAS_PASSWORD (signs in through the gateway)
  Verify:  --verify, or ATLAS_REF_PUBLIC_KEY (a path) — an unsigned bundle is then refused

  Areas:
${AREAS.map((a) => `    ${a.name.padEnd(20)} ${a.describe}`).join('\n')}
`;

class UsageError extends Error {}

/** Run one command; answers the exit code. 0 ok · 1 failed (or drift, with --fail-on-drift) · 2 usage. */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        area: { type: 'string' },
        out: { type: 'string' },
        sign: { type: 'string' },
        verify: { type: 'string' },
        update: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        'fail-on-drift': { type: 'boolean', default: false },
        url: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    io.err(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, target] = positionals;
  if (values.help || command === undefined || command === 'help') {
    io.out(USAGE);
    return command === undefined && !values.help ? 2 : 0;
  }

  try {
    switch (command) {
      case 'keygen': {
        if (!values.out) throw new UsageError('keygen needs --out <prefix>');
        const keys = generateKeys();
        await io.writeFile(`${values.out}.private.pem`, keys.privateKeyPem);
        await io.writeFile(`${values.out}.public.pem`, keys.publicKeyPem);
        io.out(`wrote ${values.out}.private.pem (keep it secret) and ${values.out}.public.pem\n`);
        return 0;
      }
      case 'export':
        return await exportCommand(io, values);
      case 'import':
        if (!target) throw new UsageError('import needs a bundle file or directory');
        return await importCommand(io, target, values);
      case 'diff':
      case 'drift':
        if (!target) throw new UsageError(`${command} needs a bundle file or directory`);
        return await diffCommand(io, target, values);
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    if (err instanceof BundleError || err instanceof GatewayError) {
      io.err(`refused: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
}

interface Values {
  area?: string | undefined;
  out?: string | undefined;
  sign?: string | undefined;
  verify?: string | undefined;
  update?: boolean | undefined;
  'dry-run'?: boolean | undefined;
  json?: boolean | undefined;
  'fail-on-drift'?: boolean | undefined;
  url?: string | undefined;
}

function baseUrlOf(io: Io, values: Values): string {
  return values.url ?? io.env['ATLAS_BASE_URL'] ?? 'http://localhost:30080';
}

async function connect(io: Io, values: Values): Promise<Gateway> {
  const baseUrl = baseUrlOf(io, values);
  let token = io.env['ATLAS_TOKEN'];
  if (!token) {
    const user = io.env['ATLAS_USER'];
    const password = io.env['ATLAS_PASSWORD'];
    if (!user || !password) {
      throw new UsageError('no credentials: set ATLAS_TOKEN, or ATLAS_USER and ATLAS_PASSWORD');
    }
    token = await login(baseUrl, user, password, io.fetch);
  }
  return gateway({ baseUrl, token, fetch: io.fetch });
}

/** The areas named by --area, or all of them. An unknown name is a usage error, not a skip. */
function chosenAreas(values: Values, within?: readonly string[]): Area[] {
  const names = values.area
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (names) {
    for (const n of names) {
      if (!areaNamed(n))
        throw new UsageError(`unknown area "${n}" — one of ${AREAS.map((a) => a.name).join(', ')}`);
    }
  }
  return AREAS.filter(
    (a) => (names ? names.includes(a.name) : true) && (within ? within.includes(a.name) : true),
  );
}

async function exportCommand(io: Io, values: Values): Promise<number> {
  const api = await connect(io, values);
  const areas: Record<string, AreaEntries> = {};
  for (const area of chosenAreas(values)) areas[area.name] = (await area.read(api)).entries;
  let bundle = makeBundle(areas, { exportedAt: io.now().toISOString(), source: api.baseUrl });
  if (values.sign) bundle = signBundle(bundle, await io.readFile(values.sign));
  const text = serialize(bundle);
  if (values.out) {
    await io.writeFile(values.out, text);
    const counts = Object.entries(areas).map(([a, e]) => `${a} ${Object.keys(e).length}`);
    io.err(`exported ${counts.join(', ')} → ${values.out}${values.sign ? ' (signed)' : ''}\n`);
  } else {
    io.out(text);
  }
  return 0;
}

/** A bundle file, or every bundle in a directory merged (a seed directory). */
async function loadBundles(
  io: Io,
  path: string,
  values: Values,
): Promise<{ areas: Record<string, AreaEntries>; notes: string[] }> {
  const keyPath = values.verify ?? io.env['ATLAS_REF_PUBLIC_KEY'];
  const publicKeyPem = keyPath ? await io.readFile(keyPath) : undefined;
  const files = (await io.listJson(path)) ?? [path];
  if (files.length === 0) throw new BundleError(`no *.json bundle in ${path}`);
  const notes: string[] = [];
  const named = [];
  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(await io.readFile(file));
    } catch (err) {
      throw new BundleError(`${file}: ${(err as Error).message}`);
    }
    let checked;
    try {
      checked = checkBundle(raw, publicKeyPem === undefined ? {} : { publicKeyPem });
    } catch (err) {
      throw new BundleError(`${file}: ${(err as Error).message}`);
    }
    if (checked.verifiedKeyId)
      notes.push(`${file}: signature verified (key ${checked.verifiedKeyId})`);
    if (checked.unverifiedKeyId) {
      notes.push(
        `${file}: signed by key ${checked.unverifiedKeyId}, NOT verified — pass --verify <public.pem>`,
      );
    }
    named.push({ name: file, areas: checked.bundle.areas });
  }
  return { areas: mergeAreas(named), notes };
}

interface Compared {
  area: Area;
  wanted: AreaEntries;
  live: LiveArea;
  plan: AreaPlan;
}

async function compare(
  io: Io,
  path: string,
  values: Values,
): Promise<{ compared: Compared[]; notes: string[]; api: Gateway }> {
  const { areas, notes } = await loadBundles(io, path, values);
  for (const name of Object.keys(areas)) {
    if (!areaNamed(name))
      throw new BundleError(`the bundle has an area this tool does not know: "${name}"`);
  }
  const api = await connect(io, values);
  const compared: Compared[] = [];
  // Only the areas the bundle DECLARES: an area it leaves out is not under its control, so live
  // entries there are neither drift nor something an import should touch.
  for (const area of chosenAreas(values, Object.keys(areas))) {
    const wanted = areas[area.name] ?? {};
    const live = await area.read(api);
    compared.push({ area, wanted, live, plan: planArea(area.name, wanted, live.entries) });
  }
  return { compared, notes, api };
}

async function importCommand(io: Io, path: string, values: Values): Promise<number> {
  const { compared, notes } = await compare(io, path, values);
  for (const n of notes) io.err(`${n}\n`);
  const dryRun = values['dry-run'] === true;
  let failed = 0;
  for (const { area, wanted, live, plan } of compared) {
    const changes = [
      ...plan.create.map((id) => ({ id, value: wanted[id]!, existing: false })),
      ...(values.update
        ? plan.update.map((id) => ({ id, value: wanted[id]!, existing: true }))
        : []),
    ];
    const kept = values.update ? 0 : plan.update.length;
    io.out(
      `${area.name}: ${plan.create.length} to create, ${values.update ? plan.update.length : 0} to update` +
        `${kept ? `, ${kept} differ and are kept (--update to change them)` : ''}` +
        `, ${plan.unchanged.length} unchanged, ${plan.liveOnly.length} live only (never deleted)\n`,
    );
    if (kept) for (const id of plan.update) io.out(`  kept    ${id}\n`);
    if (dryRun || changes.length === 0) {
      for (const c of changes)
        io.out(`  ${dryRun ? 'would ' : ''}${c.existing ? 'update' : 'create'}  ${c.id}\n`);
      continue;
    }
    for (const result of await live.apply(changes)) {
      const verb = plan.create.includes(result.id) ? 'created' : 'updated';
      if (result.ok) io.out(`  ${verb} ${result.id}\n`);
      else {
        failed += 1;
        io.out(`  FAILED  ${result.id} — ${result.error}\n`);
      }
    }
  }
  if (dryRun) io.out('dry run: nothing was written\n');
  if (failed) io.err(`${failed} entr${failed === 1 ? 'y' : 'ies'} failed\n`);
  return failed ? 1 : 0;
}

async function diffCommand(io: Io, path: string, values: Values): Promise<number> {
  const { compared, notes, api } = await compare(io, path, values);
  for (const n of notes) io.err(`${n}\n`);
  const plans = compared.map((c) => c.plan);
  if (values.json) io.out(`${JSON.stringify({ drift: hasDrift(plans), areas: plans }, null, 2)}\n`);
  else {
    io.out(
      driftMarkdown(plans, {
        seed: path,
        target: api.baseUrl,
        seedAreas: compared.map((c) => c.wanted),
        liveAreas: compared.map((c) => c.live.entries),
      }),
    );
  }
  return values['fail-on-drift'] && hasDrift(plans) ? 1 : 0;
}
