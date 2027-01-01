import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  type ElementRef,
  inject,
  Injector,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { Router, RouterLink, RouterOutlet } from '@angular/router';
import { AuthService } from '../core/auth.service.ts';
import { switchableChannels } from '../core/channels.ts';
import { PermissionService } from '../core/permission.service.ts';
import { ErrorReferenceStore } from '../core/error-reference.ts';
import { Refusals } from '../core/refusals.ts';
import { SessionStore } from '../core/session.store.ts';
import { LivePause } from '../core/live-pause.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { THEME_MODES, ThemeStore, type ThemeMode } from '../core/theme.store.ts';
import { Viewport } from '../core/viewport.ts';
import { WorkflowCatalogStore } from '../core/workflow-catalog.store.ts';
import { Announcer } from '../core/announcer.ts';
import { isLocale, LOCALES, LocaleService } from '../core/locale.service.ts';
import { EditorArea } from './editor-area.ts';
import { tabTitle } from './editor.model.ts';
import { EditorStore } from './editor.store.ts';
import { PANELS, type PanelDefinition } from './panels.ts';
import { TransferTray } from './transfer-tray.ts';
import { MAX_SIDE_BAR, MIN_SIDE_BAR } from './workspace.ts';
import { WorkspaceStore } from './workspace.store.ts';
import { Num, When } from '../core/format.pipes.ts';

/**
 * The workbench frame — Activity Bar, Primary Side Bar, Editor Area, Status Bar
 * ([studio-frontend.md §1.1](../../../../../docs/architecture/studio-frontend.md)).
 *
 * The routed panel renders in the **side bar**, not the editor area: the activity bar switches
 * which panel's views are shown, while the editor area is tabbed and holds whatever the user
 * opened from them. That separation is the whole point of the workbench model.
 *
 * The frame exists only for a session: it is the component of the guarded parent route in
 * app.routes.ts, so a signed-out caller never sees it — the sign-in screen is full-screen, not a
 * side-bar panel.
 */
