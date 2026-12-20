// Custom outbound feeds (EP-37.5 part 2; integration-feeds.md §13.17): what an administrator picks
// — approved assets of a category subtree, read from MAM when a partner pulls, or the channel's
// programmes — published under the names they choose, as JSON or XML.
//
// MAM is read as Integration's SERVICE PRINCIPAL (ADR-0013): a token from IAM for the feed's channel,
// then MAM's PUBLIC asset list through the gateway, where MAM applies the principal's own grant asset
// by asset. `AssetSource` is the port; `mamAssetSource` the HTTP adapter; a test passes a fake.

import { xmlText } from './epg-build.ts';
import type { EpgProgramme } from './epg-build.ts';

export const CUSTOM_SOURCES = ['assets', 'schedule'] as const;
export const CUSTOM_FORMATS = ['json', 'xml'] as const;

/** What an asset feed may publish: MAM's record less who did what inside, and how MAM keeps it. */
export const ASSET_FIELDS = [
  'id',
  'title',
  'description',
  'mediaType',
  'durationSec',
  'categoryId',
  'genre',
  'productionDate',
  'episodeNo',
  'recommendedBroadcastStart',
  'recommendedBroadcastEnd',
  'expiresAt',
  'createdAt',
  'updatedAt',
] as const;

/** What a schedule feed may publish: the EPG builder's programme (§13.10). */
export const SCHEDULE_FIELDS = [
  'itemId',
  'start',
  'end',
  'title',
  'subTitle',
  'description',
  'episode',
  'live',
  'categoryId',
] as const;

export const CUSTOM_FIELDS_MAX = 30;
/** A feed publishes at most this many of the newest approved assets. */
export const CUSTOM_ASSETS_MAX = 500;
/** An output name: what JSON keys it by and XML names an element. */
export const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export type CustomSource = { type: 'assets'; categoryId: string } | { type: 'schedule' };

export interface CustomFeed {
  source: CustomSource;
  format: (typeof CUSTOM_FORMATS)[number];
  fields: Array<{ from: string; as: string }>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `custom`: only a custom feed has one, and a custom feed must. Every problem by path. */
export function parseCustom(value: unknown, problems: string[]): CustomFeed | undefined {
  if (!isObject(value)) {
    problems.push('custom: must be { source, format, fields }');
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!['source', 'format', 'fields'].includes(key)) {
      problems.push(`custom.${key}: is not a field of a custom feed`);
    }
  }
  const raw = value['source'];
  let source: CustomSource | undefined;
  if (!isObject(raw) || !(CUSTOM_SOURCES as readonly unknown[]).includes(raw['type'])) {
    problems.push(`custom.source.type: must be one of ${CUSTOM_SOURCES.join(', ')}`);
  } else if (raw['type'] === 'assets') {
    for (const key of Object.keys(raw)) {
      if (key !== 'type' && key !== 'categoryId') {
        problems.push(`custom.source.${key}: is not a field of an assets source`);
      }
    }
    const categoryId = raw['categoryId'];
    if (typeof categoryId !== 'string' || categoryId.trim() === '' || categoryId.length > 128) {
      problems.push(
        'custom.source.categoryId: is required — the category whose subtree is published',
      );
    } else {
      source = { type: 'assets', categoryId: categoryId.trim() };
    }
  } else {
    for (const key of Object.keys(raw)) {
      if (key !== 'type')
        problems.push(`custom.source.${key}: is not a field of a schedule source`);
    }
    source = { type: 'schedule' };
  }

  const format = value['format'];
  if (!(CUSTOM_FORMATS as readonly unknown[]).includes(format)) {
    problems.push(`custom.format: must be one of ${CUSTOM_FORMATS.join(', ')}`);
  }

