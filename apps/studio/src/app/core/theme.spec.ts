// EP-30.5/30.6 — a channel's brand as tokens, and the person's palette.
//
// EP-30.5 — a channel's brand as tokens: only a `#rrggbb` is a colour, the foreground on an accent
// is whichever of white or near-black reads better, each palette is branded only where the channel
// said so, and the store follows the session's channel — read on sign-in, re-read on a switch,
// dropped on sign-out, and a failed read leaves Studio's own palette.

import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { brandCss, brandOf, contrastRatio, foregroundOn } from './brand.ts';
import type { SettingsView, SettingView, SettingWriteInput } from './generated/mam.types.ts';
import { SessionStore } from './session.store.ts';
import { SettingsService } from './settings.service.ts';
import { BRAND_STYLE_ID, ThemeStore } from './theme.store.ts';
import { ContentLanguage } from './content-language.ts';

describe('brand tokens', () => {
  it('reads only an exact #rrggbb as a colour — nothing else reaches a stylesheet', () => {
    expect(brandOf({ accentLight: '#7A1FA2', accentDark: null })).toEqual({
      accentLight: '#7a1fa2',
    });
    expect(brandOf({ accentLight: 'red; } body { display: none', accentDark: '#fff' })).toEqual({});
  });

  it('writes on an accent in whichever foreground contrasts more', () => {
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(foregroundOn('#0b5fa5')).toBe('#ffffff');
    expect(foregroundOn('#ffd400')).toBe('#1f1f1f');
  });

  it('brands each palette where its own selectors apply, and only the palettes named', () => {
    expect(brandCss({})).toBe('');
    const light = brandCss({ accentLight: '#7a1fa2' });
    expect(light).toContain(':root { --color-accent: #7a1fa2;');
    expect(light).toContain('--color-fg-on-accent: #ffffff;');
    expect(light).not.toContain("data-theme='dark'");
    const both = brandCss({ accentLight: '#7a1fa2', accentDark: '#ffd400' });
    // Following the OS is no `data-theme` at all; both high-contrast palettes carry one.
    expect(both).toContain('@media (prefers-color-scheme: dark) { :root:not([data-theme]) {');
    expect(both, 'high contrast is never branded').not.toContain('high-contrast');
    expect(both).toContain(":root[data-theme='dark'] { --color-accent: #ffd400;");
    // What VS Code derives from the accent: the primary button's hover, a step darker.
    expect(both).toContain('--color-button-bg-hover: color-mix(in srgb, #ffd400 92%, black);');
  });
});

class FakeSettings {
  readonly lists: Subject<SettingsView>[] = [];
  readonly puts: {
    key: string;
    input: SettingWriteInput;
    version?: number;
    result: Subject<SettingView>;
  }[] = [];
  list(area: string) {
    expect(area).toBe('studio');
    const s = new Subject<SettingsView>();
    this.lists.push(s);
    return s;
  }
  put(area: string, key: string, input: SettingWriteInput, version?: number) {
    expect(area).toBe('studio');
    const result = new Subject<SettingView>();
    this.puts.push({ key, input, ...(version !== undefined ? { version } : {}), result });
    return result;
  }
}

const modeSetting = (value: string, version?: number): SettingView => ({
  key: 'theme.mode',
  descriptor: { key: 'theme.mode', area: 'studio', type: 'oneOf', scope: 'user' },
  resolved: { value, origin: version ? 'user' : 'default', overridable: true },
  levels: version ? { user: { set: true, value, version, updatedBy: 'u1', updatedAt: 'x' } } : {},
  writable: ['user'],
});

const view = (accentLight: string | null): SettingsView => ({
  area: 'studio',
  configVersion: 1,
  settings: [
    {
      key: 'brand.accentLight',
      descriptor: { key: 'brand.accentLight', area: 'studio', type: 'string', scope: 'channel' },
      resolved: {
        value: accentLight,
        origin: accentLight ? 'channel' : 'default',
        overridable: true,
      },
      levels: {},
      writable: [],
    },
  ],
});

const styleText = () => document.getElementById(BRAND_STYLE_ID)?.textContent ?? null;

