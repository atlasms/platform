import { DOCUMENT } from '@angular/common';
import { effect, inject, Injectable, Injector, signal } from '@angular/core';
import type { Subscription } from 'rxjs';
import { brandCss, brandOf, type Brand } from './brand.ts';
import { SessionStore } from './session.store.ts';
import { SettingsService } from './settings.service.ts';

/** The `<style>` the brand is written into — one, replaced on every change. */
export const BRAND_STYLE_ID = 'atlas-brand';

/**
 * The channel's look (EP-30.5): its brand accents, from IAM's `studio` settings area, laid over
 * Studio's palettes as tokens. Read when the session starts and again whenever the channel
 * changes (EP-30.4), so a channel's brand never shows in another's; dropped on sign-out. Started
 * once, by the workbench.
 *
 * A failed read keeps Studio's own palette — a brand is decoration, never a reason to fail.
 */
@Injectable({ providedIn: 'root' })
export class ThemeStore {
  private readonly settings = inject(SettingsService);
  private readonly session = inject(SessionStore);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);

  private readonly _brand = signal<Brand>({});
  /** The brand applied now — `{}` is Studio's own. */
  readonly brand = this._brand.asReadonly();

  private channelId: string | null = null;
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
        if (channelId !== null) this.load();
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
        const value = (key: string) => view.settings.find((s) => s.key === key)?.resolved.value;
        this.apply(
          brandOf({
            accentLight: value('brand.accentLight'),
            accentDark: value('brand.accentDark'),
          }),
        );
      },
      error: () => undefined, // Studio's own palette stands.
    });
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
