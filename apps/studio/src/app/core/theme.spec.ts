// EP-30.5 — a channel's brand as tokens: only a `#rrggbb` is a colour, the foreground on an accent
// is whichever of white or near-black reads better, each palette is branded only where the channel
// said so, and the store follows the session's channel — read on sign-in, re-read on a switch,
// dropped on sign-out, and a failed read leaves Studio's own palette.

import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { brandCss, brandOf, contrastRatio, foregroundOn } from './brand.ts';
import type { SettingsView } from './generated/mam.types.ts';
import { SessionStore } from './session.store.ts';
import { SettingsService } from './settings.service.ts';
import { BRAND_STYLE_ID, ThemeStore } from './theme.store.ts';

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
    expect(both).toContain("@media (prefers-color-scheme: dark) { :root:not([data-theme='light'])");
    expect(both).toContain(":root[data-theme='dark'] { --color-accent: #ffd400;");
    expect(both).toContain('color-mix(in srgb, #ffd400 25%, #1f1f1f)');
  });
});

class FakeSettings {
  readonly lists: Subject<SettingsView>[] = [];
  list(area: string) {
    expect(area).toBe('studio');
    const s = new Subject<SettingsView>();
    this.lists.push(s);
    return s;
  }
}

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
  afterEach(() => document.getElementById(BRAND_STYLE_ID)?.remove());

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

  it("a failed read keeps Studio's own palette", () => {
    const t = setup();
    t.signIn('ch12');
    TestBed.tick();
    t.settings.lists[0]!.error({ status: 503 });
    expect(t.store.brand()).toEqual({});
    expect(styleText()).toBeNull();
  });
});
