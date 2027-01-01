import {
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { AssetsService } from '../core/assets.service.ts';
import type { Asset, FileRef } from '../core/generated/mam.types.ts';
import type { ClipIssue } from '../core/generated/newsroom.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { Problem } from '../core/problem.directive.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { ClipPicker } from './clip-picker.ts';
import { EditPlayer } from './edit-player.ts';
import { MediaTitle } from './media-title.ts';
import { lengthText } from './rundown.model.ts';
import { formatTimecode } from './shotlist.model.ts';
import { mediaRefOf, wholeOf, type ParagraphDraft } from './story.model.ts';

/**
 * What a clip plays (EP-38.9): its media, where it starts and where it ends, and why it cannot air
 * yet. The points are typed, or marked on the frame shown in the media editor's player.
 */
@Component({
  selector: 'atlas-story-clip',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ClipPicker, EditPlayer, MediaTitle, Problem],
  template: `
    <div class="row">
      @if (draft().assetId; as id) {
        <span class="codicon codicon-file-media" aria-hidden="true"></span>
        <button type="button" class="link open-media" (click)="openMedia(id)">
          <atlas-media-title [assetId]="id" />
        </button>
        @if (length(); as text) {
          <span class="muted ltr">{{ text }}</span>
        }
        <button
          type="button"
          class="small preview"
          [attr.aria-expanded]="previewing()"
          (click)="preview(id)"
        >
          {{ locale.t(previewing() ? 'clip.hidePreview' : 'clip.preview') }}
        </button>
      } @else {
        <span class="muted none">{{ locale.t('clip.none') }}</span>
      }
      @if (editable()) {
        <button
          #chooser
          type="button"
          class="small choose"
          [attr.aria-expanded]="choosing()"
          (click)="choosing.set(!choosing())"
        >
          {{ locale.t(draft().assetId ? 'clip.change' : 'clip.choose') }}
        </button>
      }
    </div>

    @for (issue of issues(); track issue.kind) {
      <p class="error issue">
        <span class="codicon codicon-warning" aria-hidden="true"></span>
        {{ locale.t('story.issue.' + issue.kind) }}
      </p>
    }

    @if (choosing()) {
      <atlas-clip-picker (chosen)="choose($event)" (closed)="closePicker()" />
    }

    @if (draft().assetId; as id) {
      @if (editable()) {
        <div class="row points">
          <label>
            <span>{{ locale.t('clip.in') }}</span>
            <input
              name="in"
              class="timecode"
              dir="ltr"
              autocomplete="off"
              [value]="draft().in"
              (input)="changed.emit({ in: $any($event.target).value })"
            />
          </label>
          <label>
            <span>{{ locale.t('clip.out') }}</span>
            <input
              name="out"
              class="timecode"
              dir="ltr"
              autocomplete="off"
              [value]="draft().out"
              (input)="changed.emit({ out: $any($event.target).value })"
            />
            @if (lacks(); as what) {
              <small class="error" atlasProblem>{{ locale.t('clip.lacks.' + what) }}</small>
            }
          </label>
        </div>
      }
      @if (previewing()) {
        @if (files(); as list) {
          <atlas-edit-player
            [assetId]="id"
            [files]="list"
            [markable]="editable()"
            (mark)="marked($event)"
          />
        } @else if (previewFailed()) {
          <p class="error" role="alert">{{ locale.t('clip.previewError') }}</p>
        } @else {
          <p class="muted">{{ locale.t('admin.loading') }}</p>
        }
      }
    }
  `,
  styles: `
    :host {
      display: grid;
      gap: var(--spacing-size80);
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: var(--spacing-size40) var(--spacing-size80);
    }
    .points label {
      display: grid;
      gap: var(--spacing-size40);
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    .timecode {
      inline-size: 8.5rem;
      font-variant-numeric: tabular-nums;
    }
    .open-media {
      min-inline-size: 0;
      overflow-wrap: anywhere;
      text-align: start;
    }
    .muted {
      color: var(--color-fg-muted);
      font-size: var(--font-size-body2);
    }
    p {
      margin: 0;
    }
  `,
})
export class StoryClip {
  readonly draft = input.required<ParagraphDraft>();
  readonly editable = input(false);
  readonly issues = input<readonly ClipIssue[]>([]);
  /** What keeps it from being saved as it is. */
  readonly lacks = input<'points' | 'order' | undefined>(undefined);
  readonly changed = output<Partial<ParagraphDraft>>();

  private readonly assets = inject(AssetsService);
  private readonly editors = inject(EditorStore);
  protected readonly locale = inject(LocaleService);

  private readonly chooser = viewChild<ElementRef<HTMLElement>>('chooser');
  protected readonly choosing = signal(false);
  protected readonly previewing = signal(false);
  protected readonly previewFailed = signal(false);
  protected readonly files = signal<readonly FileRef[] | null>(null);
  protected readonly length = computed(() => {
    const ref = mediaRefOf(this.draft());
    return ref === undefined ? null : lengthText(ref.outSec - ref.inSec);
  });

  protected choose(asset: Asset): void {
    this.previewing.set(false);
    this.changed.emit(wholeOf(asset));
    this.closePicker();
  }

  /** The focus was in what is going: back to what opened it. */
  protected closePicker(): void {
    this.choosing.set(false);
    this.chooser()?.nativeElement.focus();
  }

  protected preview(assetId: string): void {
    this.previewing.update((on) => !on);
    if (!this.previewing()) return;
    this.files.set(null);
    this.previewFailed.set(false);
    this.assets.files(assetId).subscribe({
      next: (files) => this.files.set(files),
      error: () => this.previewFailed.set(true),
    });
  }

  protected marked(at: { which: 'in' | 'out'; sec: number }): void {
    this.changed.emit({ [at.which]: formatTimecode(Math.round(at.sec * 1000)) });
  }

  protected openMedia(assetId: string): void {
    this.editors.open({ type: 'asset', resourceId: assetId, title: assetId });
  }
}
