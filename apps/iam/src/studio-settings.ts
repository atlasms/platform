// EP-30.5 — the `studio` settings area, served by IAM (decided 2026-12-05: IAM owns
// UserPreferences, iam.md §3). EP-33.2's machinery: the descriptors live here, beside the code that
// checks them; the value lives in IAM's `settings` table; a write commits the row, its
// `audit.recorded` and its `config.changed` together.
//
// The area is OPEN to read: every value in it is presentation a person needs before they can use
// Studio at all, so it asks no `config:read` (@atlas/settings `openRead`). Writing is the
// machinery's: a channel's brand needs `config:admin` in that channel, the platform's an unscoped
// one.

import { buildEnvelope, subjectFor, validatePayload, type Envelope } from '@atlas/contracts';
import { StaleSetting } from '@atlas/data';
import type { OutboxRecord } from '@atlas/messaging';
import { defineSettings, type SettingValue } from '@atlas/reference';
import {
  SettingsAdmin,
  type SettingsCaller,
  type SettingView,
  type SettingsView,
  type SettingWrite,
} from '@atlas/settings';
import { Conflict, NotFound, ValidationError } from '@atlas/service-kit';
import { PLATFORM, type AdminCaller } from './admin.ts';
import type { IamService } from './service.ts';
import type { IamStore } from './store.ts';

export const STUDIO_AREA = 'studio';

const HEX = '^#[0-9a-fA-F]{6}$';
/** A language tag (BCP 47) that begins with a language: `fa`, `pt-BR`, `zh-Hant`. Not `English`. */
const LANGUAGE_TAG = '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$';

/** The backgrounds a brand accent is read against — Studio's palettes (styles.scss). */
export const PALETTE_BACKGROUNDS = { light: '#ffffff', dark: '#1f1f1f' } as const;

/** WCAG 2.1's minimum for body text: an accent is used as link and label text, not only fill. */
export const MIN_CONTRAST = 4.5;

export const studioSettings = defineSettings(STUDIO_AREA, {
  /**
   * EP-30.6 — the palette a person sees (FR-UI-10). `user` scope: each person's own, and the
   * platform or a channel may set the default the person has not overridden. `system` follows the
   * OS's light/dark. The four palettes are the design kit's — VS Code's Light and Dark Modern and
   * its two High Contrast themes (#763) — and high contrast keeps them whatever the channel's brand.
   */
  'theme.mode': {
    type: 'oneOf',
    scope: 'user',
    group: 'theme',
    label: 'Theme',
    description:
      "Follow the system's light or dark, or always light, dark, dark high contrast or light high contrast.",
    default: 'system',
    options: [
      { value: 'system', label: 'Follow the system' },
      { value: 'light', label: 'Light' },
      { value: 'dark', label: 'Dark' },
      { value: 'high-contrast', label: 'Dark high contrast' },
      { value: 'high-contrast-light', label: 'Light high contrast' },
    ],
  },
  /**
   * The channel's accent in the LIGHT palette — the primary button, the active tab's line, the focus
   * ring, links. Unset: Studio's own. It must read as text on the light background; Studio writes
   * on it in whichever of white or near-black contrasts more.
   */
  'brand.accentLight': {
    type: 'string',
    scope: 'channel',
    group: 'brand',
    label: 'Accent colour (light theme)',
    description: `A #rrggbb colour with at least ${MIN_CONTRAST}:1 contrast against white. Empty: Studio's own.`,
    pattern: HEX,
  },
  /** The same in the DARK palette, legible against its background. */
  'brand.accentDark': {
    type: 'string',
    scope: 'channel',
    group: 'brand',
    label: 'Accent colour (dark theme)',
    description: `A #rrggbb colour with at least ${MIN_CONTRAST}:1 contrast against the dark background (${PALETTE_BACKGROUNDS.dark}). Empty: Studio's own.`,
    pattern: HEX,
  },
  /**
   * EP-45.11 — the language the channel's own text is written in: titles, descriptions, scripts,
   * comments. Studio puts it on that text (`lang`), so a screen reader pronounces it (WCAG 3.1.2).
   * What says its own language — an asset or its category in MAM, a wire story — is nearer and wins.
   * Here because everyone signed in needs it before the first title is shown, and this area is the
   * one they may all read. Unset: the text carries no language, as before.
   */
  'content.language': {
    type: 'string',
    scope: 'channel',
    group: 'content',
    label: 'Language of titles and descriptions',
    description:
      'A language tag (BCP 47), e.g. fa, en or pt-BR: what a screen reader pronounces the channel’s own text in. An asset or a category can say otherwise. Empty: not stated.',
    pattern: LANGUAGE_TAG,
    maxLength: 35,
  },
});