describe('ThemeStore', () => {
  afterEach(() => {
    document.getElementById(BRAND_STYLE_ID)?.remove();
    document.documentElement.removeAttribute('data-theme');
  });

  function setup() {
    TestBed.resetTestingModule();
    const settings = new FakeSettings();
    TestBed.configureTestingModule({
      providers: [{ provide: SettingsService, useValue: settings }],
    });
    const session = TestBed.inject(SessionStore);
    session.signOut();
    const store = TestBed.inject(ThemeStore);
    store.start();
    const signIn = (channelId: string) =>
      session.signIn({
        userId: 'u1',
        channelId,
        policy: { subjectId: 'u1', permVersion: 1, rules: [] },
      });
    return { settings, session, store, signIn };
  }

  it('applies the channel brand on sign-in, re-reads on a channel change, drops it on sign-out', () => {
    const t = setup();
    TestBed.tick();
    expect(t.settings.lists).toHaveLength(0);

    t.signIn('ch12');
    TestBed.tick();
    t.settings.lists[0]!.next(view('#7a1fa2'));
    expect(t.store.brand()).toEqual({ accentLight: '#7a1fa2' });
    expect(styleText()).toContain('--color-accent: #7a1fa2');

    // Another channel: its own brand — ch12's is gone before ch99's answer lands.
    t.signIn('ch99');
    TestBed.tick();
    expect(styleText()).toBeNull();
    t.settings.lists[0]!.next(view('#0b5fa5')); // ch12's late answer is not ch99's brand
    expect(styleText()).toBeNull();
    t.settings.lists[1]!.next(view(null));
    expect(t.store.brand()).toEqual({});

    t.session.signOut();
    TestBed.tick();
    expect(styleText()).toBeNull();
  });

  it('the same answer says which language the channel writes in; another channel, or nobody, drops it (EP-45.11)', () => {
    const t = setup();
    const content = TestBed.inject(ContentLanguage);
    const language = (value: string | null): SettingsView => ({
      ...view(null),
      settings: [
        {
          key: 'content.language',
          descriptor: {
            key: 'content.language',
            area: 'studio',
            type: 'string',
            scope: 'channel',
          },
          resolved: { value, origin: value ? 'channel' : 'default', overridable: true },
          levels: {},
          writable: [],
        },
      ],
    });
    t.signIn('ch12');
    TestBed.tick();
    expect(content.channel()).toBeNull();
    t.settings.lists[0]!.next(language('fa'));
    expect(content.channel()).toBe('fa');

    t.signIn('ch99');
    TestBed.tick();
    expect(content.channel(), 'before ch99 answers').toBeNull();
    t.settings.lists[1]!.next(language('ar'));
    expect(content.channel()).toBe('ar');
    t.session.signOut();
    TestBed.tick();
    expect(content.channel()).toBeNull();
  });

  it("a failed read keeps Studio's own palette", () => {
    const t = setup();
    t.signIn('ch12');
    TestBed.tick();
    t.settings.lists[0]!.error({ status: 503 });
    expect(t.store.brand()).toEqual({});
    expect(styleText()).toBeNull();
  });

  const theme = () => document.documentElement.getAttribute('data-theme');

  it("EP-30.6: applies the person's palette as read, and drops it on sign-out", () => {
    const t = setup();
    t.signIn('ch12');
    TestBed.tick();
    t.settings.lists[0]!.next({ ...view(null), settings: [modeSetting('high-contrast', 3)] });
    expect(t.store.mode()).toBe('high-contrast');
    expect(theme()).toBe('high-contrast');

    t.session.signOut();
    TestBed.tick();
    expect(theme(), 'the next person starts from the system').toBeNull();
  });

  it('#763: Light High Contrast is a palette of its own; an option Studio does not know is the system', () => {
    const t = setup();
    t.signIn('ch12');
    TestBed.tick();
    t.settings.lists[0]!.next({ ...view(null), settings: [modeSetting('high-contrast-light', 3)] });
    expect(theme()).toBe('high-contrast-light');

    t.store.load();
    t.settings.lists[1]!.next({ ...view(null), settings: [modeSetting('sepia', 4)] });
    expect(t.store.mode()).toBe('system');
    expect(theme()).toBeNull();
  });

  it('EP-30.6: a choice shows at once, is saved against its version, and a refusal puts it back', async () => {
    const t = setup();
    t.signIn('ch12');
    TestBed.tick();
    t.settings.lists[0]!.next({ ...view(null), settings: [modeSetting('dark', 2)] });

    const saving = t.store.setMode('light');
    expect(theme()).toBe('light');
    expect(t.settings.puts[0]).toMatchObject({
      key: 'theme.mode',
      input: { level: 'user', value: 'light' },
      version: 2,
    });
    t.settings.puts[0]!.result.next(modeSetting('light', 3));
    await saving;

    // The next choice names the version the last one made.
    const refused = t.store.setMode('high-contrast');
    expect(t.settings.puts[1]!.version).toBe(3);
    t.settings.puts[1]!.result.error({ status: 503 });
    await refused;
    expect(theme()).toBe('light');

    // Another tab chose meanwhile: re-read, and show the newest.
    const stale = t.store.setMode('dark');
    t.settings.puts[2]!.result.error({ status: 409 });
    await stale;
    t.settings.lists[1]!.next({ ...view(null), settings: [modeSetting('high-contrast', 4)] });
    expect(theme()).toBe('high-contrast');
  });

  it('EP-30.6: `system` is no attribute — the OS decides', () => {
    const t = setup();
    t.signIn('ch12');
    TestBed.tick();
    t.settings.lists[0]!.next({ ...view(null), settings: [modeSetting('system')] });
    expect(theme()).toBeNull();
    expect(t.store.mode()).toBe('system');
  });
});
