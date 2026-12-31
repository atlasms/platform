// HSM's Tier-3 settings (EP-33.2's machinery): declared here, beside the code that reads them; only
// the value is stored, in the `settings` table every service with an outbox is given.

import { defineSettings } from '@atlas/reference';
import { SettingsAdmin } from '@atlas/settings';

/**
 * One destination per line — `name root channel[,channel…]` — blank lines allowed. The shape only;
 * that each root lies under the pod's storage mount is checked by the service (export-destinations.ts).
 */
const DESTINATIONS_PATTERN =
  '^(?:[ \\t]*(?:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?[ \\t]+/[^\\s]*[ \\t]+[A-Za-z0-9_-]{1,64}(?:,[A-Za-z0-9_-]{1,64})*)?[ \\t]*(?:\\r?\\n|$))*$';

export const hsmSettings = defineSettings('hsm', {
  /**
   * EP-31.10 (decided 2026-12-06): where send-to-air may copy a channel's playlist and media.
   * DEPLOYMENT scope — only an unscoped `config:admin` writes it, so no channel can add a
   * destination for itself. Empty by default: nothing may be exported until an operator says where.
   * `writersOnly`: the list names every channel's control rooms, so a channel's reader is told that
   * it is set and not what is on it (hsm.md §13b).
   */
  'export.destinations': {
    type: 'text',
    scope: 'deployment',
    writersOnly: true,
    group: 'export',
    label: 'Control-room export destinations',
    description:
      'One per line: a name (lower case, digits, dashes), the directory HSM copies into — a control-room share mounted into HSM, under its storage mount — and the channels that may export there, separated by commas. Example: mcr-a /storage/export/mcr-a ch12,ch13. Export profiles name a destination; empty: nothing may be exported.',
    maxLength: 8000,
    pattern: DESTINATIONS_PATTERN,
  },
  /**
   * EP-31.7: how many files one HSM replica copies to control rooms at once. DEPLOYMENT scope: the
   * network and the shares are the platform's. Read at every tick.
   */
  'export.concurrency': {
    type: 'int',
    scope: 'deployment',
    group: 'export',
    label: 'Files sent to control rooms at once',
    description:
      'How many files each HSM replica copies to a control-room destination at the same time, over all channels. More finish sooner only while the storage and the share can keep up.',
    min: 1,
    max: 16,
    default: 4,
  },
  /**
   * EP-36.1: how many restores one HSM replica runs at once. DEPLOYMENT scope — the storage they
   * read from is the platform's. Read at every tick, so a change applies without a restart.
   */
  'restore.concurrency': {
    type: 'int',
    scope: 'deployment',
    group: 'restore',
    label: 'Restores at once',
    description:
      'How many files each HSM replica brings back online at the same time. More finish sooner only while the near-line and offline storage can feed them; a tape library with one drive wants 1.',
    min: 1,
    max: 16,
    default: 2,
  },
  /**
   * EP-36.5: the integrity sweep (sweep.ts). DEPLOYMENT scope, all three: the storage is the
   * platform's. Read before each copy is checked: a change applies from the next one.
   */
  'sweep.cron': {
    type: 'cron',
    scope: 'deployment',
    group: 'sweep',
    label: 'When integrity sweeps start',
    description:
      'Five cron fields, in UTC: minute, hour, day of month, month, day of week. A sweep goes on until every copy that was due when it started has been read; the next start is not missed, it adds what has become due since.',
    default: '0 3 * * *',
  },
  'sweep.everyDays': {
    type: 'int',
    scope: 'deployment',
    group: 'sweep',
    label: 'Days between two checks of a copy',
    description:
      'A sweep reads the copies that were last checked, or written, at least this many days before it started. 0 turns sweeps off: a file that rots in storage is then noticed only when it is used.',
    min: 0,
    max: 3650,
    default: 30,
  },
  'sweep.throughputMBps': {
    type: 'int',
    scope: 'deployment',
    group: 'sweep',
    label: 'Sweep speed (MB/s)',
    description:
      'The most a sweep reads per second, over all storage together. It shares the network and the disks with work that people wait for: keep it well under what the slowest storage can give.',
    min: 10,
    max: 5000,
    default: 200,
  },
});

export const hsmSettingsAdmin = new SettingsAdmin(hsmSettings, { service: 'hsm' });

export const HSM_SETTINGS_AREA = 'hsm';
