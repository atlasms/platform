// The Cinegy playlist (EP-31.6; doc 14) ◆. The evidence is a real channel's playlist: the fixture
// has its structure, with every name, path, id and time made up (the repository is public). The
// first test reads the fixture into the serializer's input and rebuilds it, byte for byte.
//
// To run the same test on a real file, name it in ATLAS_MCRLIST_SAMPLE. Never commit one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { create } from 'xmlbuilder2';
import { ulid } from '@atlas/contracts';
import {
  EXPORT_FORMATS,
  mcrListSerializer,
  parseTvFormat,
  playlistClips,
  PLAYLIST_SERIALIZERS,
  PlaylistRefusal,
  type PlaylistClip,
  type PlaylistInput,
  type PlaylistProblem,
  type PlayoutMedia,
  type ScheduleItem,
} from '../src/index.ts';

const FIXTURE = new URL('./fixtures/cinegy-air.mcrlist.xml', import.meta.url);

// --- reading a playlist back, for the comparison -------------------------------------------------

const unescape = (s: string): string =>
  s
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');
const attribute = (xml: string, name: string): string =>
  unescape(new RegExp(`\\s${name}="([^"]*)"`).exec(xml)?.[1] ?? assert.fail(`no ${name}`));
const element = (xml: string, name: string): string =>
  unescape(new RegExp(`<${name}>([^<]*)`).exec(xml)?.[1] ?? assert.fail(`no <${name}>`));
/** Cinegy's milliseconds are a bare number: `.37Z` is 37 ms. */
const padded = (iso: string): string =>
  iso.replace(/\.(\d{1,2})Z/, (_, ms: string) => `.${ms.padStart(3, '0')}Z`);
const guidIn = (xml: string): string => element(xml, 'guid').slice(1, -1);

/** What the serializer would have been given to write this file. */
function inputOf(xml: string): PlaylistInput {
  const head = xml.slice(0, xml.indexOf('<item '));
  const items = xml.slice(xml.indexOf('<item ')).split(/(?=<item )/);
  const time = /\sstart="(\d\d:\d\d:\d\d\.\d{3}Z)"/.exec(items[0]!)?.[1] ?? assert.fail('no start');
  let start = Date.parse(`2027-01-15T${time}`);
  const guids = new Map<string, string>();
  const clips = items.map((item, i): PlaylistClip => {
    const itemId = `item-${i}`;
    guids.set(itemId, guidIn(item));
    const durationSec = Number(attribute(/<timeline [^>]*>/.exec(item)![0], 'duration'));
    const video = /<group type="video"[^>]*>/.exec(item)![0];
    const clip: PlaylistClip = {
      itemId,
      title: attribute(item, 'name'),
      start: new Date(start).toISOString(),
      durationSec,
      fixed: false,
      media: {
        path: element(item, 'src_path'),
        modifiedAt: padded(element(item, 'src_modified')),
        durationSec,
        width: Number(attribute(video, 'width')),
        height: Number(attribute(video, 'height')),
        aspectRatio: attribute(video, 'aspect'),
        frameRate: Number(attribute(video, 'framerate')),
        progressive: attribute(video, 'progressive') === 'y',
        audioTracks: [...item.matchAll(/<group type="audio" channels="(\d+)"/g)].map((m) =>
          Number(m[1]),
        ),
      },
    };
    start += Math.round(durationSec * 1000);
    return clip;
  });
  const [playlist, program, block] = [...head.matchAll(/<guid>\{([^}]*)\}/g)].map((m) => m[1]!);
  return {
    name: attribute(/<program [^>]*>/.exec(head)![0], 'name'),
    tvFormat: parseTvFormat(element(head, 'TV_Format')) ?? assert.fail('TV_Format'),
    audioOutputs: Number(attribute(/<AudioMatrix [^>]*>/.exec(xml)![0], 'name').split(' ')[1]),
    clips,
    guids: { playlist: playlist!, program: program!, block: block!, items: guids },
  };
}

/**
 * The file as Atlas would write it. The differences are deliberate (doc 14 §5): a file Atlas made
 * carries no VANC, so no group for it; Cinegy's stray line break before `ActiveAspect` is layout;
 * its key and block name are its own; a title has no space at its ends; milliseconds are padded.
 */
const asWritten = (xml: string, name: string, program: string): string =>
  xml
    .replace(/<group type="vanc".*?<\/group>/g, '')
    .replace(/\r\n\t+(?=<ActiveAspect>)/g, '')
    .replace(/(<item name=")\s*([^"]*?)\s*"/g, '$1$2"')
    .replace(/<src_modified>[^<]*/g, padded)
    .replace(/<detailKey>[^<]*/, `<detailKey>_${program.slice(0, 8).toLowerCase()}`)
    .replace(/<block name="[^"]*"/, `<block name="${name}"`);