@Component({
  selector: 'atlas-workbench',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(window:beforeunload)': 'onBeforeUnload($event)' },
  imports: [Num, When, RouterLink, RouterOutlet, EditorArea, TransferTray],
  template: `
    <div
      class="workbench"
      [class.narrow]="narrow()"
      [class.side-open]="sideOver()"
      [style.--side-bar-width.px]="sideBarWidth()"
    >
      <nav
        #activity
        class="activity-bar"
        [attr.aria-label]="locale.t('workbench.activityBar.panels')"
      >
        @for (panel of visiblePanels(); track panel.id) {
          <a
            class="activity-item"
            [class.disabled]="!panel.available"
            [class.active]="panel.id === activePanelId()"
            [routerLink]="panel.available ? panel.route : null"
            [attr.aria-disabled]="!panel.available"
            [attr.aria-current]="panel.id === activePanelId() ? 'page' : null"
            [attr.aria-expanded]="
              narrow() && panel.available ? panel.id === activePanelId() && sideOver() : null
            "
            [title]="panelTitle(panel)"
            (click)="choosePanel(panel)"
          >
            <span class="codicon {{ panel.icon }}" aria-hidden="true"></span>
            <span class="sr-only">{{ locale.t(panel.titleKey) }}</span>
          </a>
        } @empty {
          <p class="empty" title="No panel matches your permissions">
            <span class="codicon codicon-circle-slash" aria-hidden="true"></span>
          </p>
        }
      </nav>

      <aside
        #side
        class="side-bar"
        [attr.tabindex]="narrow() ? -1 : null"
        [attr.aria-label]="locale.t('workbench.sideBar.label')"
        (keydown.escape)="leaveSide($event)"
      >
        <!-- Keyed by the channel (EP-30.4): a switch re-creates the panel, so every list and tree
             it loaded is read again in the new channel rather than shown from the old one. -->
        @for (channel of [session.channelId()]; track channel) {
          <router-outlet />
        }
      </aside>

      <!-- Drag to resize. Keyboard-operable too: a mouse-only divider is unusable for anyone
           navigating by keyboard, and the workbench is meant to reach WCAG 2.1 AA. -->
      <div
        class="resizer"
        role="separator"
        aria-orientation="vertical"
        [attr.aria-label]="locale.t('workbench.sideBar.resize')"
        tabindex="0"
        [attr.aria-valuenow]="sideBarWidth()"
        [attr.aria-valuemin]="minWidth"
        [attr.aria-valuemax]="maxWidth"
        (pointerdown)="startResize($event)"
        (keydown)="onResizeKey($event)"
      ></div>

      <!-- In a narrow window the side bar lies over the editor: reaching for the editor, by a press
           or by Tab, puts it away, so the focus is never on something covered (EP-45.9). -->
      <main class="editor-area" (pointerdown)="sideOpen.set(false)" (focusin)="sideOpen.set(false)">
        <atlas-editor-area />
      </main>

      <!-- What finished without moving focus — a save, a publish (EP-45.4, core/announcer.ts). It is
           always in the page: a live region speaks a change to its text, not its arrival. -->
      <div class="sr-only" role="status" aria-atomic="true">{{ announcer.message() }}</div>

      <!-- Bottom corner, over the frame (studio-frontend.md §1.1): uploads outlive the panel that
           started them, so their progress lives here, not in Ingest. -->
      <atlas-transfer-tray />

      <!-- The workbench is only routed with a session (app.routes.ts), so the status bar has a
           user to name; the signals stay optional only because the spec builds the frame bare.
           VS Code's status bar (statusbarpart.css): the surface's own colours, and the one item
           that says where you are — here the channel, as VS Code's remote indicator — in the accent. -->
      <footer class="status-bar">
        <!-- The current channel (EP-30.4; studio-frontend §3a): a picker where IAM would grant
             another, else the channel as text. -->
        @if (channels(); as options) {
          <label class="status-item accent channel">
            <span class="codicon codicon-broadcast" aria-hidden="true"></span>
            <span>{{ locale.t('workbench.statusBar.channel') }}</span>
            <select
              [value]="session.channelId() ?? ''"
              [disabled]="switching()"
              (change)="switchTo($any($event.target), $any($event.target).value)"
            >
              @for (c of options; track c) {
                <option [value]="c" [selected]="c === session.channelId()">{{ c }}</option>
              }
            </select>
          </label>
        } @else {
          <span class="status-item accent channel">
            <span class="codicon codicon-broadcast" aria-hidden="true"></span>
            <span
              >{{ locale.t('workbench.statusBar.channel') }} {{ session.channelId() ?? '—' }}</span
            >
          </span>
        }
        <!-- In a narrow window an item's words (.words) are left to its icon, its tooltip and a
             screen reader, so that the bar takes two rows at most (EP-45.9). -->
        <span class="status-item" [title]="session.userId() ?? ''">
          <span class="codicon codicon-account" aria-hidden="true"></span>
          <span class="words">{{ session.userId() ?? '—' }}</span>
        </span>
        @if (channelError(); as message) {
          <span class="status-item error channel-error" role="alert">{{ message }}</span>
        }
        @if (session.isAuthenticated()) {
          <!-- Live updates, the polling fallback while the socket is down (NFR-AVAIL-7), or the
               person's own pause (EP-45.10), which says since when: a screen held still looks like
               one where nothing happens. -->
          <span
            class="status-item live"
            [class.warning]="ws.degraded() || pause.on()"
            [class.degraded]="ws.degraded()"
            [class.paused]="pause.on()"
            [title]="liveTitle()"
          >
            <span
              class="codicon"
              [class.codicon-pulse]="!ws.degraded() && !pause.on()"
              [class.codicon-sync]="ws.degraded() && !pause.on()"
              [class.codicon-debug-pause]="pause.on()"
              aria-hidden="true"
            ></span>
            @if (pause.since(); as since) {
              <span
                >{{ locale.t('workbench.statusBar.pausedSince') }} {{ since | when: 'time' }}</span
              >
            } @else {
              <span [class.words]="!ws.degraded()">{{
                locale.t(ws.degraded() ? 'workbench.statusBar.polling' : 'workbench.statusBar.live')
              }}</span>
            }
          </span>
          <button
            type="button"
            class="status-item link pause"
            [attr.aria-label]="pauseLabel()"
            [title]="pauseLabel()"
            (click)="togglePause()"
          >
            <span
              class="codicon"
              [class.codicon-debug-pause]="!pause.on()"
              [class.codicon-debug-start]="pause.on()"
              aria-hidden="true"
            ></span>
          </button>
        }
        <!-- The last refused or failed request's reference (EP-21.5): the string a bug report
             needs, the one that finds the request in every service's logs. Click copies it. -->
        @if (errors.last(); as ref) {
          <button
            type="button"
            class="status-item error link ref"
            [title]="locale.t('workbench.statusBar.copyRef')"
            (click)="copyRef(ref.correlationId)"
          >
            <span class="codicon codicon-error" aria-hidden="true"></span>
            {{
              locale.t(copied() ? 'workbench.statusBar.refCopied' : 'workbench.statusBar.errorRef')
            }}
            <span class="ltr">{{ ref.status }} · {{ ref.correlationId }}</span>
          </button>
          <!-- What the service said, where Studio has no translation of it (EP-45.12). -->
          @if (ref.words) {
            <span class="status-item error said" lang="en" dir="ltr">{{ ref.words }}</span>
          }
          <button
            type="button"
            class="status-item error link"
            [attr.aria-label]="locale.t('workbench.statusBar.dismissRef')"
            (click)="errors.clear()"
          >
            <span class="codicon codicon-close" aria-hidden="true"></span>
          </button>
        }
        @if (editors.hasUnsavedChanges()) {
          <span class="status-item" [title]="locale.t('workbench.statusBar.unsavedChanges')">
            <span class="codicon codicon-circle-filled" aria-hidden="true"></span>
            <span class="words">{{ locale.t('workbench.statusBar.unsavedChanges') }}</span>
          </span>
        }
        <span class="spacer"></span>
        <span class="status-item panels"
          >{{ visiblePanels().length | num }}
          {{ locale.t('workbench.statusBar.panelsVisible') }}</span
        >
        @if (session.isAuthenticated()) {
          <label class="status-item">
            <span class="codicon codicon-color-mode" aria-hidden="true"></span>
            <select
              [value]="theme.mode()"
              (change)="onThemeChange($event)"
              [attr.aria-label]="locale.t('workbench.theme.label')"
            >
              @for (m of themeModes; track m) {
                <option [value]="m" [selected]="theme.mode() === m">
                  {{ locale.t('workbench.theme.' + m) }}
                </option>
              }
            </select>
          </label>
        }
        <label class="status-item">
          <span class="codicon codicon-globe" aria-hidden="true"></span>
          <select
            [value]="locale.locale()"
            (change)="onLocaleChange($event)"
            [disabled]="locale.loading()"
            [attr.aria-label]="locale.t('workbench.language')"
          >
            @for (l of locales; track l.code) {
              <option [value]="l.code" [attr.lang]="l.code" [selected]="locale.locale() === l.code">
                {{ l.name }}
              </option>
            }
          </select>
        </label>
        @if (session.isAuthenticated()) {
          <button
            type="button"
            class="status-item link"
            [title]="locale.t('auth.signOut')"
            (click)="signOut()"
          >
            <span class="codicon codicon-sign-out flip" aria-hidden="true"></span>
            <span class="words">{{ locale.t('auth.signOut') }}</span>
          </button>
        }
      </footer>
    </div>
  `,
  styleUrl: './workbench.scss',
})
export class Workbench {
  protected readonly session = inject(SessionStore);
  protected readonly editors = inject(EditorStore);
  protected readonly locale = inject(LocaleService);
  private readonly doc = inject(DOCUMENT);
  protected readonly announcer = inject(Announcer);
  protected readonly locales = LOCALES;
  private readonly permissions = inject(PermissionService);
  private readonly auth = inject(AuthService);
  protected readonly ws = inject(WebSocketService);
  protected readonly pause = inject(LivePause);
  protected readonly pauseLabel = computed(() =>
    this.locale.t(this.pause.on() ? 'workbench.statusBar.resume' : 'workbench.statusBar.pause'),
  );
  protected readonly liveTitle = computed(() => {
    if (this.pause.on()) return this.locale.t('workbench.statusBar.pausedHint');
    const error = this.ws.lastError();
    // The socket's own words are for whoever reads them: English, and about patterns and frames.
    if (error) {
      return this.refusals.spoken() ? error : this.locale.t('workbench.statusBar.liveRefused');
    }
    return this.ws.degraded() ? '' : this.locale.t('workbench.statusBar.live');
  });

