// TV-Anytime (EP-37.9; integration-feeds.md §13.12) — the second serializer behind the one builder.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cridOf, toTvAnytime, tvaDuration, type EpgProgramme } from '../src/index.ts';

const programmes: EpgProgramme[] = [
  {
    channelId: 'ch12',
    itemId: 'i1',
    start: '2026-12-08T18:00:00.000Z',
    end: '2026-12-08T18:45:00.000Z',
    title: 'Tom & Jerry',
    subTitle: 'Episode <4>',
    description: 'A chase.',
    episode: 4,
  },
  {
    channelId: 'ch12',
    itemId: 'i2',
    start: '2026-12-08T18:45:00.000Z',
    end: '2026-12-08T20:15:30.000Z',
    title: 'Live: the match',
    live: true,
  },
];

test('programme information, the schedule with CRIDs and durations, the service — escaped', () => {
  const xml = toTvAnytime([{ id: 'ch12', name: 'Channel 12' }], programmes, {
    authority: 'broadcaster.example',
    lang: 'fa',
  });
  assert.equal(
    xml,
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<TVAMain xmlns="urn:tva:metadata:2019" xml:lang="fa">',
      '  <ProgramDescription>',
      '    <ProgramInformationTable>',
      '      <ProgramInformation programId="crid://broadcaster.example/ch12/i1">',
      '        <BasicDescription>',
      '          <Title type="main">Tom &amp; Jerry</Title>',
      '          <Title type="episodeTitle">Episode &lt;4&gt;</Title>',
      '          <Synopsis length="medium">A chase.</Synopsis>',
      '        </BasicDescription>',
      '      </ProgramInformation>',
      '      <ProgramInformation programId="crid://broadcaster.example/ch12/i2">',
      '        <BasicDescription>',
      '          <Title type="main">Live: the match</Title>',
      '        </BasicDescription>',
      '      </ProgramInformation>',
      '    </ProgramInformationTable>',
      '    <ProgramLocationTable>',
      '      <Schedule serviceIDRef="ch12" start="2026-12-08T18:00:00Z" end="2026-12-08T20:15:30Z">',
      '        <ScheduleEvent>',
      '          <Program crid="crid://broadcaster.example/ch12/i1"/>',
      '          <PublishedStartTime>2026-12-08T18:00:00Z</PublishedStartTime>',
      '          <PublishedDuration>PT45M</PublishedDuration>',
      '        </ScheduleEvent>',
      '        <ScheduleEvent>',
      '          <Program crid="crid://broadcaster.example/ch12/i2"/>',
      '          <PublishedStartTime>2026-12-08T18:45:00Z</PublishedStartTime>',
      '          <PublishedDuration>PT1H30M30S</PublishedDuration>',
      '          <Live value="true"/>',
      '        </ScheduleEvent>',
      '      </Schedule>',
      '    </ProgramLocationTable>',
      '    <ServiceInformationTable>',
      '      <ServiceInformation serviceId="ch12"><Name>Channel 12</Name></ServiceInformation>',
      '    </ServiceInformationTable>',
      '  </ProgramDescription>',
      '</TVAMain>',
      '',
    ].join('\n'),
  );
});

test('an empty guide still names its service; durations and CRIDs at their edges', () => {
  const xml = toTvAnytime([{ id: 'ch12', name: 'Channel 12' }], [], { authority: 'a.example' });
  assert.ok(!xml.includes('<Schedule '), 'no schedule without events');
  assert.ok(xml.includes('<ServiceInformation serviceId="ch12">'));
  assert.ok(!xml.includes('xml:lang'));
  assert.equal(tvaDuration('2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'), 'PT0S');
  assert.equal(tvaDuration('2026-01-01T00:00:00Z', '2026-01-01T02:00:00Z'), 'PT2H');
  assert.equal(tvaDuration('2026-01-01T00:00:00Z', '2026-01-01T00:00:07Z'), 'PT7S');
  assert.equal(
    cridOf('a.example', { channelId: 'ch/12', itemId: 'x y' }),
    'crid://a.example/ch%2F12/x%20y',
    'an id never breaks the identifier',
  );
});
