// The inbound feed's one parser (EP-32.1): strict, every problem at once by path, and a source URL
// that is http(s) with no credentials in it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseInboundFeedInput, parseInboundFeedReplace, sourceUrlProblem } from '../src/index.ts';

const valid = {
  name: '  Wire — Reuters  ',
  format: 'json',
  source: { url: 'https://feeds.example/wire.json?since=1' },
  enabled: true,
};

const problems = (body: unknown): string[] => {
  try {
    parseInboundFeedInput(body);
  } catch (e) {
    return ((e as { details?: { problems?: string[] } }).details?.problems ?? []) as string[];
  }
  return [];
};

test('a valid definition parses, the name trimmed, nothing added', () => {
  assert.deepEqual(parseInboundFeedInput(valid), {
    name: 'Wire — Reuters',
    format: 'json',
    source: { url: 'https://feeds.example/wire.json?since=1' },
    enabled: true,
  });
  assert.equal(parseInboundFeedInput({ ...valid, description: 'd' }).description, 'd');
});

test('every problem is named at once, by path — a form marks each field in one round trip', () => {
  assert.deepEqual(problems({ name: ' ', format: 'csv', source: {}, enabled: 'yes' }), [
    'name: must not be blank',
    'format: must be one of json, xml',
    'source.url: is required, a string',
    'enabled: is required, true or false',
  ]);
  assert.match(problems({ ...valid, name: 'x'.repeat(121) })[0] ?? '', /longer than 120/);
  assert.match(problems({ ...valid, description: 7 })[0] ?? '', /description: must be a string/);
  assert.deepEqual(problems([]), []); // not an object: a single message, below
  assert.throws(() => parseInboundFeedInput([]), /must be a JSON object/);
});

test('a field the contract does not define is refused, not dropped — a later story’s client fails loudly', () => {
  assert.deepEqual(problems({ ...valid, schedule: { everyMinutes: 15 } }), [
    'schedule: is not a field of an inbound feed',
  ]);
  assert.deepEqual(problems({ ...valid, source: { url: valid.source.url, headers: {} } }), [
    'source.headers: is not a field of a feed source',
  ]);
});

test('the source URL: http(s), absolute, a host, and never a credential', () => {
  assert.equal(sourceUrlProblem('http://wire.internal:8080/a.xml'), undefined);
  assert.match(sourceUrlProblem('ftp://feeds.example/a.xml') ?? '', /http or https, not ftp/);
  assert.match(sourceUrlProblem('file:///etc/passwd') ?? '', /not file/);
  assert.match(sourceUrlProblem('/relative/path') ?? '', /not an absolute URL/);
  assert.match(sourceUrlProblem('https://user:secret@feeds.example/') ?? '', /credentials/);
  assert.match(sourceUrlProblem('https://token@feeds.example/') ?? '', /credentials/);
  assert.match(sourceUrlProblem(`https://feeds.example/${'a'.repeat(2048)}`) ?? '', /longer/);
});

test('a replace carries the version it read — the compare-and-set', () => {
  assert.equal(parseInboundFeedReplace({ ...valid, version: 3 }).version, 3);
  for (const version of [undefined, 0, 1.5, '2']) {
    assert.throws(() => parseInboundFeedReplace({ ...valid, version }), /version: is required/);
  }
});
