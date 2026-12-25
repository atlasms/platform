import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  type OnInit,
} from '@angular/core';
import { InboxStore } from '../core/inbox.store.ts';
import { LocaleService } from '../core/locale.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { NavTree, type NavNode } from '../workbench/nav-tree.ts';
import { collectionLeaf, openCollection } from './collection-leaf.ts';

export { INBOX_REFRESH_MS } from '../core/inbox.store.ts';
export { parseRecipients } from './inbox/inbox.model.ts';

type InboxView = 'tasks' | 'notifications' | 'messages' | 'preferences';

const VIEWS: readonly { id: InboxView; icon: string }[] = [
  { id: 'tasks', icon: 'codicon-tasklist' },
  { id: 'notifications', icon: 'codicon-bell' },
  { id: 'messages', icon: 'codicon-mail' },
  { id: 'preferences', icon: 'codicon-settings' },
];

/**
 * The Inbox panel (EP-25.9; notifications.md §13a–§13f): the caller's OWN tasks, notifications,
 * messages and notification preferences — every signed-in user has one, so no permission reveals
 * it.
 *
 * Since #768 the panel is a navigation tree: each leaf opens its view as a tab — Tasks,
 * Notifications and Messages as grids acted on in their pane (editors/collection/inbox/),
 * Preferences as a page — and the tree counts the open tasks and the unread notifications. Panel
 * and tabs read ONE inbox (core/inbox.store.ts), kept current while any of them is open: the
 * person's own stream (EP-25.7), a timer, and the socket's resync.
 */
@Component({
  selector: 'atlas-inbox-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NavTree],
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.inbox') }}</h2>
    <atlas-nav-tree
      [nodes]="tree()"
      [active]="active()"
      [label]="locale.t('workbench.panels.inbox')"
      (opened)="open($any($event))"
    />
    @if (inbox.error(); as key) {
      <p class="error" role="alert">{{ locale.t(key) }}</p>
    }
  `,
  styles: `
    :host {
      display: block;
    }
  `,
})
export class InboxPanel implements OnInit {
  protected readonly inbox = inject(InboxStore);
  private readonly editors = inject(EditorStore);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly locale = inject(LocaleService);

  protected readonly tree = computed<readonly NavNode[]>(() =>
    VIEWS.map((v) => ({
      id: v.id,
      label: this.locale.t('inboxPanel.view.' + v.id),
      icon: v.icon,
      ...(v.id === 'tasks' ? { badge: this.inbox.tasks().length } : {}),
      ...(v.id === 'notifications'
        ? { badge: this.inbox.unread(), badgeLabel: this.locale.t('inboxPanel.unread') }
        : {}),
    })),
  );

  protected readonly active = computed(() => collectionLeaf(this.editors, 'inbox/'));

  ngOnInit(): void {
    this.inbox.attach(this.destroyRef);
  }

  protected open(id: InboxView): void {
    const view = VIEWS.find((v) => v.id === id);
    if (view)
      openCollection(
        this.editors,
        'inbox/' + id,
        this.locale.t('inboxPanel.view.' + id),
        view.icon,
      );
  }
}
