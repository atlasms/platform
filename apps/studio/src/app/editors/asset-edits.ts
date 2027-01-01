import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { EditProjectsService } from '../core/edit-projects.service.ts';
import type { Asset, EditProject } from '../core/generated/mam.types.ts';
import { failureOf, FailureMessage, type Failure } from '../core/failure.component.ts';
import { LocaleService } from '../core/locale.service.ts';
import { MediaTypesStore } from '../core/media-types.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { Num, When } from '../core/format.pipes.ts';

/**
 * The HANDLERS the editor renders in v1 (media-editor.md §5.1) — an image is not one. An asset's
 * media type is resolved to its handler first (EP-33.4): a channel's `promo` of video edits as video.
 */
const EDITABLE = new Set(['video', 'audio']);

/**
 * The asset editor's Edits section (EP-26.3): the media-editor projects over this asset, newest
 * first, each opened in its own tab — so an editor reopens a timeline rather than starting another —
 * and, for a holder of `asset:write` on `core` (UX only; MAM enforces), a new one.
 */
@Component({
  selector: 'atlas-asset-edits',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Num, When, FailureMessage],
  template: `
    <section class="edits">
      @if (projects() === null) {
        <p class="muted">{{ locale.t('editor.loading') }}</p>
      } @else if (projects()!.length === 0) {
        <p class="muted">{{ locale.t('edits.none') }}</p>
      } @else {
        <ul>
          @for (p of projects(); track p.id) {
            <li>
              <button type="button" class="link" (click)="open(p)">
                {{ locale.t('edits.project') }} {{ p.createdAt | when }}
              </button>
              <span class="muted">
                · {{ locale.t('editProject.state.' + p.state) }} ·
                {{ p.timeline.clips.length | num }}
                {{ locale.t('editProject.clips') }}
              </span>
            </li>
          }
        </ul>
      }
      @if (offered()) {
        <button type="button" class="new" [disabled]="busy()" (click)="start()">
          {{ locale.t('edits.new') }}
        </button>
      } @else if (canEdit() && !editable()) {
        <p class="muted">{{ locale.t('edits.notEditable') }}</p>
      }
      @if (error(); as failed) {
        <atlas-failure class="error" [failure]="failed" />
      }
    </section>
  `,
  styles: `
    .edits {
      display: flex;
      flex-direction: column;
      align-items: start;
      gap: var(--spacing-size80);
      padding: var(--spacing-size80) 0;
    }
    ul {
      margin: 0;
      padding-inline-start: var(--spacing-size160);
    }
    .muted {
      color: var(--color-fg-muted);
    }
  `,
})
export class AssetEdits {
  private readonly api = inject(EditProjectsService);
  private readonly editors = inject(EditorStore);
  protected readonly locale = inject(LocaleService);
  private readonly mediaTypes = inject(MediaTypesStore);

  readonly asset = input.required<Asset>();
  readonly canEdit = input(false);

  protected readonly projects = signal<EditProject[] | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal<Failure | null>(null);
  protected readonly editable = computed(() =>
    EDITABLE.has(this.mediaTypes.handlerOf(this.asset().mediaType) ?? ''),
  );
  protected readonly offered = computed(() => this.canEdit() && this.editable());

  constructor() {
    this.mediaTypes.ensure();
    effect(() => {
      const id = this.asset().id;
      untracked(() => this.load(id));
    });
  }

  protected open(project: EditProject): void {
    this.editors.open({
      type: 'edit-project',
      resourceId: project.id,
      title: `${this.locale.t('edits.tab')} · ${this.asset().title}`,
      icon: 'codicon-edit',
    });
  }

  protected start(): void {
    this.busy.set(true);
    this.error.set(null);
    this.api.create(this.asset().id).subscribe({
      next: (project) => {
        this.busy.set(false);
        this.projects.update((list) => [project, ...(list ?? [])]);
        this.open(project);
      },
      error: (err: unknown) => {
        this.busy.set(false);
        this.error.set(failureOf(err, this.locale.t('edits.createError')));
      },
    });
  }

  private load(id: string): void {
    this.api.forAsset(id).subscribe({
      next: (list) => this.projects.set(list),
      error: () => {
        this.projects.set([]);
        this.error.set({ what: this.locale.t('edits.loadError'), why: [] });
      },
    });
  }
}
