// Which serializer writes which export format (EP-31.6; scheduling.md §13e). A format added to the
// enum does not compile until it has one, so a profile can never name a format nothing writes.

import type { ExportFormat } from './export-profiles.ts';
import { mcrListSerializer } from './mcrlist.ts';
import type { PlaylistSerializer } from './playlist.ts';

export const PLAYLIST_SERIALIZERS: Readonly<Record<ExportFormat, PlaylistSerializer>> = {
  mcrlist: mcrListSerializer,
};
