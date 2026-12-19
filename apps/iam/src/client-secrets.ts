// Service principals' client secrets (ADR-0013; iam.md §13f): what a service trades at
// `POST /auth/token` for a five-minute access token. The outbound feed keys' rules
// (integration-feeds §13.8): 256 random bits, shown once, stored as SHA-256 — with that much
// entropy a fast hash is the right one, there is nothing to brute-force — at most two live,
// revoked and never deleted.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ValidationError } from '@atlas/service-kit';

/** A secret as stored. `hash` never leaves IAM: every answer is a `ClientSecretView`. */
export interface ClientSecret {
  id: string;
  /** The service principal it authenticates. */
  userId: string;
  /** The principal's channel, when it has one — for the audit record's channel. */
  channelId?: string;
  /** The secret's first characters after `asc_` — how a person tells one from another. */
  prefix: string;
  /** SHA-256 of the whole secret, hex. */
  hash: string;
  /** Where it is deployed, in the administrator's words. */
  label?: string;
  createdBy: string;
  createdAt: string;
  revokedBy?: string;
  revokedAt?: string;
}

export type ClientSecretView = Omit<ClientSecret, 'hash'>;

/** A secret just issued: its record, and the secret — answered this once and never again. */
export interface IssuedClientSecret {
  secret: ClientSecretView;
  clientSecret: string;
}

export const SECRET_PREFIX = 'asc_';
const SHOWN = 8;
export const SECRET_SHAPE = /^asc_[A-Za-z0-9_-]{43}$/;
/** Rotation needs two side by side: the deployed one and its replacement. */
export const MAX_LIVE_SECRETS = 2;
export const LABEL_MAX = 120;
/** A service principal's username: `svc-` and a name. Only a service principal's starts `svc-`. */
export const SERVICE_USERNAME = /^svc-[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
/** A service token's lifetime. No refresh token: the service holds its secret and asks again. */
export const SERVICE_TOKEN_TTL = '5m';

/** A new secret: `asc_` and 32 random bytes, base64url — 256 bits. */
export function newClientSecret(): string {
  return SECRET_PREFIX + randomBytes(32).toString('base64url');
}

export const hashClientSecret = (secret: string): string =>
  createHash('sha256').update(secret, 'utf8').digest('hex');

export const prefixOfSecret = (secret: string): string =>
  secret.slice(SECRET_PREFIX.length, SECRET_PREFIX.length + SHOWN);

/** Whether `secret` is the one whose hash is `hash` — in constant time over the digests. */
export function clientSecretMatches(secret: string, hash: string): boolean {
  const presented = Buffer.from(hashClientSecret(secret), 'hex');
  const stored = Buffer.from(hash, 'hex');
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}

export function secretView(secret: ClientSecret): ClientSecretView {
  const { hash: _hash, ...view } = secret;
  return view;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `POST /api/v1/users/{id}/client-secrets`'s body: an optional label, nothing else. */
export function parseClientSecretRequest(body: unknown): { label?: string } {
  if (body === undefined || body === null) return {};
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const problems: string[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'label') problems.push(`${key}: is not a field of a client secret request`);
  }
  const label = body['label'];
  let trimmed: string | undefined;
  if (label !== undefined) {
    if (typeof label !== 'string' || label.trim() === '' || label.length > LABEL_MAX) {
      problems.push(`label: must be 1–${LABEL_MAX} characters`);
    } else {
      trimmed = label.trim();
    }
  }
  if (problems.length > 0) throw new ValidationError(problems.join('; '), { problems });
  return trimmed !== undefined ? { label: trimmed } : {};
}

/** `POST /auth/token`'s body, strictly: a malformed one is a 422, never a 401. */
export function parseTokenRequest(body: unknown): {
  clientId: string;
  clientSecret: string;
  channelId: string;
} {
  if (!isObject(body)) throw new ValidationError('the body must be a JSON object');
  const problems: string[] = [];
  for (const key of Object.keys(body)) {
    if (!['clientId', 'clientSecret', 'channelId'].includes(key)) {
      problems.push(`${key}: is not a field of a token request`);
    }
  }
  const { clientId, clientSecret, channelId } = body;
  if (typeof clientId !== 'string' || clientId === '') problems.push('clientId: is required');
  if (typeof clientSecret !== 'string' || clientSecret === '') {
    problems.push('clientSecret: is required');
  }
  if (typeof channelId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(channelId)) {
    problems.push('channelId: is required — letters, digits, dot, dash or underscore, at most 64');
  }
  if (problems.length > 0) throw new ValidationError(problems.join('; '), { problems });
  return {
    clientId: clientId as string,
    clientSecret: clientSecret as string,
    channelId: channelId as string,
  };
}
