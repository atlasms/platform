// The egress guard (EP-32.4; integration-feeds.md §10 and §13.3, decided 2026-12-04) — the ONLY
// code in Integration that opens a connection to a feed's source. A feed administrator types a URL;
// without this, that is a request from inside the cluster to wherever they like: Postgres, IAM, the
// cloud's metadata endpoint. So every hop is checked, in order:
//
//   1. http(s), no credentials in the URL;
//   2. the host is on the DEPLOYMENT's allowlist (empty by default: nothing is fetched);
//   3. EVERY address the host resolves to is public — one private address refuses the host;
//   4. the request connects to the address that was checked (the lookup is pinned for the
//      request — a DNS answer that changes between the check and the connect cannot get inside);
//   5. redirects are followed by hand, each hop through 1–4 again, at most MAX_REDIRECTS.
//
// What this does NOT decide is whether a host is trustworthy: the allowlist is the operator's.

import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

export const MAX_REDIRECTS = 5;
export const FETCH_TIMEOUT_MS = 30_000;
export const MAX_BODY_BYTES = 10 * 1024 * 1024;

/** Why a fetch did not produce a document — `transient` failures are retried (§13.3). */
export class FetchFailure extends Error {
  readonly transient: boolean;
  readonly status: number | undefined;
  constructor(message: string, transient: boolean, status?: number) {
    super(message);
    this.name = 'FetchFailure';
    this.transient = transient;
    this.status = status;
  }
}

// --- the allowlist ---------------------------------------------------------------------------

/** One line of the allowlist: a host exactly, or `*.` and every subdomain below it (not the apex). */
export const ALLOWLIST_LINE =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** The patterns of the setting's text: one per line, blank lines ignored, lower-cased. */
export function allowlistOf(text: string | null | undefined): string[] {
  if (typeof text !== 'string') return [];
  return text
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line !== '' && ALLOWLIST_LINE.test(line));
}

/** Is `host` (as the URL parser gave it: lower-cased, punycode) allowed by `patterns`? */
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return patterns.some((p) =>
    p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p,
  );
}

// --- the addresses ---------------------------------------------------------------------------

const FORBIDDEN = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network", unspecified
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local — and 169.254.169.254, every cloud's metadata endpoint
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and 255.255.255.255
] as const) {
  FORBIDDEN.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['fc00::', 7], // unique local (private)
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
  ['2001:db8::', 32], // documentation
  ['100::', 64], // discard
] as const) {
  FORBIDDEN.addSubnet(net, prefix, 'ipv6');
}

/** The IPv4 address an IPv6 address carries, for the mapped (::ffff:a.b.c.d) and NAT64 forms. */
function embeddedIpv4(ip: string): string | undefined {
  const lower = ip.toLowerCase();
  const dotted = /^(?:::ffff:|64:ff9b::)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted) return dotted[1];
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hex) return undefined;
  const hi = parseInt(hex[1]!, 16);
  const lo = parseInt(hex[2]!, 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

/** Must a connection to this address be refused? Anything not a parseable IP is refused too. */
export function isForbiddenAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return FORBIDDEN.check(ip, 'ipv4');
  if (family !== 6) return true;
  const v4 = embeddedIpv4(ip);
  if (v4 !== undefined) return FORBIDDEN.check(v4, 'ipv4');
  // The other IPv4-mapped/compatible and NAT64 forms not written in a form recognised above.
  if (/^::ffff:|^64:ff9b::/i.test(ip)) return true;
  return FORBIDDEN.check(ip, 'ipv6');
}

// --- the fetch -------------------------------------------------------------------------------

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface EgressOptions {
  /** The allowlist patterns (`allowlistOf` the setting). */
  allowlist: readonly string[];
  /** Name resolution — `dns.lookup` by default; a test hands in its own. */
  resolve?: (host: string) => Promise<ResolvedAddress[]>;
  /**
   * Whether an address must be refused — `isForbiddenAddress` by default. A TEST replaces it to
   * reach a server on loopback; nothing in `main.ts` does, and nothing configurable can.
   */
  forbidden?: (ip: string) => boolean;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface Fetched {
  /** The URL the document finally came from, after any redirects. */
  url: string;
  status: number;
  contentType: string | undefined;
  body: string;
  bytes: number;
}

const defaultResolve = async (host: string): Promise<ResolvedAddress[]> =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((a) => ({
    address: a.address,
    family: a.family === 6 ? 6 : 4,
  }));

/**
 * Fetch a feed's document through the guard. Throws `FetchFailure` — `transient` for what a retry
 * may cure (network, timeout, 5xx, 429), not for what it cannot (refused by the guard, 4xx, too big).
 */
export async function guardedFetch(start: string, options: EgressOptions): Promise<Fetched> {
  const resolve = options.resolve ?? defaultResolve;
  const forbidden = options.forbidden ?? isForbiddenAddress;
  let url = start;
  for (let hop = 0; ; hop++) {
    const target = await vet(url, options.allowlist, resolve, forbidden);
    const response = await send(target, options);
    const location = response.headers.location;
    if (
      response.statusCode !== undefined &&
      response.statusCode >= 300 &&
      response.statusCode < 400 &&
      location
    ) {
      response.resume();
      if (hop >= MAX_REDIRECTS) {
        throw new FetchFailure(`more than ${MAX_REDIRECTS} redirects`, false, response.statusCode);
      }
      url = new URL(location, target.url).toString();
      continue;
    }
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      response.resume();
      const transient = status >= 500 || status === 429;
      throw new FetchFailure(`the source answered HTTP ${status}`, transient, status);
    }
    const body = await read(response, options.maxBytes ?? MAX_BODY_BYTES);
    return {
      url: target.url.toString(),
      status,
      contentType: response.headers['content-type'],
      body: body.toString('utf8'),
      bytes: body.length,
    };
  }
}

