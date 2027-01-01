import { DOCUMENT } from '@angular/common';
import { effect, inject, Injectable, Injector, signal } from '@angular/core';
import type { Subscription } from 'rxjs';
import { brandCss, brandOf, type Brand } from './brand.ts';
import { ContentLanguage } from './content-language.ts';
import { SessionStore } from './session.store.ts';
import { SettingsService } from './settings.service.ts';

/** The `<style>` the brand is written into — one, replaced on every change. */
export const BRAND_STYLE_ID = 'atlas-brand';

/** The palettes a person may choose (EP-30.6) — `theme.mode`'s options in IAM's `studio` area. */
export const THEME_MODES = [
  'system',
  'light',
  'dark',
  'high-contrast',
  'high-contrast-light',
] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

const modeOf = (value: unknown): ThemeMode =>
  (THEME_MODES as readonly unknown[]).includes(value) ? (value as ThemeMode) : 'system';

/**
 * Studio's look, from IAM's `studio` settings area: the channel's brand accents (EP-30.5), laid
 * over the palettes as tokens, and the person's palette (EP-30.6), the root's `data-theme`. Read
 * when the session starts and again whenever the channel changes (EP-30.4), so a channel's brand
 * never shows in another's; both dropped on sign-out. Started once, by the workbench.
 *
 * The same answer carries the language the channel writes in (EP-45.11); {@link ContentLanguage}
 * keeps it.
 *
 * A failed read keeps what is shown — a look is never a reason to fail.
 */
@Injectable({ providedIn: 'root' })
export class ThemeStore {
  private readonly settings = inject(SettingsService);
  private readonly session = inject(SessionStore);
  private readonly content = inject(ContentLanguage);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);

  private readonly _brand = signal<Brand>({});
  /** The brand applied now — `{}` is Studio's own. */
  readonly brand = this._brand.asReadonly();
  private readonly _mode = signal<ThemeMode>('system');
  /** The person's palette, as applied. */
  readonly mode = this._mode.asReadonly();

  private channelId: string | null = null;
  /** The person's own row's version — the compare-and-set token for their next choice. */
  private userVersion: number | undefined;
  private inFlight: Subscription | undefined;
  private started = false;

  start(): void {
    if (this.started) return;
    this.started = true;
    effect(
      () => {
        const channelId = this.session.isAuthenticated() ? this.session.channelId() : null;
        if (channelId === this.channelId) return;
        this.channelId = channelId;
        this.apply({});
        this.content.reset();
        if (channelId === null) {
          // Signed out: the next person starts from the system's palette, not this one's.
          this.applyMode('system');
          this.userVersion = undefined;
          return;
        }
        this.load();
      },
      { injector: this.injector },
    );
  }

  /** Re-read the area — after an administrator changes the brand, say. The newest answer wins. */
  load(): void {
    const channelId = this.channelId;
    if (channelId === null) return;
    this.inFlight?.unsubscribe();
    this.inFlight = this.settings.list('studio').subscribe({
      next: (view) => {
        if (this.channelId !== channelId) return; // the channel moved while it was in flight
        const setting = (key: string) => view.settings.find((s) => s.key === key);
        this.apply(
          brandOf({
            accentLight: setting('brand.accentLight')?.resolved.value,
            accentDark: setting('brand.accentDark')?.resolved.value,
          }),
        );
        this.content.setChannel(setting('content.language')?.resolved.value);
        const mode = setting('theme.mode');
        this.applyMode(modeOf(mode?.resolved.value));
        this.userVersion = mode?.levels.user?.version;
      },
      error: () => undefined, // What is shown stands.
    });
  }

  /**
   * The person chooses a palette: shown at once, then saved as their own `theme.mode` — the same
   * in every channel and on every device they sign in from. A refusal puts back what was there; a
   * 409 (another tab chose since) re-reads, so the newest choice is the one shown.
   */
  setMode(mode: ThemeMode): Promise<void> {
    if (this.channelId === null || mode === this._mode()) return Promise.resolve();
    const previous = this._mode();
    this.applyMode(mode);
    return new Promise((resolve) => {
      this.settings
        .put('studio', 'theme.mode', { level: 'user', value: mode }, this.userVersion)
        .subscribe({
          next: (view) => {
            this.userVersion = view.levels.user?.version;
            resolve();
          },
          error: (err: { status?: number }) => {
            if (err.status === 409) this.load();
            else this.applyMode(previous);
            resolve();
          },
        });
    });
  }

  private applyMode(mode: ThemeMode): void {
    this._mode.set(mode);
    const root = this.document.documentElement;
    // `system` is no attribute at all: styles.scss follows `prefers-color-scheme` without one.
    if (mode === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', mode);
  }

  private apply(brand: Brand): void {
    this._brand.set(brand);
    const css = brandCss(brand);
    let style = this.document.getElementById(BRAND_STYLE_ID);
    if (css === '') {
      style?.remove();
      return;
    }
    if (!style) {
      style = this.document.createElement('style');
      style.id = BRAND_STYLE_ID;
      // Last in <head>: equal specificity to the palettes', so the later rule is the brand's.
      this.document.head.appendChild(style);
    }
    style.textContent = css;
  }
}