/** WCAG relative luminance of a `#rrggbb` colour. */
function luminance(hex: string): number {
  const channel = (i: number): number => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG contrast ratio between two `#rrggbb` colours, 1–21. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Why a brand value cannot be used — or `undefined`. The descriptor checks the shape; this checks
 * the one thing a pattern cannot: that the colour is legible where Studio puts it. A brand that
 * makes the product unreadable is refused at the door, not discovered by the people using it.
 */
export function brandProblem(key: string, value: SettingValue): string | undefined {
  if (typeof value !== 'string' || !new RegExp(HEX).test(value)) return undefined;
  const against =
    key === 'brand.accentLight'
      ? PALETTE_BACKGROUNDS.light
      : key === 'brand.accentDark'
        ? PALETTE_BACKGROUNDS.dark
        : undefined;
  if (against === undefined) return undefined;
  const ratio = contrastRatio(value, against);
  return ratio < MIN_CONTRAST
    ? `${value} has ${ratio.toFixed(2)}:1 contrast against ${against}; at least ${MIN_CONTRAST}:1 is needed`
    : undefined;
}

export interface StudioSettingsOptions {
  service: IamService;
  store: IamStore;
  now?: () => number;
  traceHeaders?: () => Record<string, string> | undefined;
}

/** `GET/PUT/DELETE /settings/studio`. */
export class StudioSettings {
  readonly admin = new SettingsAdmin(studioSettings, { service: 'iam', openRead: true });
  private readonly service: IamService;
  private readonly store: IamStore;
  private readonly now: () => number;
  private readonly traceHeaders: () => Record<string, string> | undefined;

  constructor(options: StudioSettingsOptions) {
    this.service = options.service;
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.traceHeaders = options.traceHeaders ?? (() => undefined);
  }

  /** Every setting, resolved for the caller's channel and the caller, with the rows behind it. */
  async view(caller: AdminCaller): Promise<SettingsView> {
    const who = await this.callerOf(caller);
    const [rows, configVersion] = await Promise.all([
      this.store.settings(STUDIO_AREA, { channelId: who.channelId, userId: who.userId }),
      this.store.configVersion(STUDIO_AREA),
    ]);
    return this.admin.view(who, rows, configVersion);
  }

  async put(
    caller: AdminCaller,
    key: string,
    input: Record<string, unknown>,
    version: number | undefined,
  ): Promise<SettingView> {
    const who = await this.callerOf(caller);
    if (typeof input['level'] !== 'string') throw new ValidationError('level is required');
    if (input['scopeId'] !== undefined && typeof input['scopeId'] !== 'string') {
      throw new ValidationError('scopeId must be a string');
    }
    if (!('value' in input)) throw new ValidationError('value is required');
    const scope = this.admin.scopeOf(who, input['level'], input['scopeId'] as string | undefined);
    this.requireChannel(who, scope.level);
    const value = input['value'] as SettingValue;
    const existing = await this.store.setting(STUDIO_AREA, key, scope.level, scope.scopeId);
    const write = this.admin.planSet(
      who,
      key,
      scope,
      value,
      existing,
      version,
      new Date(this.now()),
    );
    // After planSet: the descriptor's own checks (and the permission) answer first.
    const problem = brandProblem(key, value);
    if (problem) {
      throw new ValidationError(`${STUDIO_AREA}.${key} is not valid`, {
        problems: [{ key: `${STUDIO_AREA}.${key}`, message: problem }],
      });
    }
    await this.commit(caller, write);
    return this.one(caller, key);
  }

  async reset(
    caller: AdminCaller,
    key: string,
    level: string,
    version: number | undefined,
  ): Promise<SettingView> {
    const who = await this.callerOf(caller);
    const scope = this.admin.scopeOf(who, level);
    this.requireChannel(who, scope.level);
    const existing = await this.store.setting(STUDIO_AREA, key, scope.level, scope.scopeId);
    const write = this.admin.planReset(who, key, scope, existing, version, new Date(this.now()));
    if (write) await this.commit(caller, write);
    return this.one(caller, key);
  }

  // --- internals ---------------------------------------------------------------------------------

  /**
   * The settings caller: a platform principal (no channel) resolves against the platform's values
   * alone — `''` matches no channel row.
   */
  private async callerOf(caller: AdminCaller): Promise<SettingsCaller> {
    return {
      userId: caller.userId,
      channelId: caller.channelId ?? '',
      policy: await this.service.effectivePolicy(caller.userId),
    };
  }

  /** A channel value is written FOR a channel; a session that has none cannot name one. */
  private requireChannel(who: SettingsCaller, level: string): void {
    if (level !== 'deployment' && who.channelId === '') {
      throw new ValidationError(`a ${level} value needs a channel; this session has none`);
    }
  }

  private async commit(caller: AdminCaller, write: SettingWrite): Promise<void> {
    const channelId = write.row.channelId ?? PLATFORM;
    try {
      await this.store.transaction(async (tx) => {
        const configVersion = await tx.putSetting(write.row, write.ifVersion);
        await tx.enqueue(this.record(caller, channelId, 'audit.recorded', write.audit));
        await tx.enqueue(
          this.record(caller, channelId, 'config.changed', write.changed(configVersion)),
        );
      });
    } catch (err) {
      // Another write reached this level between the read and the commit.
      if (err instanceof StaleSetting) throw new Conflict(err.message);
      throw err;
    }
  }

  private async one(caller: AdminCaller, key: string): Promise<SettingView> {
    const found = (await this.view(caller)).settings.find((v) => v.key === key);
    if (!found) throw new NotFound(`no setting "${key}" in ${STUDIO_AREA}`);
    return found;
  }

  private record(caller: AdminCaller, channelId: string, type: string, payload: object) {
    const check = validatePayload(type, payload);
    if (!check.valid) {
      throw new ValidationError(
        `${type} payload does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const envelope: Envelope = buildEnvelope({
      type,
      channelId,
      payload: payload as Record<string, unknown>,
      actor: { kind: 'user', id: caller.userId },
      ...(caller.correlationId !== undefined ? { correlationId: caller.correlationId } : {}),
    });
    const headers = this.traceHeaders();
    const record: OutboxRecord = {
      id: envelope.messageId,
      message: {
        id: envelope.messageId,
        subject: subjectFor(channelId, type),
        body: envelope,
        ...(headers !== undefined ? { headers } : {}),
      },
    };
    return record;
  }
}
