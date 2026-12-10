// The HbbTV launcher feed (EP-37.11; integration-feeds.md §13.14, decided with the product owner
// 2026-12-10): there is no one standard for a launcher's configuration, so Atlas serves a small JSON
// document a launcher app polls (through `/pub`, like any outbound feed): per channel, the programme
// on NOW and the NEXT one — from the one EPG builder, so the launcher says what the guide says — and
// the red-button apps configured on the feed. An app with a category is offered only while a
// programme in that category's subtree is on air; one without is always offered.

import type { EpgCategory } from './epg.ts';
import type { EpgProgramme } from './epg-build.ts';
import type { LauncherApp } from './outbound.ts';

export interface LauncherProgramme {
  title: string;
  subTitle?: string;
  start: string;
  end: string;
  live?: boolean;
}

export interface LauncherDocument {
  channel: string;
  generatedAt: string;
  now: LauncherProgramme | null;
  next: LauncherProgramme | null;
  apps: Array<{ name: string; url: string }>;
}

const view = (p: EpgProgramme): LauncherProgramme => ({
  title: p.title,
  ...(p.subTitle !== undefined ? { subTitle: p.subTitle } : {}),
  start: p.start,
  end: p.end,
  ...(p.live ? { live: true } : {}),
});

/**
 * One channel's launcher document at `at`. `programmes` are the builder's (by start); `categories`
 * the channel's, as held — what an app's category is resolved against.
 */
export function toHbbtvLauncher(input: {
  channelId: string;
  at: Date;
  programmes: readonly EpgProgramme[];
  apps: readonly LauncherApp[];
  categories: readonly EpgCategory[];
}): LauncherDocument {
  const t = input.at.getTime();
  const own = input.programmes.filter((p) => p.channelId === input.channelId);
  const now = own.find((p) => Date.parse(p.start) <= t && t < Date.parse(p.end));
  const next = own.find((p) => Date.parse(p.start) > t);
  const pathOf = (id: string | undefined) =>
    id === undefined
      ? undefined
      : input.categories.find((c) => c.channelId === input.channelId && c.categoryId === id)?.path;
  const airing = pathOf(now?.categoryId);
  const apps = input.apps
    .filter((app) => {
      if (app.categoryId === undefined) return true;
      const scope = pathOf(app.categoryId);
      // A category Integration does not hold offers nothing: never shown by mistake.
      return scope !== undefined && airing !== undefined && airing.startsWith(scope);
    })
    .map((app) => ({ name: app.name, url: app.url }));
  return {
    channel: input.channelId,
    generatedAt: input.at.toISOString(),
    now: now ? view(now) : null,
    next: next ? view(next) : null,
    apps,
  };
}
