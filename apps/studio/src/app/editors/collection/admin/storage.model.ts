import type { StorageTarget, StorageTargetInput, Tier } from '../../../core/generated/hsm.types.ts';

// HSM's storage targets as a form holds them (ADR-0009), for the Storage targets grid's pane.

/** A target as the form holds it — every field text or a flag, whichever kind it is. */
export interface TargetDraft {
  name: string;
  tier: Tier;
  kind: 'fs' | 's3';
  root: string;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
  credentialRef: string;
  isDefault: boolean;
  enabled: boolean;
}

export const emptyDraft = (): TargetDraft => ({
  name: '',
  tier: 'online',
  kind: 'fs',
  root: '',
  endpoint: '',
  region: '',
  bucket: '',
  prefix: '',
  forcePathStyle: false,
  credentialRef: '',
  isDefault: false,
  enabled: true,
});

export function draftOf(t: StorageTarget): TargetDraft {
  return {
    name: t.name,
    tier: t.tier,
    kind: t.kind,
    root: t.root ?? '',
    endpoint: t.s3?.endpoint ?? '',
    region: t.s3?.region ?? '',
    bucket: t.s3?.bucket ?? '',
    prefix: t.s3?.prefix ?? '',
    forcePathStyle: t.s3?.forcePathStyle ?? false,
    credentialRef: t.credentialRef ?? '',
    isDefault: t.isDefault ?? false,
    enabled: t.enabled ?? true,
  };
}

/** The input HSM takes: only the fields of the target's own kind, blanks left out. */
export function inputOf(d: TargetDraft): StorageTargetInput {
  const base = {
    name: d.name.trim(),
    tier: d.tier,
    kind: d.kind,
    isDefault: d.isDefault,
    enabled: d.enabled,
  };
  if (d.kind === 'fs') return { ...base, root: d.root.trim() };
  return {
    ...base,
    s3: {
      bucket: d.bucket.trim(),
      ...(d.endpoint.trim() ? { endpoint: d.endpoint.trim() } : {}),
      ...(d.region.trim() ? { region: d.region.trim() } : {}),
      ...(d.prefix.trim() ? { prefix: d.prefix.trim() } : {}),
      ...(d.forcePathStyle ? { forcePathStyle: true } : {}),
    },
    ...(d.credentialRef.trim() ? { credentialRef: d.credentialRef.trim() } : {}),
  };
}

/** Enough to send: a name, and the location its kind needs. HSM judges the rest. */
export function draftComplete(d: TargetDraft): boolean {
  if (!d.name.trim()) return false;
  return d.kind === 'fs' ? d.root.trim().startsWith('/') : d.bucket.trim() !== '';
}