  protected togglePause(): void {
    if (this.pause.on()) this.pause.resume();
    else this.pause.pause();
    this.announcer.say(
      this.locale.t(
        this.pause.on() ? 'workbench.statusBar.pausedHint' : 'workbench.statusBar.resumed',
      ),
    );
  }

  /**
   * Every signed-in user's copy of the active workflows (EP-22.11): started here, the frame every
   * signed-in view lives in; it loads on sign-in and follows `workflow.changed` from then on.
   */
  private readonly workflowCatalog = inject(WorkflowCatalogStore);
  private readonly startCatalog = this.workflowCatalog.start();
  /** The channel's brand (EP-30.5) and the person's palette (EP-30.6). */
  protected readonly theme = inject(ThemeStore);
  private readonly startTheme = this.theme.start();
  protected readonly themeModes = THEME_MODES;
  protected readonly errors = inject(ErrorReferenceStore);
  private readonly refusals = inject(Refusals);
  protected readonly copied = signal(false);
  private readonly router = inject(Router);

  /**
   * Copy the reference for a report. The clipboard can refuse (no permission, an insecure origin);
   * the reference is still on screen to be read off, so a refusal is not an error worth showing.
   */
  protected async copyRef(correlationId: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(correlationId);
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 2_000);
    } catch {
      // Left on screen to be read off.
    }
  }

  /** The channels to offer: more than one, else none — a single channel is just shown. */
  protected readonly channels = computed(() => {
    const policy = this.session.policy();
    if (!policy) return null;
    const options = switchableChannels(this.session.homeChannelId(), policy.rules);
    const current = this.session.channelId();
    const all = options && current && !options.includes(current) ? [...options, current] : options;
    return all && all.length > 1 ? all : null;
  });
  protected readonly switching = signal(false);
  protected readonly channelError = signal<string | null>(null);

  /**
   * Move to another channel (EP-30.4). Refused while a tab has unsaved changes — the tabs belong to
   * the channel being left, and closing them would discard the work. Otherwise the old channel's
   * workspace is saved, IAM issues the new token, every tab closes (its resource is the old
   * channel's) and the new channel's workspace is read (EP-30.7); the panel is re-created and the
   * live connection re-opened under the new token.
   */
  protected async switchTo(select: HTMLSelectElement, channelId: string): Promise<void> {
    const current = this.session.channelId();
    if (channelId === current) return;
    this.channelError.set(null);
    if (this.editors.hasUnsavedChanges()) {
      select.value = current ?? '';
      this.channelError.set(this.locale.t('workbench.statusBar.channelUnsaved'));
      return;
    }
    this.switching.set(true);
    // EP-30.7: the channel being left keeps its workspace — its waiting save goes out now, under
    // the token it belongs to. After the switch, WorkspaceStore reads the new channel's.
    this.workspace.flush();
    try {
      await this.auth.switchChannel(channelId);
      this.editors.reset();
      this.ws.disconnect();
      this.ws.connect();
    } catch (err) {
      select.value = this.session.channelId() ?? '';
      this.channelError.set(
        (err as { error?: { detail?: string; message?: string } }).error?.detail ??
          (err as { error?: { message?: string } }).error?.message ??
          this.locale.t('workbench.statusBar.channelRefused'),
      );
    } finally {
      this.switching.set(false);
    }
  }

  /**
   * Closing or reloading the browser tab with unsaved changes in an editor tab asks first (#795):
   * the browser's own "Leave site?" question. Browsers show their own words, never the page's.
   */
  protected onBeforeUnload(event: BeforeUnloadEvent): void {
    if (!this.editors.hasUnsavedChanges()) return;
    event.preventDefault();
    // Older Chromium asks only when returnValue is set too.
    event.returnValue = '';
  }

  protected async signOut(): Promise<void> {
    // Signing out closes every tab: unsaved changes in any of them are asked about first (#795).
    if (
      this.editors.hasUnsavedChanges() &&
      !window.confirm(this.locale.t('workbench.signOutUnsaved'))
    )
      return;
    // The last second of changes goes out under the token it belongs to, before that token does.
    this.workspace.flush();
    await this.auth.signOut();
    // Navigate explicitly rather than relying on the guard: the guard only runs on the NEXT
    // navigation, so without this the workbench would sit there rendering a session that is gone.
    // Leaving the shell's routes unmounts the whole frame; /signin is full-screen.
    await this.router.navigateByUrl('/signin');
  }

  protected readonly allPanels = PANELS;
  /**
   * The person's workspace, server-side per channel (EP-30.7): the editor groups (EditorStore) and
   * the side bar's panel and width, which live in it so they are saved and restored with it.
   */
  private readonly workspace = inject(WorkspaceStore);
  private readonly startWorkspace = this.workspace.start();
  protected readonly activePanelId = this.workspace.panelId;
  protected readonly sideBarWidth = this.workspace.sideBarWidth;
  protected readonly minWidth = MIN_SIDE_BAR;
  protected readonly maxWidth = MAX_SIDE_BAR;

  /**
   * Connect/disconnect the websocket when the session becomes authenticated/unauthenticated.
   *
   * The websocket carries live events (asset.created, asset.updated, schedule.updated, etc.)
   * and respects the same permissions as the API — the server re-checks eligibility per message.
   */
  /**
   * The window's title names the tab in hand (WCAG 2.4.2): a window list, a browser's tabs and a
   * screen reader tell several open Studios apart by it. Signed out, it is Studio's name again.
   */
  private readonly titleEffect = effect(() => {
    const app = this.locale.t('app.title');
    const tab = this.editors.activeTab();
    this.doc.title = tab ? `${tabTitle(tab, (key) => this.locale.t(key))} — ${app}` : app;
  });
  private readonly resetTitle = inject(DestroyRef).onDestroy(() => {
    this.doc.title = this.locale.t('app.title');
  });

  private readonly wsEffect = effect(() => {
    if (this.session.isAuthenticated()) {
      this.ws.connect();
    } else {
      this.ws.disconnect();
      untracked(() => this.pause.clear());
    }
  });

  /**
   * The dashboard is the default landing view (studio-frontend.md §3) — an EDITOR TAB, not a
   * side-bar panel: the widgets need the editor area's width, and "default" means it is open
   * when the workspace has nothing, not that it occupies the navigation column. A restored
   * workspace is left exactly as the user left it.
   */
  // Once per workspace READ (EP-30.7: a session, or a channel after a switch) and only into an empty
  // one — an effect re-run must not resurrect the tab the user just closed, and opening it before
  // the read lands would open it into a workspace about to be replaced.
  private dashboardFor: string | null = null;
  private readonly dashboardEffect = effect(() => {
    const loaded = this.workspace.loadedKey();
    if (loaded !== null && loaded !== this.dashboardFor && this.editors.isEmpty()) {
      this.dashboardFor = loaded;
      this.editors.open({
        type: 'dashboard',
        resourceId: 'dashboard',
        title: this.locale.t('dashboard.title'),
        icon: 'codicon-dashboard',
        preserveFocus: false,
      });
    }
  });

  /**
   * Panels the user may see.
   *
   * A `computed` over the policy signal, so a permission revoked mid-session removes the icon
   * immediately rather than at next login.
   */
  protected readonly visiblePanels = computed<readonly PanelDefinition[]>(() => {
    this.session.policy(); // establish the dependency; the check reads it internally
    return PANELS.filter(
      (panel) => panel.permission === null || this.permissions.canAny(panel.permission),
    );
  });

  /*
   * The narrow workbench (EP-45.9, WCAG 1.4.10): the side bar has no column of its own. A panel's
   * icon brings it over the editor and takes the focus there; the same icon again, Escape, a press
   * or Tab into the editor, or opening something puts it away. Closed is where it starts: what the
   * person was reading is the editor's.
   */
  protected readonly narrow = inject(Viewport).narrow;
  protected readonly sideOpen = signal(false);
  /** The side bar is over the editor now. In a wide window it never is: it stands beside it. */
  protected readonly sideOver = computed(() => this.narrow() && this.sideOpen());
  private readonly side = viewChild<ElementRef<HTMLElement>>('side');
  private readonly activity = viewChild<ElementRef<HTMLElement>>('activity');
  private readonly injector = inject(Injector);

  /** A window narrowed while the person is in the side bar keeps it open under them. */
  private readonly narrowed = effect(() => {
    if (this.narrow()) untracked(() => this.sideOpen.set(this.inSide()));
  });

  /** What was opened from the side bar is uncovered, and has the focus its row had. */
  private readonly uncover = effect(() => {
    this.editors.opened();
    untracked(() => {
      if (!this.sideOver()) return;
      const follow = this.inSide();
      this.sideOpen.set(false);
      if (follow) this.afterRender(() => this.activeTabElement()?.focus());
    });
  });

  protected choosePanel(panel: PanelDefinition): void {
    if (!panel.available) return;
    const again = panel.id === this.activePanelId() && this.sideOver();
    this.activePanelId.set(panel.id);
    if (!this.narrow()) return;
    this.sideOpen.set(!again);
    if (!again) this.afterRender(() => this.side()?.nativeElement.focus());
  }

  /** Escape in the side bar over the editor: back to the icon that brought it. */
  protected leaveSide(event: Event): void {
    if (!this.sideOver() || event.defaultPrevented) return;
    this.sideOpen.set(false);
    this.activity()?.nativeElement.querySelector<HTMLElement>('[aria-current]')?.focus();
  }

  private inSide(): boolean {
    return this.side()?.nativeElement.contains(this.doc.activeElement) ?? false;
  }

  private activeTabElement(): HTMLElement | null {
    const tab = this.editors.activeTab();
    return tab ? this.doc.getElementById('tab-' + tab.id) : null;
  }

  private afterRender(then: () => void): void {
    afterNextRender({ read: then }, { injector: this.injector });
  }

  /** The icon's tooltip: the translated name, and for an unbuilt panel, why it does nothing. */
  protected panelTitle(panel: PanelDefinition): string {
    const name = this.locale.t(panel.titleKey);
    return panel.available ? name : `${name} — ${this.locale.t('workbench.panels.notBuilt')}`;
  }

  /**
   * +1 in LTR, −1 in RTL.
   *
   * The workbench is a CSS grid, and grid tracks are laid out along the INLINE axis — so under
   * `dir="rtl"` the activity bar and side bar sit on the right and the divider's "grow" direction
   * is leftwards. Without this, EP-11.6's Arabic mode has a side bar that shrinks when you drag it
   * open, and ArrowRight narrows the panel it is pointing away from.
   */
  private get inlineSign(): 1 | -1 {
    return this.locale.direction() === 'rtl' ? -1 : 1;
  }

  protected startResize(event: PointerEvent): void {
    event.preventDefault();
    const target = event.target as HTMLElement;
    const startX = event.clientX;
    const startWidth = this.shownWidth();
    const sign = this.inlineSign;

    // Pointer capture keeps the drag alive when the cursor outruns the 4px divider — without it
    // a fast drag simply stops.
    target.setPointerCapture(event.pointerId);

    const move = (e: PointerEvent): void => this.setWidth(startWidth + sign * (e.clientX - startX));
    const up = (): void => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
  }

  protected onResizeKey(event: KeyboardEvent): void {
    const step = (event.shiftKey ? 50 : 10) * this.inlineSign;
    // The keys stay PHYSICAL — ArrowRight moves the divider right on screen — because that is what
    // a separator's arrow keys mean to a screen-reader user in either direction. Which side of the
    // divider that grows is what flips.
    if (event.key === 'ArrowLeft') this.setWidth(this.shownWidth() - step);
    else if (event.key === 'ArrowRight') this.setWidth(this.shownWidth() + step);
    else return;
    event.preventDefault();
  }

  /**
   * The side bar as drawn: its stored width, capped at 40% of the window (workbench.scss, EP-45.7).
   * A drag or a key starts from here, or nothing would move until it passed the cap.
   */
  private shownWidth(): number {
    const window = this.doc.defaultView;
    return window ? Math.min(this.sideBarWidth(), window.innerWidth * 0.4) : this.sideBarWidth();
  }

  private setWidth(width: number): void {
    this.sideBarWidth.set(Math.max(MIN_SIDE_BAR, Math.min(MAX_SIDE_BAR, Math.round(width))));
  }

  /** EP-30.6: the person's palette — shown at once, saved as their own. */
  protected onThemeChange(event: Event): void {
    void this.theme.setMode((event.target as HTMLSelectElement).value as ThemeMode);
  }

  protected onLocaleChange(event: Event): void {
    const select = event.target as HTMLSelectElement;
    if (isLocale(select.value)) {
      // `void`: the switch is already reflected by `locale.loading()` on the control, so there is
      // nothing to await here — but an unmarked floating promise reads like a forgotten one.
      void this.locale.setLocale(select.value);
    }
  }
}
