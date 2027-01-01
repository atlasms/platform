import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  type OnInit,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { map } from 'rxjs';
import { ContentText } from '../../../core/content-text.directive.ts';
import type { Message } from '../../../core/generated/notifications.types.ts';
import { InboxService } from '../../../core/inbox.service.ts';
import { InboxStore } from '../../../core/inbox.store.ts';
import { SessionStore } from '../../../core/session.store.ts';
import { parseRecipients, reasonOf, recipientsOf } from '../../../panels/inbox/inbox.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/**
 * Inbox › Messages (EP-25.9; notifications.md §13d): what the caller sent and was sent — to users
 * and to `#groups` — newest first, read in the pane; New writes one. The rows are the
 * {@link InboxStore}'s, kept current while this tab is open.
 */
@Component({
  selector: 'atlas-messages-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, FormsModule, CollectionLayout, DataGrid],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('inboxPanel.view.messages')"
      icon="codicon-mail"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="true"
      [createLabel]="locale.t('inboxPanel.newMessage')"
      [paneOpen]="paneOpen()"
      [paneTitle]="
        creating() ? locale.t('inboxPanel.newMessage') : chosen() ? fromOf(chosen()!) : ''
      "
      [(filter)]="filter"
      (create)="startCreate()"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      @if (inbox.partial()) {
        <p filters class="muted">{{ locale.t('inboxPanel.partial') }}</p>
      }
      <atlas-data-grid
        grid
        [columns]="columns"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('inboxPanel.noMessages')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form compose" (ngSubmit)="send()">
          <label>
            <span>{{ locale.t('inboxPanel.to') }}</span>
            <input
              name="to"
              [(ngModel)]="to"
              autocomplete="off"
              [placeholder]="locale.t('inboxPanel.toHint')"
            />
          </label>
          <label>
            <span>{{ locale.t('inboxPanel.message') }}</span>
            <textarea name="body" atlasText rows="6" maxlength="4000" [(ngModel)]="body"></textarea>
          </label>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button class="primary send" type="submit" [disabled]="busy() || !canSend()">
            {{ locale.t('inboxPanel.send') }}
          </button>
        </form>
      } @else if (chosen(); as m) {
        <div detail class="message">
          <dl class="facts">
            <dt>{{ locale.t('grid.from') }}</dt>
            <dd>{{ fromOf(m) }}</dd>
            <dt>{{ locale.t('inboxPanel.to') }}</dt>
            <dd>{{ recipients(m) }}</dd>
            <dt>{{ locale.t('grid.sent') }}</dt>
            <dd>{{ when(m.sentAt) }}</dd>
          </dl>
          <p class="body" atlasText>{{ m.body }}</p>
        </div>
      }
    </atlas-collection-layout>
  `,
  styleUrls: ['../collection.scss', './inbox.scss'],
})
export class MessagesCollection extends CollectionBase<Message> implements OnInit {
  protected readonly inbox = inject(InboxStore);
  private readonly api = inject(InboxService);
  private readonly session = inject(SessionStore);
  private readonly destroyRef = inject(DestroyRef);
  readonly rowId = (m: Message): string => m.id;

  protected to = '';
  protected body = '';
  protected readonly chosen = computed(() => this.rows().find((m) => m.id === this.selected()));

  protected readonly columns: readonly GridColumn<Message>[] = [
    {
      key: 'from',
      label: this.locale.t('grid.from'),
      value: (m) => this.fromOf(m),
      width: '10rem',
    },
    {
      key: 'to',
      label: this.locale.t('inboxPanel.to'),
      value: (m) => recipientsOf(m),
      width: '12rem',
    },
    {
      key: 'body',
      label: this.locale.t('inboxPanel.message'),
      value: (m) => m.body,
      text: () => '',
    },
    {
      key: 'sent',
      label: this.locale.t('grid.sent'),
      value: (m) => this.when(m.sentAt),
      sortValue: (m) => m.sentAt,
      width: '12rem',
    },
  ];

  private readonly mirror = effect(() => this.rows.set(this.inbox.messages()));

  override ngOnInit(): void {
    this.inbox.attach(this.destroyRef, { read: false, messages: true });
    super.ngOnInit();
  }

  protected fetch() {
    return this.inbox.readMessages().pipe(map((page) => page.items));
  }

  protected override errorOf(): string {
    return this.locale.t('inboxPanel.loadError');
  }

  protected fromOf(m: Message): string {
    return m.from === this.session.userId() ? this.locale.t('inboxPanel.you') : m.from;
  }

  protected recipients(m: Message): string {
    return recipientsOf(m);
  }

  protected canSend(): boolean {
    return this.body.trim() !== '' && parseRecipients(this.to) !== null;
  }

  protected send(): void {
    const to = parseRecipients(this.to);
    if (!to || this.body.trim() === '' || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    this.api.send(to, this.body).subscribe({
      next: (message) => {
        this.body = '';
        this.inbox.sent(message);
        this.created(message);
      },
      error: (err: unknown) =>
        this.createFailed(reasonOf(err) ?? this.locale.t('inboxPanel.sendError')),
    });
  }
}
