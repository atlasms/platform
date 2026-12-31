// Scheduling's Tier-3 settings (EP-33.2's machinery): declared here, beside the code that reads
// them; only the value is stored, in the `settings` table.

import { defineSettings } from '@atlas/reference';
import { SettingsAdmin } from '@atlas/settings';

export const schedulingSettings = defineSettings('scheduling', {
  /**
   * EP-31.7: the picture format of the channel's playout, which a playlist states. No default: a
   * list in the wrong format plays wrongly, so nothing is sent to air until someone says.
   */
  'playout.tvFormat': {
    type: 'string',
    scope: 'channel',
    group: 'playout',
    label: "The playout's picture format",
    description:
      "Width x height, aspect ratio and rate, as the playout names its own: 1920x1080 16:9 25i. The rates that can be written are 25i, 25p and 50p. Until it is set, the channel's schedules cannot be sent to air.",
    maxLength: 40,
    pattern: '^[1-9]\\d{2,3}x[1-9]\\d{2,3} [1-9]\\d?:[1-9]\\d? (25i|25p|50p)$',
  },
  /** EP-31.7: how many output channels the playlist's audio mapping has. */
  'playout.audioOutputs': {
    type: 'int',
    scope: 'channel',
    group: 'playout',
    label: "The playout's audio channels",
    description:
      "How many audio output channels the playout has. A playlist maps every file's tracks onto them, one to one.",
    min: 1,
    max: 32,
    default: 8,
  },
});

export const schedulingSettingsAdmin = new SettingsAdmin(schedulingSettings, {
  service: 'scheduling',
});

export const SCHEDULING_SETTINGS_AREA = 'scheduling';