async function rebuilds(path: string | URL): Promise<number> {
  const original = await readFile(path, 'utf8');
  const input = inputOf(original);
  const written = mcrListSerializer.serialize(input);
  const expected = asWritten(original, input.name, input.guids.program);
  // Not assert.equal: a failure would print a private file's content into the log.
  let at = 0;
  while (at < written.length && written[at] === expected[at]) at++;
  const tag = /<([a-zA-Z_]+)[^<]*$/.exec(expected.slice(0, at + 1))?.[1];
  assert.ok(written === expected, `differs from the original at character ${at}, in <${tag}>`);
  return input.clips.length;
}

test('a real playlist’s structure, rebuilt byte for byte', async () => {
  assert.equal(await rebuilds(FIXTURE), 4);
});

test('the same, on a real playlist kept outside the repository', async (t) => {
  const sample = process.env['ATLAS_MCRLIST_SAMPLE'];
  if (!sample) return t.skip('ATLAS_MCRLIST_SAMPLE is not set');
  const items = await rebuilds(sample);
  assert.ok(items > 0);
  t.diagnostic(`${items} items rebuilt`);
});

// --- the rules -------------------------------------------------------------------------------------

const HD: PlayoutMedia = {
  path: '\\\\playout\\media\\a.mxf',
  modifiedAt: '2027-01-10T09:00:00.000Z',
  durationSec: 600,
  width: 1920,
  height: 1080,
  aspectRatio: '16:9',
  frameRate: 25,
  progressive: true,
  audioTracks: [2],
};
const T0 = Date.parse('2027-01-15T05:30:00.000Z');
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString();

const clip = (
  id: string,
  startSec: number,
  durationSec: number,
  over: Partial<PlaylistClip> = {},
  media: Partial<PlayoutMedia> = {},
): PlaylistClip => ({
  itemId: id,
  title: id,
  start: at(startSec),
  durationSec,
  fixed: false,
  ...over,
  media: { ...HD, durationSec, ...media },
});

const input = (clips: PlaylistClip[], over: Partial<PlaylistInput> = {}): PlaylistInput => ({
  name: '2027-01-15',
  tvFormat: parseTvFormat('1920x1080 16:9 25p')!,
  audioOutputs: 2,
  clips,
  guids: {
    playlist: '0a71a500-0000-4000-8000-000000000001',
    program: '0a71a500-0000-4000-8000-000000000002',
    block: '0a71a500-0000-4000-8000-000000000003',
    items: new Map(clips.map((c, i) => [c.itemId, `0a71a500-0000-4000-8000-0000000001${10 + i}`])),
  },
  ...over,
});
const write = (clips: PlaylistClip[], over: Partial<PlaylistInput> = {}): string =>
  mcrListSerializer.serialize(input(clips, over));
