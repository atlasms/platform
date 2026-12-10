// The EPG as TV-Anytime (EP-37.9; integration-feeds.md §13.12) — the second serializer behind the ONE
// builder (§13.10): what an EPG says of an airing is decided there, and only written here.
//
// ETSI TS 102 822-3-1's structure: a `TVAMain` holding a `ProgramDescription` with
//   - `ProgramInformationTable` — one `ProgramInformation` per airing, its `BasicDescription`
//     (the programme's `Title type="main"`, the airing's `Title type="episodeTitle"`, a `Synopsis`);
//   - `ProgramLocationTable` — one `Schedule` per channel, a `ScheduleEvent` per airing pointing at
//     its programme by CRID, with `PublishedStartTime` and `PublishedDuration`;
//   - `ServiceInformationTable` — the channel's `ServiceInformation`.
// A programme is identified by a CRID (RFC 4078), `crid://<authority>/<channel>/<item>`: the
// authority is the deployment's (configured — a broadcaster's domain), the rest the airing's ids.
//
// Written to the standard's structure; NOT yet checked against a TV-Anytime schema validator or a
// partner's ingest — that is a point for the review and the first partner integration.

import { xmlText, type EpgProgramme } from './epg-build.ts';

export const TVA_NAMESPACE = 'urn:tva:metadata:2019';

export interface TvaService {
  id: string;
  name: string;
}

/** An ISO-8601 duration of whole seconds between two instants, as TV-Anytime writes one. */
export function tvaDuration(start: string, end: string): string {
  let seconds = Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000));
  const h = Math.floor(seconds / 3600);
  seconds -= h * 3600;
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `PT${h > 0 ? `${h}H` : ''}${m > 0 ? `${m}M` : ''}${s > 0 || (h === 0 && m === 0) ? `${s}S` : ''}`;
}

/** An instant as TV-Anytime's dateTime, in UTC without fractions. */
const tvaTime = (iso: string): string => new Date(iso).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** The CRID of one airing. Each segment is URI-escaped: an id never breaks the identifier. */
export function cridOf(authority: string, p: Pick<EpgProgramme, 'channelId' | 'itemId'>): string {
  return `crid://${authority}/${encodeURIComponent(p.channelId)}/${encodeURIComponent(p.itemId)}`;
}

export function toTvAnytime(
  services: readonly TvaService[],
  programmes: readonly EpgProgramme[],
  options: { authority: string; lang?: string },
): string {
  const { authority } = options;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<TVAMain xmlns="${TVA_NAMESPACE}"${options.lang !== undefined ? ` xml:lang="${xmlText(options.lang)}"` : ''}>`,
    '  <ProgramDescription>',
    '    <ProgramInformationTable>',
  ];
  for (const p of programmes) {
    lines.push(`      <ProgramInformation programId="${xmlText(cridOf(authority, p))}">`);
    lines.push('        <BasicDescription>');
    lines.push(`          <Title type="main">${xmlText(p.title)}</Title>`);
    if (p.subTitle !== undefined) {
      lines.push(`          <Title type="episodeTitle">${xmlText(p.subTitle)}</Title>`);
    }
    if (p.description !== undefined) {
      lines.push(`          <Synopsis length="medium">${xmlText(p.description)}</Synopsis>`);
    }
    lines.push('        </BasicDescription>');
    // No `EpisodeOf`: TV-Anytime's names the SERIES by CRID, which the builder does not carry — a
    // bare index would be invalid. The episode's title is the episodeTitle above.
    lines.push('      </ProgramInformation>');
  }
  lines.push('    </ProgramInformationTable>', '    <ProgramLocationTable>');
  for (const service of services) {
    const own = programmes.filter((p) => p.channelId === service.id);
    if (own.length === 0) continue;
    lines.push(
      `      <Schedule serviceIDRef="${xmlText(service.id)}" start="${tvaTime(own[0]!.start)}" end="${tvaTime(own.at(-1)!.end)}">`,
    );
    for (const p of own) {
      lines.push('        <ScheduleEvent>');
      lines.push(`          <Program crid="${xmlText(cridOf(authority, p))}"/>`);
      lines.push(`          <PublishedStartTime>${tvaTime(p.start)}</PublishedStartTime>`);
      lines.push(`          <PublishedDuration>${tvaDuration(p.start, p.end)}</PublishedDuration>`);
      if (p.live) lines.push('          <Live value="true"/>');
      lines.push('        </ScheduleEvent>');
    }
    lines.push('      </Schedule>');
  }
  lines.push('    </ProgramLocationTable>', '    <ServiceInformationTable>');
  for (const service of services) {
    lines.push(
      `      <ServiceInformation serviceId="${xmlText(service.id)}"><Name>${xmlText(service.name)}</Name></ServiceInformation>`,
    );
  }
  lines.push('    </ServiceInformationTable>', '  </ProgramDescription>', '</TVAMain>', '');
  return lines.join('\n');
}