  const fields: Array<{ from: string; as: string }> = [];
  const list = value['fields'];
  if (!Array.isArray(list) || list.length === 0 || list.length > CUSTOM_FIELDS_MAX) {
    problems.push(`custom.fields: must be 1–${CUSTOM_FIELDS_MAX} fields`);
  } else {
    const allowed: readonly string[] =
      source?.type === 'schedule' ? SCHEDULE_FIELDS : source?.type === 'assets' ? ASSET_FIELDS : [];
    const names = new Set<string>();
    list.forEach((f, i) => {
      const at = `custom.fields[${i}]`;
      if (!isObject(f)) {
        problems.push(`${at}: must be { from, as }`);
        return;
      }
      for (const key of Object.keys(f)) {
        if (key !== 'from' && key !== 'as')
          problems.push(`${at}.${key}: is not a field of a field`);
      }
      const from = f['from'];
      const as = f['as'];
      if (source !== undefined && (typeof from !== 'string' || !allowed.includes(from))) {
        problems.push(`${at}.from: must be one of ${allowed.join(', ')}`);
      }
      if (typeof as !== 'string' || !FIELD_NAME.test(as)) {
        problems.push(`${at}.as: a letter or underscore, then letters, digits, _ or -; at most 64`);
      } else if (names.has(as)) {
        problems.push(`${at}.as: ${as} is published twice`);
      } else {
        names.add(as);
      }
      if (typeof from === 'string' && typeof as === 'string') fields.push({ from, as });
    });
  }

  if (source === undefined || !(CUSTOM_FORMATS as readonly unknown[]).includes(format)) {
    return undefined;
  }
  return { source, format: format as CustomFeed['format'], fields };
}

/** One published item: the picked fields that have a value, under their published names. */
function pick(
  record: Record<string, unknown>,
  fields: CustomFeed['fields'],
): Array<[string, string | number | boolean]> {
  const out: Array<[string, string | number | boolean]> = [];
  for (const { from, as } of fields) {
    const value = record[from];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out.push([as, value]);
    }
  }
  return out;
}

