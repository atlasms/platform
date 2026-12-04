// The egress guard (EP-32.4; integration-feeds.md §10, §13.3): what a feed may be fetched from.
// The address rules are tested as a table; the fetch against a real local HTTP server — which is on
// loopback, so those tests replace ONLY the address check, and one test proves the real check
// refuses that same server.

import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  allowlistOf,
  FetchFailure,
  guardedFetch,
  hostAllowed,
  isForbiddenAddress,
  type EgressOptions,
} from '../src/index.ts';

test('every private, loopback, link-local, metadata and reserved address is refused — public ones are not', () => {
  const refused = [
    '127.0.0.1',
    '127.255.0.9',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // every cloud's metadata endpoint
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '198.18.0.1',
    '::',
    '::1',
    'fd00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1', // IPv4-mapped, dotted
    '::ffff:7f00:1', // IPv4-mapped, hex
    '::ffff:a9fe:a9fe', // the metadata endpoint, mapped
    '64:ff9b::10.0.0.1', // NAT64
    'not-an-ip',
  ];
  for (const ip of refused) assert.equal(isForbiddenAddress(ip), true, `${ip} must be refused`);
  for (const ip of [
    '93.184.216.34',
    '8.8.8.8',
    '172.32.0.1',
    '2606:4700::1111',
    '::ffff:8.8.8.8',
  ]) {
    assert.equal(isForbiddenAddress(ip), false, `${ip} is public`);
  }
});

test('the allowlist: a host exactly, or every subdomain of one — never the apex by a wildcard', () => {
  const list = allowlistOf('wire.example.com\n\n  *.feeds.example.org  \nNOT A HOST\n');
  assert.deepEqual(list, ['wire.example.com', '*.feeds.example.org']);
  assert.equal(hostAllowed('wire.example.com', list), true);
  assert.equal(hostAllowed('WIRE.example.com', list), true);
  assert.equal(hostAllowed('evil-wire.example.com', list), false);
  assert.equal(hostAllowed('a.feeds.example.org', list), true);
  assert.equal(hostAllowed('a.b.feeds.example.org', list), true);
  assert.equal(hostAllowed('feeds.example.org', list), false, 'the wildcard is subdomains only');
  assert.equal(hostAllowed('feeds.example.org.evil.com', list), false);
  assert.equal(hostAllowed('xfeeds.example.org', list), false);
  assert.deepEqual(allowlistOf(null), []);
});

// --- against a real server ------------------------------------------------------------------

let server: Server;
let port: number;
before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    switch (url.pathname) {
      case '/feed.json':
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('{"items":[{"t":"a"}]}');
      case '/hop':
        res.writeHead(302, { location: '/feed.json' });
        return res.end();
      case '/to-elsewhere':
        res.writeHead(301, { location: 'http://other.example.com/feed.json' });
        return res.end();
      case '/loop':
        res.writeHead(302, { location: '/loop' });
        return res.end();
      case '/big':
        res.writeHead(200);
        return res.end('x'.repeat(2048));
      case '/down':
        res.writeHead(503);
        return res.end();
      case '/slow':
        return; // never answers
      default:
        res.writeHead(404);
        return res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

/** `feeds.test` resolves to the local server; ONLY the address check is relaxed, and only here. */
const options = (over: Partial<EgressOptions> = {}): EgressOptions => ({
  allowlist: ['feeds.test'],
  resolve: async (host) =>
    host === 'feeds.test'
      ? [{ address: '127.0.0.1', family: 4 }]
      : [{ address: '93.184.216.34', family: 4 }],
  forbidden: (ip) => ip !== '127.0.0.1' && isForbiddenAddress(ip),
  ...over,
});
const url = (path: string) => `http://feeds.test:${port}${path}`;

const fails = async (p: Promise<unknown>, pattern: RegExp, transient: boolean) => {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof FetchFailure, String(e));
    assert.match(e.message, pattern);
    assert.equal(e.transient, transient, `${e.message}: transient`);
    return true;
  });
};

test('a document is fetched from an allowed host — following a redirect through the guard again', async () => {
  const direct = await guardedFetch(url('/feed.json'), options());
  assert.equal(direct.status, 200);
  assert.equal(direct.body, '{"items":[{"t":"a"}]}');
  assert.equal(direct.contentType, 'application/json');

  const hopped = await guardedFetch(url('/hop'), options());
  assert.equal(hopped.url, url('/feed.json'), 'the final URL is the one the document came from');
});

test('refused: an empty allowlist, a host not on it, a redirect off it, too many redirects', async () => {
  await fails(guardedFetch(url('/feed.json'), options({ allowlist: [] })), /it is empty/, false);
  await fails(
    guardedFetch(`http://other.example.com:${port}/`, options()),
    /not on the egress allowlist/,
    false,
  );
  await fails(
    guardedFetch(url('/to-elsewhere'), options()),
    /other\.example\.com is not on the egress allowlist/,
    false,
  );
  await fails(guardedFetch(url('/loop'), options()), /more than 5 redirects/, false);
});

test('the REAL address check refuses the same server: a host on the allowlist that resolves inside', async () => {
  await fails(
    guardedFetch(url('/feed.json'), { ...options(), forbidden: isForbiddenAddress }),
    /resolves to 127\.0\.0\.1, a private, loopback/,
    false,
  );
  // An IP literal is checked as the address it is, and so is one of several answers.
  await fails(
    guardedFetch('http://169.254.169.254/latest/meta-data', { allowlist: ['169.254.169.254'] }),
    /resolves to 169\.254\.169\.254/,
    false,
  );
  await fails(
    guardedFetch(url('/feed.json'), {
      allowlist: ['feeds.test'],
      resolve: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
    }),
    /resolves to 10\.0\.0\.5/,
    false,
  );
});

test('what a retry may cure is transient — a 5xx, a timeout; what it cannot is not — a 404, too big', async () => {
  await fails(guardedFetch(url('/down'), options()), /HTTP 503/, true);
  await fails(
    guardedFetch(url('/slow'), options({ timeoutMs: 200 })),
    /no answer within 200 ms/,
    true,
  );
  await fails(guardedFetch(url('/nothing'), options()), /HTTP 404/, false);
  await fails(
    guardedFetch(url('/big'), options({ maxBytes: 1024 })),
    /larger than 1024 bytes/,
    false,
  );
  await fails(
    guardedFetch(
      url('/feed.json'),
      options({ resolve: async () => Promise.reject(new Error('ENOTFOUND')) }),
    ),
    /did not resolve/,
    true,
  );
  await fails(guardedFetch(`ftp://feeds.test/`, options()), /not http or https/, false);
  await fails(guardedFetch(`http://u:p@feeds.test:${port}/`, options()), /credentials/, false);
});
