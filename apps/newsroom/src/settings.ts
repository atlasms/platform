// Newsroom's Tier-3 settings (EP-33.2's machinery): declared here, beside the code that reads them;
// only the value is stored, in the `settings` table.

import { StaleSetting } from '@atlas/data';
import { defineSettings, type SettingValue } from '@atlas/reference';
import {
  SettingsAdmin,
  type SettingsView,
  type SettingView,
  type SettingWrite,
} from '@atlas/settings';
import { Conflict, NotFound, ValidationError } from '@atlas/service-kit';
import type { Caller } from './caller.ts';
import type { NewsroomStore } from './store.ts';
import type { Writer } from './writer.ts';

export const NEWSROOM_SETTINGS_AREA = 'newsroom';

const admin = new SettingsAdmin(
  defineSettings(NEWSROOM_SETTINGS_AREA, {
    /** §6.4: what turns a script's words into seconds. It differs by language and by presenter. */
    readingSpeed: {
      type: 'int',
      scope: 'channel',
      group: 'script',
      label: 'Reading speed',
      description:
        'How many words a presenter reads in a minute. Every script is timed by it, and a change re-times them all at once.',
      min: 60,
      max: 400,
      default: 180,
    },
  }),
);

export class NewsroomSettings {
  private readonly store: NewsroomStore;
  private readonly writer: Writer;
  private readonly now: () => Date;

  constructor(options: { store: NewsroomStore; writer: Writer; now: () => Date }) {
    this.store = options.store;
    this.writer = options.writer;
    this.now = options.now;
  }

  /** Words a minute, for this channel. */
  async readingSpeed(channelId: string): Promise<number> {
    const rows = await this.store.settings({ channelId });
    return Number(admin.resolve('readingSpeed', rows, { channel: channelId }).value);
  }

  async view(caller: Caller): Promise<SettingsView> {
    admin.authorizeRead(caller);
    const [rows, configVersion] = await Promise.all([
      this.store.settings({ channelId: caller.channelId, userId: caller.userId }),
      this.store.configVersion(),
    ]);
    return admin.view(caller, rows, configVersion);
  }

  async put(
    caller: Caller,
    key: string,
    input: Record<string, unknown>,
    version: number | undefined,
  ): Promise<SettingView> {
    const { level, scopeId, value } = input;
    if (typeof level !== 'string') throw new ValidationError('level is required');
    if (scopeId !== undefined && typeof scopeId !== 'string') {
      throw new ValidationError('scopeId must be a string');
    }
    if (value === undefined) throw new ValidationError('value is required');
    const scope = admin.scopeOf(caller, level, scopeId);
    const existing = await this.store.setting(key, scope.level, scope.scopeId);
    await this.commit(
      caller,
      admin.planSet(caller, key, scope, value as SettingValue, existing, version, this.now()),
    );
    return await this.one(caller, key);
  }

  /** One level back to what it inherits. */
  async reset(
    caller: Caller,
    key: string,
    level: string,
    version: number | undefined,
  ): Promise<SettingView> {
    const scope = admin.scopeOf(caller, level);
    const existing = await this.store.setting(key, scope.level, scope.scopeId);
    const write = admin.planReset(caller, key, scope, existing, version, this.now());
    if (write) await this.commit(caller, write);
    return await this.one(caller, key);
  }

  private async commit(caller: Caller, write: SettingWrite): Promise<void> {
    try {
      await this.store.transaction(async (tx) => {
        const configVersion = await tx.putSetting(write.row, write.ifVersion);
        await tx.enqueue(this.writer.record(caller, 'audit.recorded', write.audit));
        await tx.enqueue(
          this.writer.record(caller, 'config.changed', write.changed(configVersion)),
        );
      });
    } catch (err) {
      if (err instanceof StaleSetting) throw new Conflict(err.message);
      throw err;
    }
  }

  private async one(caller: Caller, key: string): Promise<SettingView> {
    const setting = (await this.view(caller)).settings.find((s) => s.key === key);
    if (setting === undefined) throw new NotFound(`no setting "${key}" in newsroom`);
    return setting;
  }
}
