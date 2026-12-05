import { computed, effect, inject, Injectable, Injector, signal, untracked } from '@angular/core';
import type { Subscription } from 'rxjs';
import { ApiClient } from '../core/api-client.ts';
import type { Workspace } from '../core/generated/iam.types.ts';
import { IamOperations as ops } from '../core/generated/iam.operations.ts';
import { SessionStore } from '../core/session.store.ts';
import { emptyLayout } from './editor.model.ts';
import { EditorStore } from './editor.store.ts';
import { DEFAULT_SIDE_BAR, fromDoc, toDoc, type WorkspaceDoc } from './workspace.ts';

/** How long the workbench must be still before it is saved — a burst of tab changes is one save. */
export const SAVE_DELAY_MS = 1_000;

/**
 * Where the workspace lived before EP-30.7 — removed, NOT imported: a browser is often a shared
 * control-room workstation, and the layout in it is whoever used it last, not who signs in now.
 */
export const LEGACY_STORAGE_KEY = 'atlas.studio.workspace.v1';

/**
 * The person's workspace, kept server-side per channel (EP-30.7, FR-UI-3; decided 2026-12-05):
 * open tabs and editor groups (the `EditorStore`), the side bar's panel and width (held here). Read
 * when a session starts and whenever the channel changes (EP-30.4); written back once the workbench
 * has been still for `SAVE_DELAY_MS`, compare-and-set on its version. Started once, by the
 * workbench.
 *
 * Three rules keep it honest:
 * - NOTHING is saved before the read lands — an empty workbench saved first would overwrite the
 *   person's real one.
 * - A save that is waiting when the session or channel changes is DROPPED, never sent: the token
 *   has already moved, so it would land in the new channel's workspace.
 * - A 409 means another tab of the same person saved; the latest action wins, so it is re-sent
 *   once against the version the 409 names.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceStore {
  private readonly api = inject(ApiClient);
  private readonly session = inject(SessionStore);
  private readonly editors = inject(EditorStore);
  private readonly injector = inject(Injector);

  /** The side bar's open panel — part of the workspace; the workbench reads and sets it. */
  readonly panelId = signal<string | null>(null);
  /** The side bar's width in px — likewise. */
  readonly sideBarWidth = signal(DEFAULT_SIDE_BAR);

  private readonly _loadedKey = signal<string | null>(null);
  /**
   * Whose workspace has been read — `<userId>@<channelId>` — once the read has landed (or failed);
   * `null` while it is being read. The workbench opens the dashboard into an empty one.
   */
  readonly loadedKey = this._loadedKey.asReadonly();
  private readonly loaded = computed(() => this._loadedKey() !== null);
  /** The read failed: what is on screen is not the person's workspace, so nothing is saved. */
  private unreadable = false;

  /** `<userId>@<channelId>` — whose workspace the copy on screen is. */
  private key: string | null = null;
  private version = 0;
  /** What the server holds, as JSON — a save of the same document is not sent. */
  private lastSaved: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reading: Subscription | undefined;
  private started = false;

  start(): void {
    if (this.started) return;
    this.started = true;
    effect(
      () => {
        const key = this.session.isAuthenticated()
          ? `${this.session.userId()}@${this.session.channelId() ?? ''}`
          : null;
        untracked(() => this.follow(key));
      },
      { injector: this.injector },
    );
    effect(
      () => {
        // Read every part of the document, so any change schedules a save.
        this.editors.layout();
        this.panelId();
        this.sideBarWidth();
        untracked(() => this.schedule());
      },
      { injector: this.injector },
    );
  }

  /** Save now rather than after the pause — before signing out, while the token is still good. */
  flush(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.save(true);
  }

  private follow(key: string | null): void {
    if (key === this.key) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.reading?.unsubscribe();
    this.key = key;
    this.version = 0;
    this.lastSaved = null;
    this.unreadable = false;
    this._loadedKey.set(null);
    // Another person's or another channel's tabs never show — not while this one is read, and not
    // after sign-out.
    this.apply(null);
    if (key === null) return;
    this.dropLegacy();
    this.reading = this.api
      .call(ops.getMyWorkspace, {})
      .as<Workspace>()
      .subscribe({
        next: (saved) => {
          if (this.key !== key) return;
          this.version = saved.version;
          const doc = fromDoc(saved.layout);
          if (doc) this.apply(doc);
          if (saved.layout !== null) this.lastSaved = JSON.stringify(saved.layout);
          this._loadedKey.set(key);
          this.schedule();
        },
        // Unreadable: work on with what is on screen, and save nothing over what may be there.
        error: () => {
          if (this.key !== key) return;
          this.unreadable = true;
          this._loadedKey.set(key);
        },
      });
  }

  private apply(doc: WorkspaceDoc | null): void {
    this.editors.replace(doc?.editors ?? emptyLayout());
    this.panelId.set(doc?.sideBar.panelId ?? null);
    this.sideBarWidth.set(doc?.sideBar.width ?? DEFAULT_SIDE_BAR);
  }

  private dropLegacy(): void {
    try {
      globalThis.localStorage?.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // Storage unavailable: there is nothing to drop.
    }
  }

  private schedule(): void {
    if (!this.loaded() || this.unreadable) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.save(true);
    }, SAVE_DELAY_MS);
  }

  private save(retry: boolean): void {
    const key = this.key;
    if (key === null || !this.loaded() || this.unreadable) return;
    const doc = toDoc(this.editors.layout(), {
      panelId: this.panelId(),
      width: this.sideBarWidth(),
    });
    const json = JSON.stringify(doc);
    if (json === this.lastSaved) return;
    this.api
      .call(ops.putMyWorkspace, { query: { version: this.version }, body: { layout: doc } })
      .as<Workspace>()
      .subscribe({
        next: (saved) => {
          if (this.key !== key) return;
          this.version = saved.version;
          this.lastSaved = json;
        },
        error: (err: { status?: number; error?: { details?: { version?: unknown } } }) => {
          if (this.key !== key) return;
          const current = err.error?.details?.version;
          if (err.status === 409 && retry && typeof current === 'number') {
            this.version = current;
            this.save(false);
          }
          // Anything else: the next change tries again.
        },
      });
  }
}
