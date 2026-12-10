// The EPG builder and its XMLTV serializer (EP-37.8 part 2; integration-feeds.md §13.10).
//
// ONE builder turns what Integration holds (§13.9) into programmes; each serializer writes them —
// XMLTV here, TV-Anytime with 37.9. The builder decides what an EPG says of an airing:
//
// - only PROGRAMMES are in it (Scheduling already left titles, fillers and breaks out), and not one
//   whose category chain says `showInEpg: false` — a filler subtree under a programme may hide;
// - its TITLE is the programme's: the category chain's `epgTitle`, else the category's own label,
//   else the airing's media title. Where the title is the category's, the media title — the
//   episode's — is the SUB-TITLE ("refined per airing", data-model §2.3);
// - its DESCRIPTION is the chain's `epgDescription`;
// - an episode number, when the item has one.
//
// An airing with no title anywhere is left out rather than published untitled: an EPG entry a
// viewer cannot read is worse than a gap, and the gap is the schedule's to fill.

import { resolveEpg, type EpgCategory, type EpgSchedule } from './epg.ts';

export interface EpgProgramme {
  channelId: string;
  itemId: string;
  start: string;
  end: string;
  title: string;
  subTitle?: string;
  description?: string;
  episode?: number;
  live?: boolean;
  featured?: boolean;
  /** EP-37.11: the category the airing is under — what a launcher app is targeted by. */
  categoryId?: string;
}

/** The programmes of `schedules`, by start, as an EPG publishes them. */
export function buildEpg(
  schedules: readonly EpgSchedule[],
  categories: readonly EpgCategory[],
): EpgProgramme[] {
  const byId = new Map(categories.map((c) => [`${c.channelId}/${c.categoryId}`, c]));
  const out: EpgProgramme[] = [];
  for (const schedule of schedules) {
    for (const p of schedule.programmes) {
      const category =
        p.categoryId !== undefined ? byId.get(`${schedule.channelId}/${p.categoryId}`) : undefined;
      const fields = category
        ? resolveEpg(
            categories.filter((c) => c.channelId === schedule.channelId),
            category.path,
          )
        : {};
      if (fields.showInEpg === false) continue;
      const programmeTitle = fields.epgTitle ?? category?.label;
      const title = programmeTitle ?? p.mediaTitle;
      if (title === undefined || title.trim() === '') continue;
      const subTitle =
        programmeTitle !== undefined && p.mediaTitle !== undefined && p.mediaTitle !== title
          ? p.mediaTitle
          : undefined;
      out.push({
        channelId: schedule.channelId,
        itemId: p.itemId,
        start: p.start,
        end: p.end,
        title,
        ...(subTitle !== undefined ? { subTitle } : {}),
        ...(fields.epgDescription !== undefined ? { description: fields.epgDescription } : {}),
        ...(p.episode !== undefined ? { episode: p.episode } : {}),
        ...(p.live ? { live: true } : {}),
        ...(p.featured ? { featured: true } : {}),
        ...(p.categoryId !== undefined ? { categoryId: p.categoryId } : {}),
      });
    }
  }
  return out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
}

// --- XMLTV ------------------------------------------------------------------------------------------

const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};
/** Text and attribute values escaped; characters XML 1.0 cannot carry at all are dropped. */
export function xmlText(value: string): string {
  let kept = '';
  for (const ch of value) {
    const c = ch.codePointAt(0)!;
    // XML 1.0's Char: tab, newline, carriage return, then U+0020 up — less the surrogates and FFFE/FFFF.
    const allowed =
      c === 0x09 ||
      c === 0x0a ||
      c === 0x0d ||
      (c >= 0x20 && c <= 0xd7ff) ||
      (c >= 0xe000 && c <= 0xfffd) ||
      c >= 0x10000;
    if (allowed) kept += ch;
  }
  return kept.replace(/[&<>"']/g, (c) => XML_ESCAPES[c]!);
}

/** XMLTV's time: `YYYYMMDDHHMMSS +0000`, in UTC. */
export function xmltvTime(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())} +0000`
  );
}

export interface XmltvChannel {
  id: string;
  displayName: string;
}

/**
 * The XMLTV document (xmltv.dtd): the channels, then their programmes. An episode number is written
 * both ways XMLTV knows — `onscreen` for people, `xmltv_ns` (zero-based) for machines.
 */
export function toXmltv(
  channels: readonly XmltvChannel[],
  programmes: readonly EpgProgramme[],
): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE tv SYSTEM "xmltv.dtd">',
    '<tv generator-info-name="Atlas">',
  ];
  for (const c of channels) {
    lines.push(
      `  <channel id="${xmlText(c.id)}"><display-name>${xmlText(c.displayName)}</display-name></channel>`,
    );
  }
  for (const p of programmes) {
    lines.push(
      `  <programme start="${xmltvTime(p.start)}" stop="${xmltvTime(p.end)}" channel="${xmlText(p.channelId)}">`,
    );
    lines.push(`    <title>${xmlText(p.title)}</title>`);
    if (p.subTitle !== undefined) lines.push(`    <sub-title>${xmlText(p.subTitle)}</sub-title>`);
    if (p.description !== undefined) lines.push(`    <desc>${xmlText(p.description)}</desc>`);
    if (p.episode !== undefined) {
      if (p.episode >= 1) {
        lines.push(`    <episode-num system="xmltv_ns">.${p.episode - 1}.</episode-num>`);
      }
      lines.push(`    <episode-num system="onscreen">E${p.episode}</episode-num>`);
    }
    lines.push('  </programme>');
  }
  lines.push('</tv>', '');
  return lines.join('\n');
}