/** The feed's document (§13.17): JSON, or XML with every value escaped. */
export function renderCustom(
  feed: { slug: string; custom: CustomFeed },
  records: ReadonlyArray<Record<string, unknown>>,
  generatedAt: string,
): { contentType: string; body: string } {
  const items = records.map((r) => pick(r, feed.custom.fields));
  if (feed.custom.format === 'json') {
    return {
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({
        feed: feed.slug,
        generatedAt,
        items: items.map((pairs) => Object.fromEntries(pairs)),
      }),
    };
  }
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<feed slug="${xmlText(feed.slug)}" generatedAt="${xmlText(generatedAt)}">`,
  ];
  for (const pairs of items) {
    lines.push(
      `  <item>${pairs.map(([name, value]) => `<${name}>${xmlText(String(value))}</${name}>`).join('')}</item>`,
    );
  }
  lines.push('</feed>');
  return { contentType: 'application/xml; charset=utf-8', body: `${lines.join('\n')}\n` };
}

/** A schedule feed's records: the builder's programmes, as the field list names them. */
export const scheduleRecords = (programmes: readonly EpgProgramme[]) =>
  programmes.map((p) => ({ ...p }) as Record<string, unknown>);

// --- reading MAM (ADR-0013) -------------------------------------------------------------------------

/** Why an asset feed could not be built from MAM: `unconfigured` is the 409, `failed` the 503. */
export class AssetSourceError extends Error {
  readonly reason: 'unconfigured' | 'failed';
  constructor(reason: 'unconfigured' | 'failed', message: string) {
    super(message);
    this.reason = reason;
  }
}

/** The port: a category subtree's approved assets in a channel, newest first, at most `limit`. */
export interface AssetSource {
  /**
   * One asset, as the principal may read it (EP-37.10: a web publication's). `undefined` when MAM
   * answers 404 or 403 — not approved (the grant's `states`), gone, or another channel's.
   */
  asset?(channelId: string, assetId: string): Promise<Record<string, unknown> | undefined>;
  approvedAssets(
    channelId: string,
    categoryId: string,
    limit: number,
  ): Promise<Array<Record<string, unknown>>>;
}

export interface MamAssetSourceOptions {
  /** The service principal's id and secret. Either absent: every read is `unconfigured`. */
  clientId?: string;
  clientSecret?: string;
  /** Where IAM's `/auth/token` and MAM's `/api/v1/assets` are both reached: the gateway. */
  gatewayOrigin: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const PAGE = 200;

/**
 * MAM's public asset list, read as `svc-integration` (ADR-0013). A token per channel is reused until
 * 30 s before it expires; each page is a call through the gateway, where MAM authorizes every asset
 * against the principal's grant. Only `approved` assets are kept here besides, so a grant broader
 * than intended still publishes nothing unapproved.
 */
export function mamAssetSource(options: MamAssetSourceOptions): AssetSource {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const tokens = new Map<string, { token: string; until: number }>();

  const call = async (
    path: string,
    init: RequestInit,
    absent: readonly number[] = [],
  ): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetchImpl(new URL(path, options.gatewayOrigin), {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new AssetSourceError('failed', `${path.split('?')[0]}: ${(err as Error).message}`);
    }
    const text = await res.text();
    if (absent.includes(res.status)) return undefined;
    if (!res.ok) {
      throw new AssetSourceError('failed', `${path.split('?')[0]} answered ${res.status}`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new AssetSourceError('failed', `${path.split('?')[0]} answered something not JSON`);
    }
  };

  const tokenFor = async (channelId: string): Promise<string> => {
    const held = tokens.get(channelId);
    if (held && held.until > now()) return held.token;
    const body = await call('/auth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        channelId,
      }),
    });
    const token = isObject(body) ? body['accessToken'] : undefined;
    if (typeof token !== 'string') throw new AssetSourceError('failed', 'IAM gave no token');
    // Five minutes, less 30 s: never present a token about to lapse mid-read.
    tokens.set(channelId, { token, until: now() + 4.5 * 60_000 });
    return token;
  };

  const unconfigured = (): AssetSourceError =>
    new AssetSourceError(
      'unconfigured',
      'reading MAM needs Integration’s service principal (ADR-0013): set ATLAS_INTEGRATION_CLIENT_ID and the integration-client-secret Secret',
    );

  return {
    async asset(channelId, assetId) {
      if (!options.clientId || !options.clientSecret) throw unconfigured();
      const token = await tokenFor(channelId);
      const body = await call(
        `/api/v1/assets/${encodeURIComponent(assetId)}`,
        { headers: { authorization: `Bearer ${token}` } },
        [403, 404],
      );
      return isObject(body) ? body : undefined;
    },
    async approvedAssets(channelId, categoryId, limit) {
      if (!options.clientId || !options.clientSecret) {
        throw new AssetSourceError(
          'unconfigured',
          'asset feeds need Integration’s service principal (ADR-0013): set ATLAS_INTEGRATION_CLIENT_ID and the integration-client-secret Secret',
        );
      }
      const token = await tokenFor(channelId);
      const out: Array<Record<string, unknown>> = [];
      let cursor: string | undefined;
      // Pages of 200, newest first, until `limit` approved assets or the end — five at most for 500.
      for (let page = 0; page < Math.ceil(limit / PAGE) + 2 && out.length < limit; page++) {
        const query = new URLSearchParams({
          categoryId,
          subtree: 'true',
          state: 'approved',
          order: 'desc',
          limit: String(PAGE),
          ...(cursor !== undefined ? { cursor } : {}),
        });
        const body = await call(`/api/v1/assets?${query}`, {
          headers: { authorization: `Bearer ${token}` },
        });
        const items = isObject(body) && Array.isArray(body['items']) ? body['items'] : [];
        for (const item of items) {
          if (isObject(item) && item['state'] === 'approved') out.push(item);
        }
        const next = isObject(body) ? body['nextCursor'] : undefined;
        if (typeof next !== 'string') break;
        cursor = next;
      }
      return out.slice(0, limit);
    },
  };
}
