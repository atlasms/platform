// The reference bundle (EP-33.5; configuration-and-reference-data.md §6): reference data as a
// promotable, reviewable FILE — exported from one environment, diffed, imported into the next.
//
// A bundle is entries by AREA, each entry by a PORTABLE id — `genre/drama`, never a ULID — so the
// same bundle means the same thing in a staging channel and a production one. Its `digest` is a
// SHA-256 over the canonical form of the areas, and an optional Ed25519 `signature` is over the
// digest: a bundle that was edited after it was signed is refused, not half-applied.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** One area's entries, by portable id. */
export type AreaEntries = Record<string, Json>;

export const BUNDLE_FORMAT = 'atlas.reference-bundle';

export interface BundleSignature {
  alg: 'ed25519';
  /** The first 16 hex of the SHA-256 of the public key (SPKI DER) — which key to verify with. */
  keyId: string;
  /** Base64 Ed25519 signature over the UTF-8 of `digest`. */
  value: string;
}

export interface Bundle {
  format: typeof BUNDLE_FORMAT;
  formatVersion: 1;
  exportedAt?: string;
  /** Where it was exported from — informative only; never used to decide anything. */
  source?: string;
  areas: Record<string, AreaEntries>;
  /** `sha256:<hex>` of the canonical areas. Optional only in a hand-written, unsigned seed file. */
  digest?: string;
  signature?: BundleSignature;
}

export class BundleError extends Error {}

/** JSON with every object's keys sorted, recursively — the one form two equal values share. */
export function canonical(value: Json): string {
  return JSON.stringify(sorted(value));
}

/** A deep copy with sorted object keys: what a bundle is written as, so a diff of two is minimal. */
export function sorted(value: Json): Json {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === 'object') {
    const out: { [key: string]: Json } = {};
    for (const key of Object.keys(value).sort()) out[key] = sorted(value[key] as Json);
    return out;
  }
  return value;
}

export function sameJson(a: Json | undefined, b: Json | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return canonical(a) === canonical(b);
}

export function digestOf(areas: Record<string, AreaEntries>): string {
  return `sha256:${createHash('sha256')
    .update(canonical(areas as Json))
    .digest('hex')}`;
}

export function keyIdOf(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex').slice(0, 16);
}

export function makeBundle(
  areas: Record<string, AreaEntries>,
  meta: { exportedAt: string; source?: string },
): Bundle {
  return {
    format: BUNDLE_FORMAT,
    formatVersion: 1,
    exportedAt: meta.exportedAt,
    ...(meta.source === undefined ? {} : { source: meta.source }),
    areas,
    digest: digestOf(areas),
  };
}

export function signBundle(bundle: Bundle, privateKeyPem: string): Bundle {
  const digest = digestOf(bundle.areas);
  const key = createPrivateKey(privateKeyPem);
  const publicKeyPem = createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString();
  return {
    ...bundle,
    digest,
    signature: {
      alg: 'ed25519',
      keyId: keyIdOf(publicKeyPem),
      value: sign(null, Buffer.from(digest, 'utf8'), key).toString('base64'),
    },
  };
}

export function generateKeys(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/** The file as written: sorted keys, two-space indent, a final newline — stable under review. */
export function serialize(bundle: Bundle): string {
  return `${JSON.stringify(sorted(bundle as unknown as Json), null, 2)}\n`;
}

export interface CheckedBundle {
  bundle: Bundle;
  /** The key that signed it, when a signature was VERIFIED — not merely present. */
  verifiedKeyId?: string;
  /** Signed, but no public key was given to check it with. */
  unverifiedKeyId?: string;
}

/**
 * Parse and check a bundle. Refused: the wrong format, a digest that does not match the areas (it
 * was edited after export), a signature that does not verify, and — when a public key is given —
 * an unsigned bundle. A seed file written by hand may omit the digest, as long as it is unsigned.
 */
export function checkBundle(raw: unknown, options: { publicKeyPem?: string } = {}): CheckedBundle {
  const b = raw as Partial<Bundle> | null;
  if (!b || typeof b !== 'object' || b.format !== BUNDLE_FORMAT) {
    throw new BundleError(`not a reference bundle (format must be "${BUNDLE_FORMAT}")`);
  }
  if (b.formatVersion !== 1) {
    throw new BundleError(
      `unsupported formatVersion ${String(b.formatVersion)} (this tool reads 1)`,
    );
  }
  if (!b.areas || typeof b.areas !== 'object' || Array.isArray(b.areas)) {
    throw new BundleError('a bundle needs "areas": { "<area>": { "<id>": <value> } }');
  }
  for (const [area, entries] of Object.entries(b.areas)) {
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      throw new BundleError(`area "${area}" must be an object of entries by id`);
    }
  }
  const bundle = b as Bundle;
  const actual = digestOf(bundle.areas);
  if (bundle.digest !== undefined && bundle.digest !== actual) {
    throw new BundleError(
      `digest mismatch — the bundle was changed after it was exported (says ${bundle.digest}, is ${actual})`,
    );
  }
  if (bundle.signature) {
    if (bundle.digest === undefined) throw new BundleError('a signed bundle must carry its digest');
    if (bundle.signature.alg !== 'ed25519') {
      throw new BundleError(`unsupported signature algorithm "${String(bundle.signature.alg)}"`);
    }
  }
  if (options.publicKeyPem === undefined) {
    return bundle.signature ? { bundle, unverifiedKeyId: bundle.signature.keyId } : { bundle };
  }
  if (!bundle.signature)
    throw new BundleError('the bundle is not signed, and a key was given to verify it');
  const ok = verify(
    null,
    Buffer.from(actual, 'utf8'),
    createPublicKey(options.publicKeyPem),
    Buffer.from(bundle.signature.value, 'base64'),
  );
  if (!ok) throw new BundleError('the signature does not verify with the given public key');
  return { bundle, verifiedKeyId: bundle.signature.keyId };
}

/**
 * Several bundles as one — a seed directory. An id two files both define must agree, or it is
 * refused: which file "wins" is not a question a reviewer should have to work out.
 */
export function mergeAreas(
  named: readonly { name: string; areas: Record<string, AreaEntries> }[],
): Record<string, AreaEntries> {
  const out: Record<string, AreaEntries> = {};
  const from = new Map<string, string>();
  for (const { name, areas } of named) {
    for (const [area, entries] of Object.entries(areas)) {
      const target = (out[area] ??= {});
      for (const [id, value] of Object.entries(entries)) {
        const where = `${area} ${id}`;
        if (id in target && !sameJson(target[id], value)) {
          throw new BundleError(`${area} "${id}" differs between ${from.get(where)} and ${name}`);
        }
        target[id] = value;
        from.set(where, name);
      }
    }
  }
  return out;
}