interface Vetted {
  url: URL;
  address: ResolvedAddress;
}

/** What a webhook answered to a push (EP-37.6). */
export interface Posted {
  status: number;
  /** The first bytes of the answer, for a failure's reason. */
  excerpt: string;
}

/**
 * POST a feed's document to its push URL through the SAME guard as a fetch (§13.3): the allowlist,
 * every resolved address checked, the connection pinned to the one checked. A redirect is NOT
 * followed — a webhook that moved says so with a 3xx, which is a failed push, not a reason to send a
 * partner's document somewhere nobody named. Throws `FetchFailure` when no answer came; any answer,
 * 2xx or not, is returned for the caller to judge.
 */
export async function guardedPost(
  url: string,
  request: { body: string; headers: Record<string, string> },
  options: EgressOptions,
): Promise<Posted> {
  const resolve = options.resolve ?? defaultResolve;
  const forbidden = options.forbidden ?? isForbiddenAddress;
  const target = await vet(url, options.allowlist, resolve, forbidden);
  const response = await send(target, options, { method: 'POST', ...request });
  const answer = await read(response, 4096).catch(() => Buffer.alloc(0));
  return { status: response.statusCode ?? 0, excerpt: answer.toString('utf8').slice(0, 200) };
}

/** Steps 1–3 for one hop: the URL, the allowlist, and every address the host resolves to. */
async function vet(
  raw: string,
  allowlist: readonly string[],
  resolve: (host: string) => Promise<ResolvedAddress[]>,
  forbidden: (ip: string) => boolean,
): Promise<Vetted> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchFailure(`"${raw}" is not an absolute URL`, false);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchFailure(`${url.protocol} is not http or https`, false);
  }
  if (url.username !== '' || url.password !== '') {
    throw new FetchFailure('a URL with credentials is refused', false);
  }
  // `[::1]` → `::1`: an IPv6 literal is a host the allowlist can name only as an address.
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (!hostAllowed(host, allowlist)) {
    throw new FetchFailure(
      allowlist.length === 0
        ? `${host} is not on the egress allowlist — it is empty, so no feed can be fetched until an operator allows a host`
        : `${host} is not on the egress allowlist`,
      false,
    );
  }
  let addresses: ResolvedAddress[];
  if (isIP(host)) {
    addresses = [{ address: host, family: isIP(host) === 6 ? 6 : 4 }];
  } else {
    try {
      addresses = await resolve(host);
    } catch (err) {
      throw new FetchFailure(`${host} did not resolve: ${(err as Error).message}`, true);
    }
  }
  if (addresses.length === 0) throw new FetchFailure(`${host} resolved to no address`, true);
  const refused = addresses.find((a) => forbidden(a.address));
  if (refused) {
    throw new FetchFailure(
      `${host} resolves to ${refused.address}, a private, loopback, link-local or reserved address — refused whatever the allowlist says`,
      false,
    );
  }
  return { url, address: addresses[0]! };
}

/** Step 4: the request, connected to the address that was checked. */
function send(
  target: Vetted,
  options: EgressOptions,
  post?: { method: 'POST'; body: string; headers: Record<string, string> },
): Promise<IncomingMessage> {
  const pinned: LookupFunction = (_host, opts, callback) => {
    const { address, family } = target.address;
    // Node asks for every address when it races families (autoSelectFamily): answer with the one.
    if ((opts as { all?: boolean }).all) {
      (callback as unknown as (e: null, a: ResolvedAddress[]) => void)(null, [{ address, family }]);
    } else {
      callback(null, address, family);
    }
  };
  const request = target.url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(
      target.url,
      {
        method: post?.method ?? 'GET',
        lookup: pinned,
        headers: post
          ? {
              ...post.headers,
              'content-length': String(Buffer.byteLength(post.body, 'utf8')),
              'user-agent': 'Atlas-Integration/1 (feed push)',
            }
          : {
              accept: 'application/json, application/xml, text/xml, */*;q=0.5',
              'user-agent': 'Atlas-Integration/1 (feed fetcher)',
            },
        timeout: options.timeoutMs ?? FETCH_TIMEOUT_MS,
      },
      resolve,
    );
    req.on('timeout', () => {
      req.destroy(
        new FetchFailure(`no answer within ${options.timeoutMs ?? FETCH_TIMEOUT_MS} ms`, true),
      );
    });
    req.on('error', (err) => {
      reject(
        err instanceof FetchFailure
          ? err
          : new FetchFailure(`the request failed: ${err.message}`, true),
      );
    });
    req.end(post?.body);
  });
}

/** Read the body, refusing one past the cap rather than buffering it. */
function read(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        response.destroy();
        reject(new FetchFailure(`the document is larger than ${maxBytes} bytes`, false));
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => resolve(Buffer.concat(chunks)));
    response.on('error', (err) =>
      reject(new FetchFailure(`reading the document failed: ${err.message}`, true)),
    );
  });
}
