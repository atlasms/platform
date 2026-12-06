// Control-room export destinations (EP-31.10; hsm.md §13x, decided 2026-12-06): the allow-list of
// places send-to-air may copy to — a DEPLOYMENT setting (`export.destinations`, settings.ts), as the
// egress allowlist is Integration's: only an unscoped `config:admin` writes it, audited like every
// setting, so no channel can add a destination for itself. One destination per line:
//
//   mcr-a  /storage/export/mcr-a  ch12,ch13
//
// a name, the directory HSM writes to (a control-room share mounted into this pod, under its
// storage mount like every fs target) and the channels that may export there.
//
// Scheduling's export profiles name a destination; HSM keeps where it is. So all that leaves this
// service is the name and its channels (`GET /internal/v1/export-destinations`, a READ key is
// enough) — never the root. The copy itself is EP-31.7's (◆).

import { posix } from 'node:path';

export interface ExportDestination {
  /** What a profile names: lower-case, digits and dashes. */
  name: string;
  /** The directory HSM copies into — absolute, under the storage mount. Never sent to a caller. */
  root: string;
  /** The channels that may export here. */
  channels: string[];
}

/** What a caller is told: the name and who may use it. */
export interface ExportDestinationView {
  name: string;
  channels: string[];
}

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const CHANNEL = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The setting's text to destinations, or an Error naming the line. Checked when the setting is
 * WRITTEN (a 422 then) and again when it is read, against the storage mount of the pod reading it.
 */
export function parseExportDestinations(text: string, fsBase: string): ExportDestination[] {
  const base = posix.normalize(fsBase).replace(/\/+$/, '');
  const seen = new Set<string>();
  const out: ExportDestination[] = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === '') continue;
    const at = `export.destinations line ${i + 1}`;
    const parts = line.split(/[ \t]+/);
    if (parts.length !== 3) {
      throw new Error(`${at}: a destination is "name root channel[,channel…]"`);
    }
    const [name, root, list] = parts as [string, string, string];
    if (!NAME.test(name)) throw new Error(`${at}: ${name} — lower-case letters, digits and dashes`);
    if (seen.has(name)) throw new Error(`${at}: ${name} is named twice`);
    seen.add(name);
    if (!root.startsWith('/')) throw new Error(`${at} (${name}): root must be an absolute path`);
    // Normalised first, so `/storage/../etc` is judged as `/etc`.
    const normal = posix.normalize(root).replace(/\/+$/, '');
    if (!normal.startsWith(`${base}/`)) {
      throw new Error(
        `${at} (${name}): root must lie under ${base}, where HSM's storage is mounted`,
      );
    }
    const channels = list.split(',');
    if (!channels.every((c) => CHANNEL.test(c))) {
      throw new Error(`${at} (${name}): channels are ids separated by commas`);
    }
    out.push({ name, root: normal, channels: [...new Set(channels)] });
  }
  return out;
}

/** The names and their channels — what leaves HSM. */
export const destinationViews = (
  destinations: readonly ExportDestination[],
): ExportDestinationView[] =>
  destinations.map(({ name, channels }) => ({ name, channels: [...channels] }));
