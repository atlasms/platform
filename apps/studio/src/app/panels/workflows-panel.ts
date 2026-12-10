import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
  type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { merge } from 'rxjs';
import { filter } from 'rxjs/operators';
import type { WorkflowSummary } from '../core/generated/bms.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { CategoriesService } from '../core/categories.service.ts';
import { categoryLabel } from '../core/category-tree.ts';
import type { Category } from '../core/generated/mam.types.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { WorkflowsService } from '../core/workflows.service.ts';
import { newDraft } from '../editors/workflow-graph.ts';
import { EditorStore } from '../workbench/editor.store.ts';

/** One construct BMS refused in an imported file (bms.yaml `ImportFailureDetails`). */
interface Refused {
  elementId?: string;
  elementType: string;
  reason?: string;
}

/** Saves text as a file the browser downloads. Replaced in tests, which have no object URLs. */
export function downloadText(filename: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** A file name from a workflow's name: what a person would call the file, safe on every OS. */
export function fileNameOf(name: string): string {
  // Control characters and the ones a file system reserves become spaces, then dashes.
  const base = [...name.normalize('NFKC')]
    .map((c) => (c.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(c) ? ' ' : c))
    .join('')
    .trim()
    .replace(/\s+/g, '-');
  return `${base || 'workflow'}.bpmn`;
}

/**
 * The Workflows panel (EP-23.8; bms.md, DSL §11): the channel's workflows, and BPMN 2.0 in and
 * out. BMS does the converting — a file is sent as it is and comes back as a new workflow's
 * draft, or refused with every construct outside the subset named; an export is the open draft,
 * else the latest published version, with its layout. The canvas that edits a workflow is EP-23.4.
 *
 * Import is offered to `workflow:admin` (UX only — BMS enforces it); every reader may export.
 */
@Component({
  selector: 'atlas-workflows-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.workflows') }}</h2>

    @if (canAdmin()) {
      <form class="create" (submit)="create($event)">
        <input
          name="name"
          [attr.aria-label]="locale.t('workflowsPanel.newName')"
          [placeholder]="locale.t('workflowsPanel.newName')"
          [value]="newName()"
          (input)="newName.set($any($event.target).value)"
        />
        <button type="submit" [disabled]="busy() || newName().trim() === ''">
          {{ locale.t('workflowsPanel.create') }}
        </button>
      </form>
      <label class="import">
        <input
          type="file"
          class="visually-hidden"
          accept=".bpmn,.xml,application/xml,text/xml"
          [disabled]="busy()"
          (change)="pick($event)"
        />
        <span class="button">{{ locale.t('workflowsPanel.import') }}</span>
      </label>
    }

    @if (notice()) {
      <p class="notice" role="status">{{ notice() }}</p>
    }
    @if (error()) {
      <div class="error" role="alert">
        <p>{{ error() }}</p>
        @if (refused().length > 0) {
          <ul class="refused">
            @for (r of refused(); track $index) {
              <li>
                <code>{{ r.elementType }}</code>
                @if (r.elementId) {
                  “{{ r.elementId }}”
                }
                @if (r.reason) {
                  — {{ r.reason }}
                }
              </li>
            }
          </ul>
        }
      </div>
    }

    @if (loaded() && items().length === 0) {
      <p class="muted">{{ locale.t('workflowsPanel.none') }}</p>
    }
    <ul class="items">
      @for (w of items(); track w.id) {
        <li>
          <button type="button" class="title" (click)="open(w)">{{ w.name }}</button>
          <span class="meta">
            {{ locale.t('workflowsPanel.state.' + w.state) }}
            @if (w.latestVersion > 0) {
              · v{{ w.latestVersion }}
            }
            @if (w.draftVersion !== undefined) {
              · {{ locale.t('workflowsPanel.draft') }} v{{ w.draftVersion }}
            }
            <!-- EP-34.8: where it applies — channel-wide unless scoped. -->
            · {{ scopeOf(w) }}
          </span>
          <span class="row-actions">
            <button
              type="button"
              class="link"
              [disabled]="busy()"
              [attr.aria-label]="locale.t('workflowsPanel.export') + ' ' + w.name"
              (click)="export(w)"
            >
              {{ locale.t('workflowsPanel.export') }}
            </button>
            @if (canAdmin()) {
              <button
                type="button"
                class="link"
                [disabled]="busy()"
                [attr.aria-label]="locale.t('workflowsPanel.duplicate') + ' ' + w.name"
                (click)="duplicate(w)"
              >
                {{ locale.t('workflowsPanel.duplicate') }}
              </button>
            }
          </span>
        </li>
      }
    </ul>
    @if (nextCursor()) {
      <button type="button" class="more" (click)="more()">
        {{ locale.t('workflowsPanel.more') }}
      </button>
    }
  `,
  styles: `
    .panel-title {
      margin: 0 0 var(--space-2);
      font-size: 0.75rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--color-fg-muted);
    }
    .import {
      display: inline-block;
      margin-block-end: var(--space-2);
      cursor: pointer;
    }
    .button,
    button {
      padding: var(--space-1) var(--space-2);
      color: inherit;
      background: var(--color-bg-hover);
      border: 1px solid transparent;
      border-radius: var(--radius-md);
      font: inherit;
      cursor: pointer;
    }
    .import:focus-within .button {
      outline: 2px solid var(--color-accent);
    }
    .items {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    /* One column: the name, what it is, then its actions. A grid put every button — the name too —
       in column 2, row 1, so the names and Export lay under Duplicate and could not be clicked. */
    .items li {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 2px;
      padding: var(--space-1) 0;
      border-block-end: 1px solid var(--color-border);
    }
    .row-actions {
      display: flex;
      gap: var(--space-2);
    }
    .row-actions button.link {
      padding: 0;
      background: none;
      color: var(--color-accent);
      font-size: 0.75rem;
    }
    .row-actions button.link:disabled {
      opacity: 0.5;
      cursor: default;
    }
    .create {
      display: flex;
      gap: var(--space-1);
      margin-block-end: var(--space-2);
    }
    .create input {
      flex: 1;
      min-inline-size: 0;
      padding: var(--space-1) var(--space-2);
      color: inherit;
      background: var(--color-bg-hover);
      border: 1px solid transparent;
      border-radius: var(--radius-md);
      font: inherit;
    }
    .items .title {
      padding: 0;
      background: none;
      text-align: start;
      color: var(--color-fg);
      font-weight: 600;
    }
    .title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .meta {
      color: var(--color-fg-muted);
      font-size: 0.75rem;
    }
    .more {
      margin-block-start: var(--space-2);
    }
    .muted {
      color: var(--color-fg-muted);
    }
    .notice {
      color: var(--color-success);
    }
    .error {
      color: var(--color-danger);
    }
    .refused {
      margin: 0;
      padding-inline-start: var(--space-3);
    }
    .visually-hidden {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
  `,
})
export class WorkflowsPanel implements OnInit {
  private readonly api = inject(WorkflowsService);
  private readonly categoriesApi = inject(CategoriesService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  private readonly editors = inject(EditorStore);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly locale = inject(LocaleService);

  /** Where an export goes — the browser's download, unless a test says otherwise. */
  download: (filename: string, text: string, type: string) => void = downloadText;

  protected readonly items = signal<WorkflowSummary[]>([]);
  protected readonly nextCursor = signal<string | undefined>(undefined);
  protected readonly loaded = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly refused = signal<Refused[]>([]);
  protected readonly notice = signal<string | null>(null);
  protected readonly newName = signal('');
  /** EP-34.8: the channel's categories, to name a flow's scope; unreadable leaves the ids. */
  private readonly categories = signal<ReadonlyMap<string, Category>>(new Map());

  /** A flow's scope, as a reader says it: category and media type, or the channel. */
  protected scopeOf(w: WorkflowSummary): string {
    const parts: string[] = [];
    const category = w.scope?.categoryId;
    if (category) {
      const c = this.categories().get(category);
      parts.push(c ? categoryLabel(c, this.locale.locale()) : category);
    }
    if (w.scope?.mediaType) parts.push(w.scope.mediaType);
    return parts.length > 0 ? parts.join(' · ') : this.locale.t('workflowsPanel.channelWide');
  }

  /** UX only — BMS enforces `workflow:admin` on an import. */
  protected readonly canAdmin = computed(() => {
    this.session.policy(); // the dependency; the check reads it internally
    return this.permissions.can('workflow:admin');
  });

  ngOnInit(): void {
    this.refresh();
    this.categoriesApi.list().subscribe({
      next: (all) => this.categories.set(new Map(all.map((c) => [c.id, c]))),
      error: () => undefined,
    });
    // The catalog store holds the subscription to `workflow.changed` (EP-22.11); the panel only
    // listens. A resync means something may have been missed.
    // …and a draft saved here (a name changed, say), which BMS does not announce.
    merge(
      this.ws.events$.pipe(filter(({ subject }) => subject.endsWith('.workflow.changed'))),
      this.ws.resync$,
      this.api.written$,
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.refresh());
  }

  /** Newest first: a workflow just made, or imported, is on the first page — not behind "More". */
  protected refresh(): void {
    this.api.list({ limit: 50, order: 'desc' }).subscribe({
      next: (page) => {
        this.items.set(page.items);
        this.nextCursor.set(page.nextCursor);
        this.loaded.set(true);
      },
      error: () => this.error.set(this.locale.t('workflowsPanel.loadError')),
    });
  }

  protected more(): void {
    const after = this.nextCursor();
    if (!after) return;
    this.api.list({ after, limit: 50, order: 'desc' }).subscribe({
      next: (page) => {
        this.items.update((all) => [...all, ...page.items]);
        this.nextCursor.set(page.nextCursor);
      },
      error: () => this.error.set(this.locale.t('workflowsPanel.loadError')),
    });
  }

  protected async pick(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // the same file may be chosen again after a fix
    if (!file) return;
    this.import(await file.text());
  }

  /** The file as it is, to BMS; a new draft is listed first, a refusal names what was refused. */
  import(xml: string): void {
    this.busy.set(true);
    this.error.set(null);
    this.refused.set([]);
    this.notice.set(null);
    this.api.importBpmn(xml).subscribe({
      next: (w) => {
        this.busy.set(false);
        this.notice.set(`${this.locale.t('workflowsPanel.imported')} “${w.name}”`);
        this.refresh();
      },
      error: (err: unknown) => {
        this.busy.set(false);
        const details = detailsOf(err);
        if (details?.code === 'UNSUPPORTED_BPMN') {
          this.error.set(this.locale.t('workflowsPanel.unsupported'));
          this.refused.set(details.unsupported);
        } else if (details?.code === 'MALFORMED_XML') {
          this.error.set(this.locale.t('workflowsPanel.malformed'));
        } else this.error.set(reasonOf(err) ?? this.locale.t('workflowsPanel.importError'));
      },
    });
  }

  /** The workflow in the designer (EP-23.4) — one tab per workflow. */
  protected open(w: { id: string; name: string }): void {
    this.editors.open({ type: 'workflow', resourceId: w.id, title: w.name, icon: '⇄' });
  }

  /** A new workflow: a draft holding a start and nothing else, opened in the designer. */
  protected create(event: Event): void {
    event.preventDefault();
    const name = this.newName().trim();
    if (name === '' || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    this.refused.set([]);
    this.api.create(newDraft(name, this.locale.t('workflowEditor.kind.start'))).subscribe({
      next: (w) => {
        this.busy.set(false);
        this.newName.set('');
        this.refresh();
        this.open(w);
      },
      error: (err: unknown) => {
        this.busy.set(false);
        this.error.set(reasonOf(err) ?? this.locale.t('workflowsPanel.createError'));
      },
    });
  }

  /** A copy as a new draft (EP-34.4), opened in the designer; publish gates it like any draft. */
  protected duplicate(w: WorkflowSummary): void {
    this.busy.set(true);
    this.error.set(null);
    this.refused.set([]);
    this.notice.set(null);
    this.api.duplicate(w.id).subscribe({
      next: (copy) => {
        this.busy.set(false);
        this.refresh();
        this.open(copy);
      },
      error: (err: unknown) => {
        this.busy.set(false);
        this.error.set(reasonOf(err) ?? this.locale.t('workflowsPanel.duplicateError'));
      },
    });
  }

  protected export(w: WorkflowSummary): void {
    this.busy.set(true);
    this.error.set(null);
    this.refused.set([]);
    this.api.exportBpmn(w.id).subscribe({
      next: (xml) => {
        this.busy.set(false);
        this.download(fileNameOf(w.name), xml, 'application/xml');
      },
      error: (err: unknown) => {
        this.busy.set(false);
        this.error.set(reasonOf(err) ?? this.locale.t('workflowsPanel.exportError'));
      },
    });
  }
}

/** An import's refusal, when BMS said which kind (`details` of its 422). */
function detailsOf(err: unknown): { code: string; unsupported: Refused[] } | null {
  if (!(err instanceof HttpErrorResponse) || err.status !== 422) return null;
  const details = (err.error as { details?: unknown } | null)?.details as
    { code?: unknown; unsupported?: unknown } | undefined;
  if (typeof details?.code !== 'string') return null;
  return {
    code: details.code,
    unsupported: Array.isArray(details.unsupported) ? (details.unsupported as Refused[]) : [],
  };
}

/** The service's own words for a refusal, when it gave any. */
function reasonOf(err: unknown): string | null {
  if (!(err instanceof HttpErrorResponse)) return null;
  const body = err.error as { detail?: unknown; message?: unknown } | null;
  const text = body?.detail ?? body?.message;
  return typeof text === 'string' ? text : null;
}