const itemsOf = (xml: string): string[] =>
  [...xml.matchAll(/<item [^>]*>/g)].map((m) => m[0].replace(/^<item name="[^"]*" /, ''));
function problemsOf(run: () => unknown): PlaylistProblem[] {
  try {
    run();
  } catch (err) {
    if (err instanceof PlaylistRefusal) return [...err.problems];
    throw err;
  }
  return assert.fail('it was not refused');
}
const reasons = (run: () => unknown): string[] =>
  problemsOf(run).map((p) => `${p.itemId ?? '-'}:${p.reason}`);

test('a part of a file: in and out move, the file and its timeline do not', () => {
  const xml = write([
    clip('a', 0, 120, { mediaIn: '00:01:00:05', mediaOut: '00:03:00:05' }, { durationSec: 600 }),
  ]);
  assert.deepEqual(itemsOf(xml), [
    'src_in="00:00:00:00" src_out="00:10:00:00" in="00:01:00:05" out="00:03:00:05" type="clip" flags="0x10" start="05:30:00.000Z">',
  ]);
  assert.match(xml, /<timeline duration="600" version="5">/);
  assert.match(xml, /start="0" stop="600" mstart="0" mstop="600"/);
});

test('in/out outside the file, reversed, empty or not a 25-frame timecode are refused', () => {
  const part = (mediaIn: string | undefined, mediaOut: string | undefined) => () =>
    write([
      clip(
        'a',
        0,
        600,
        {
          ...(mediaIn !== undefined ? { mediaIn } : {}),
          ...(mediaOut !== undefined ? { mediaOut } : {}),
        },
        { durationSec: 60 },
      ),
    ]);
  for (const [from, to] of [
    ['00:00:00:00', '00:01:00:01'], // one frame past the end
    ['00:00:30:00', '00:00:10:00'],
    ['00:00:10:00', '00:00:10:00'],
    ['00:01:00:00', undefined], // from the very end
    ['00:00:00:25', undefined], // a frame that does not exist
    ['00:00:60:00', undefined],
  ] as const) {
    assert.deepEqual(reasons(part(from, to)), ['a:in-out'], `${from}–${to ?? 'end'}`);
  }
  assert.ok(part('00:00:59:24', undefined)(), 'the last frame alone is a part');
});

test('a 50p file with an odd last picture ends on the whole timecode frame before it', () => {
  // 101 pictures at 50: 2.02 s, which is 50 frames of timecode and half of one.
  const xml = write([clip('a', 0, 2, {}, { durationSec: 2.02, frameRate: 50 })]);
  assert.match(xml, / src_out="00:00:02:00" /);
  assert.match(xml, /<timeline duration="2" /);
  assert.match(xml, /<FrameRate>50<\/FrameRate>/);
  // And a float just under a whole frame is that frame: 197.52 × 25 = 4937.999….
  assert.match(write([clip('a', 0, 197.52)]), / src_out="00:03:17:13" /);
});

test('the clock: the first item, an anchor and whatever follows dead air; nothing else', () => {
  const xml = write([
    clip('first', 0, 60),
    clip('runs-on', 60, 60),
    clip('anchor', 120, 60, { fixed: true }),
    clip('after-a-gap', 200, 60),
    // Its file is 20 s short of the slot, so the next would start 20 s early.
    clip('short-file', 260, 60, {}, { durationSec: 40 }),
    clip('after-short', 320, 60),
    // The editor's whole seconds: half a second either way is no gap and no overrun.
    clip('rounded-up', 380, 60, {}, { durationSec: 59.52 }),
    clip('after-rounded-up', 440, 60, {}, { durationSec: 60.48 }),
    clip('after-rounded-down', 500, 60),
  ]);
  const clocked = [...xml.matchAll(/<item name="([^"]*)"[^>]*flags="0x10" start="([^"]*)"/g)];
  assert.deepEqual(
    clocked.map((m) => `${m[1]} ${m[2]}`),
    [
      'first 05:30:00.000Z',
      'anchor 05:32:00.000Z',
      'after-a-gap 05:33:20.000Z',
      'after-short 05:35:20.000Z',
    ],
  );
  assert.equal((xml.match(/flags="0"/g) ?? []).length, 5);
  assert.equal((xml.match(/<item [^>]*flags="0"[^>]*start=/g) ?? []).length, 0);
});

test('a file longer than its slot is refused: it would push the day back, past what was approved', () => {
  assert.deepEqual(
    problemsOf(() => write([clip('film', 0, 60, {}, { durationSec: 90 }), clip('next', 60, 60)])),
    [
      {
        itemId: 'film',
        reason: 'runs-over',
        message:
          'film at 2027-01-15T05:30:00.000Z plays for 00:01:30:00, longer than its slot of 00:01:00:00',
      },
    ],
  );
  assert.ok(write([clip('film', 0, 60, { mediaOut: '00:01:00:00' }, { durationSec: 90 })]));
});

test('everything wrong is named at once, in the reel’s order, and nothing is written', () => {
  const { progressive: _p, ...unmeasured } = HD;
  void _p;
  const run = () =>
    write([
      { ...clip('unmeasured', 0, 600), media: unmeasured },
      clip('ntsc', 600, 60, {}, { frameRate: 30000 / 1001 }),
      clip('film-rate', 660, 60, {}, { frameRate: 24 }),
      clip('early', 700, 60),
      clip('mute-track', 760, 60, {}, { audioTracks: [2, 0] }),
      clip('fine', 820, 60),
    ]);
  assert.deepEqual(reasons(run), [
    'unmeasured:metadata-missing',
    'ntsc:frame-rate',
    'film-rate:frame-rate',
    'early:overlap',
    'mute-track:metadata-missing',
  ]);
  assert.match(problemsOf(run)[1]!.message, /29\.97 frames a second/);
  assert.deepEqual(
    reasons(() => write([])),
    ['-:empty'],
  );
});

test('sound: a group per track of the file, named by number after the first; the picture’s scan', () => {
  const xml = write([clip('a', 0, 10, {}, { audioTracks: [2, 1, 1], progressive: false })], {
    tvFormat: parseTvFormat('1920x1080 16:9 25i')!,
    audioOutputs: 3,
  });
  assert.match(xml, /<group type="video" [^>]*framerate="25" progressive="n">/);
  const groups = [...xml.matchAll(/<group type="audio" channels="(\d)">.*?<\/group>/g)];
  assert.deepEqual(
    groups.map((g) => [g[1], /srcref="(\d)"/.exec(g[0])![1], / track="(\d)"/.exec(g[0])?.[1]]),
    [
      ['2', '1', undefined],
      ['1', '2', '1'],
      ['1', '3', '2'],
    ],
  );
  assert.match(
    xml,
    /name="Default 3" description="Default mapping, 3 channels, direct" value="1,0,0;0,1,0;0,0,1"/,
  );
  assert.doesNotMatch(write([clip('mute', 0, 10, {}, { audioTracks: [] })]), /type="audio"/);
});

test('any title and any path come back as they went in, and the file still parses', () => {
  const title = 'Q&A: "5 < 6" \'n\' سلام\r\n\tدنیا\u0007\u{1F3AC} \ud800';
  const path = '\\\\playout & co\\media\\a.mxf';
  const xml = write([clip('a', 0, 10, { title }, { path })]);
  type Parsed = { mcrs_playlist: { program: { block: { item: Record<string, string> } } } };
  const item = (create(xml).end({ format: 'object' }) as unknown as Parsed).mcrs_playlist.program
    .block.item;
  assert.equal(item?.['@name'], 'Q&A: "5 < 6" \'n\' سلام دنیا \u{1F3AC} \ufffd');
  assert.equal(item?.['src_path'], path);
});

test('the same input is the same file; an item with no minted id is a bug, not a new id', () => {
  const clips = [clip('a', 0, 10), clip('b', 10, 10)];
  assert.equal(write(clips), write(clips));
  const guids = { ...input(clips).guids, items: new Map([['a', 'x']]) };
  assert.throws(() => write(clips, { guids }), /no playlist guid was minted for item b/);
});

test('every export format has a serializer, and says which it is', () => {
  for (const format of EXPORT_FORMATS) assert.equal(PLAYLIST_SERIALIZERS[format].format, format);
});

test('a TV format Atlas can write, or none', () => {
  assert.deepEqual(parseTvFormat('3840x2160 16:9 50p'), {
    text: '3840x2160 16:9 50p',
    width: 3840,
    height: 2160,
    aspect: '16:9',
    rate: 50,
    progressive: true,
  });
  assert.equal(parseTvFormat('1920x1080 16:9 25i')?.progressive, false);
  for (const no of [
    '',
    '1920x1080',
    '1920x1080 16:9 59.94p',
    '1920x1080 16:9 50i',
    ' 1920x1080 16:9 25i',
    '0x0 16:9 25p',
  ]) {
    assert.equal(parseTvFormat(no), undefined, no);
  }
});

// --- the reel to clips -----------------------------------------------------------------------------

const reelItem = (seq: number, over: Partial<ScheduleItem>): ScheduleItem => ({
  id: ulid(),
  scheduleId: ulid(),
  seq,
  start: at(seq * 60),
  durationSec: 60,
  end: at(seq * 60 + 60),
  fixed: false,
  itemType: 'media',
  description: '',
  repeat: false,
  featured: false,
  ...over,
});

test('the reel as clips: its order, the rendition each item airs, its own title', () => {
  const [film, spot] = [ulid(), ulid()];
  const media = new Map([
    [`${film}|broadcast`, { ...HD, path: 'film' }],
    [`${spot}|original`, { ...HD, path: 'spot' }],
  ]);
  const clips = playlistClips(
    [
      reelItem(2, {
        itemType: 'filler',
        mediaId: spot,
        renditionKind: 'original',
        mediaIn: '00:00:01:00',
      }),
      reelItem(1, { mediaId: film, mediaTitle: ' The Film ', fixed: true }),
    ],
    media,
  );
  assert.deepEqual(
    clips.map((c) => [c.title, c.media.path, c.fixed, c.mediaIn]),
    [
      ['The Film', 'film', true, undefined],
      [spot, 'spot', false, '00:00:01:00'],
    ],
  );
});

test('a live item is refused, its sub-schedule with it, and so is an item with no file', () => {
  const live = reelItem(1, { itemType: 'live', mediaTitle: 'Evening Live' });
  const missing = reelItem(2, { mediaId: ulid(), mediaTitle: 'Lost' });
  const problems = problemsOf(() =>
    playlistClips(
      [live, reelItem(1, { parentItemId: live.id, mediaId: ulid() }), missing],
      new Map(),
    ),
  );
  assert.deepEqual(
    problems.map((p) => [p.itemId, p.reason]),
    [
      [live.id, 'live-item'],
      [missing.id, 'media-missing'],
    ],
  );
});
