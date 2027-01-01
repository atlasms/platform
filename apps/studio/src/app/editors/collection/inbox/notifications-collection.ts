import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  signal,
  type OnInit,
} from '@angular/core';
import { map } from 'rxjs';
import type { ContentSource } from '../../../core/content-language.ts';
import { ContentText } from '../../../core/content-text.directive.ts';
import type { Notification } from '../../../core/generated/notifications.types.ts';
import { InboxService } from '../../../core/inbox.service.ts';
import { InboxStore } from '../../../core/inbox.store.ts';
import { contentLanguage } from '../../../core/locale.service.ts';
import { reasonOf, severityIcon } from '../../../panels/inbox/inbox.model.ts';
import { openStory } from '../../story.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn, type Tone } from '../data-grid.ts';

/**
 * Inbox › Notifications (EP-25.9): the caller's newest notifications. Choosing one marks it read
 * and shows it in the pane; one about an asset or a story opens it from there. The rows are the
 * {@link InboxStore}'s, whose unread count the Inbox panel shows.
 */
@Component({
  selector: 'atlas-notifications-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CollectionLayout, ContentText, DataGrid],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('inboxPanel.view.notifications')"
      icon="codicon-bell"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [paneOpen]="paneOpen()"
      [paneTitle]="chosen() ? titleOf(chosen()!) : ''"
      [paneText]="chosen() ? textOf(chosen()!) : false"
      [(filter)]="filter"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <atlas-data-grid
        grid
        [columns]="columns"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('inboxPanel.noNotifications')"
        (chosen)="open($event)"
      />
      @if (chosen(); as n) {
        <div detail class="note">
          <p class="heading">
            <span
              [class]="'codicon severity ' + icon(n)"
              [attr.data-severity]="n.severity"
              aria-hidden="true"
            ></span>
            <span [atlasText]="textOf(n)">{{ titleOf(n) }}</span>
          </p>
          <dl class="facts">
            <dt>{{ locale.t('grid.severity') }}</dt>
            <dd>{{ locale.t('grid.severityOf.' + n.severity) }}</dd>
            <dt>{{ locale.t('grid.received') }}</dt>
            <dd>{{ when(n.createdAt) }}</dd>
            <dt>{{ locale.t('grid.type') }}</dt>
            <dd class="mono">{{ n.type }}</dd>
            @if (n.subjectRef; as s) {
              <dt>{{ locale.t('grid.subject') }}</dt>
              <dd class="mono">{{ s.entityType }} {{ s.entityId }}</dd>
            }
          </dl>
          @if (actionError()) {
            <p class="error" role="alert">{{ actionError() }}</p>
          }
          @if (n.subjectRef?.entityType === 'asset') {
            <div class="buttons">
              <button
                type="button"
                class="primary open-asset"
                (click)="openAsset(n.subjectRef!.entityId)"
              >
                <span class="codicon codicon-file-media" aria-hidden="true"></span>
                {{ locale.t('inboxPanel.openAsset') }}
              </button>
            </div>
          } @else if (n.subjectRef?.entityType === 'story') {
            <div class="buttons">
              <button
                type="button"
                class="primary open-story"
                (click)="openStory(n.subjectRef!.entityId)"
              >
                <span class="codicon codicon-note" aria-hidden="true"></span>
                {{ locale.t('stories.open') }}
              </button>
            </div>
          }
        </div>
      }
    </atlas-collection-layout>
  `,
  styleUrls: ['../collection.scss', './inbox.scss'],
  styles: `
    .heading {
      display: flex;
      gap: var(--spacing-size60);
      align-items: center;
      margin: 0;
      font-weight: 600;
    }
    .severity[data-severity='warning'] {
      color: var(--color-warning);
    }
    .severity[data-severity='critical'] {
      color: var(--color-danger);
    }
    .severity[data-severity='info'] {
      color: var(--color-info);
    }
  `,
})
export class NotificationsCollection extends CollectionBase<Notification> implements OnInit {
  protected readonly inbox = inject(InboxStore);
  private readonly api = inject(InboxService);
  private readonly destroyRef = inject(DestroyRef);
  readonly rowId = (n: Notification): string => n.id;

  protected readonly actionError = signal<string | null>(null);
  protected readonly chosen = computed(() => this.rows().find((n) => n.id === this.selected()));

  protected readonly columns: readonly GridColumn<Notification>[] = [
    {
      key: 'title',
      label: this.locale.t('grid.notification'),
      value: (n) => this.titleOf(n),
      text: (n) => this.textOf(n),
    },
    {
      key: 'severity',
      label: this.locale.t('grid.severity'),
      value: (n) => this.locale.t('grid.severityOf.' + n.severity),
      tone: (n) => this.toneOf(n),
      width: '8rem',
    },
    {
      key: 'read',
      label: this.locale.t('grid.state'),
      value: (n) => (n.read ? '' : this.locale.t('grid.unread')),
      tone: (n) => (n.read ? null : 'warning'),
      width: '7rem',
    },
    {
      key: 'received',
      label: this.locale.t('grid.received'),
      value: (n) => this.when(n.createdAt),
      sortValue: (n) => n.createdAt,
      width: '12rem',
    },
  ];

  private readonly mirror = effect(() => this.rows.set(this.inbox.notifications()));

  override ngOnInit(): void {
    this.inbox.attach(this.destroyRef, { read: false });
    super.ngOnInit();
  }

  protected fetch() {
    return this.inbox.read().pipe(map((inbox) => inbox.notifications));
  }

  protected override errorOf(): string {
    return this.locale.t('inboxPanel.loadError');
  }

  protected icon(n: Notification): string {
    return severityIcon(n.severity);
  }

  private toneOf(n: Notification): Tone {
    return n.severity === 'critical' ? 'danger' : n.severity === 'warning' ? 'warning' : null;
  }

  protected titleOf(n: Notification): string {
    const titles = n.titles as Record<string, string> | undefined;
    return (
      titles?.[contentLanguage(this.locale.locale())] ??
      n.title ??
      this.locale.t('inboxPanel.type.' + n.type)
    );
  }

  /** A title that was not written in the reader's language is in the one it says (EP-45.11). */
  protected textOf(n: Notification): ContentSource {
    const titles = (n.titles ?? {}) as Record<string, string>;
    if (titles[contentLanguage(this.locale.locale())] !== undefined) return false;
    return Object.keys(titles).find((l) => titles[l] === n.title) ?? false;
  }

  /** Shown in the pane, and read: the row and the panel's count change without a re-read. */
  protected open(n: Notification): void {
    this.choose(n);
    this.actionError.set(null);
    if (n.read) return;
    this.api.markRead(n.id, true).subscribe({
      next: () => this.inbox.markedRead(n.id),
      error: (err: unknown) =>
        this.actionError.set(reasonOf(err) ?? this.locale.t('inboxPanel.actionError')),
    });
  }

  /** Its tab takes the story's own name as soon as that is read. */
  protected openStory(id: string): void {
    openStory(this.editors, { id, slug: id });
  }

  protected openAsset(assetId: string): void {
    this.editors.open({
      type: 'asset',
      resourceId: assetId,
      title: assetId,
      icon: 'codicon-file-media',
    });
  }
}
