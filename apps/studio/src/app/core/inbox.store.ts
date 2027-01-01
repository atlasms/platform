import { effect, inject, Injectable, signal, type DestroyRef } from '@angular/core';
import { filter, interval, merge, tap, type Observable, type Subscription } from 'rxjs';
import type {
  Inbox,
  InboxTask,
  Message,
  MessagePage,
  Notification,
} from './generated/notifications.types.ts';
import { InboxService } from './inbox.service.ts';
import { SessionStore } from './session.store.ts';
import { LivePause } from './live-pause.ts';
import { WebSocketService } from './websocket.service.ts';

/** How often the inbox is re-read while anything shows it. */
export const INBOX_REFRESH_MS = 30_000;

/**
 * The caller's inbox (EP-25.9; notifications.md §13a–§13f) — ONE copy, read by the Inbox panel
 * (whose tree counts the tasks and the unread) and by the Tasks, Notifications and Messages tabs
 * (#768), so a task claimed in its tab leaves the panel's count at once.
 *
 * It is read while anything shows it: each reader {@link attach}es, and while at least one is
 * attached the store follows the person's own stream (EP-25.7: `inbox.changed` reaches only the
 * user it names — a frame names what changed and nothing of it, so the inbox is read again through
 * the API), and still re-reads on a timer and when the socket resyncs — a task offered to a group
 * or a role, and a group's messages, name no person, so they reach their readers this way.
 */
@Injectable({ providedIn: 'root' })
export class InboxStore {
  private readonly api = inject(InboxService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  private readonly pause = inject(LivePause);

  readonly tasks = signal<readonly InboxTask[]>([]);
  readonly notifications = signal<readonly Notification[]>([]);
  readonly unread = signal(0);
  /** Some source could not be read: what is shown is not all of it. */
  readonly partial = signal(false);
  readonly messages = signal<readonly Message[]>([]);
  readonly error = signal<string | null>(null);
  /** EP-34.6: only the tasks past their due time. */
  readonly onlyOverdue = signal(false);

  private readers = 0;
  private messageReaders = 0;
  private live: Subscription | null = null;

  // The person's own stream, subscribed once there is a channel (queued until the socket opens).
  private readonly stream = effect(() => {
    const channelId = this.session.channelId();
    if (channelId) void this.ws.subscribe(`atlas.${channelId}.inbox.>`);
  });

  /**
   * Show the inbox until `destroyRef` ends: read it now, and keep it current while anyone shows
   * it. `messages` also keeps the messages current — only the Messages tab needs them.
   */
  attach(destroyRef: DestroyRef, options: { messages?: boolean; read?: boolean } = {}): void {
    this.readers++;
    if (options.messages) this.messageReaders++;
    // A tab reads for itself (its grid shows the read's progress); the panel asks the store to.
    if (options.read !== false) {
      this.refresh();
      if (options.messages) this.loadMessages();
    }
    if (!this.live) this.live = this.follow();
    destroyRef.onDestroy(() => {
      this.readers--;
      if (options.messages) this.messageReaders--;
      if (this.readers === 0) {
        this.live?.unsubscribe();
        this.live = null;
      }
    });
  }

  private follow(): Subscription {
    const frames = this.ws.events$.pipe(filter(({ subject }) => subject.split('.')[2] === 'inbox'));
    const sub = frames.subscribe(({ payload }) => {
      this.refresh();
      const kind = (payload as { payload?: { kind?: string } } | undefined)?.payload?.kind;
      if (kind === 'message' && this.messageReaders > 0) this.loadMessages();
    });
    sub.add(
      merge(
        interval(INBOX_REFRESH_MS).pipe(filter(() => !this.pause.on())),
        this.ws.resync$,
      ).subscribe(() => {
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden')
          this.refresh();
      }),
    );
    return sub;
  }

  /** Read the inbox again; the returned read is the same one the store applies. */
  read(): Observable<Inbox> {
    return this.api.inbox({ overdue: this.onlyOverdue() }).pipe(
      tap({
        next: (inbox) => {
          this.tasks.set(inbox.tasks);
          this.notifications.set(inbox.notifications);
          this.unread.set(inbox.unreadCount);
          this.partial.set(inbox.partial);
          this.error.set(null);
        },
        error: () => this.error.set('inboxPanel.loadError'),
      }),
    );
  }

  refresh(): void {
    this.read().subscribe({ error: () => undefined });
    if (this.messageReaders > 0) this.loadMessages();
  }

  readMessages(): Observable<MessagePage> {
    return this.api.messages({ limit: 50 }).pipe(
      tap((page) => {
        this.messages.set(page.items);
        if (page.partial) this.partial.set(true);
      }),
    );
  }

  loadMessages(): void {
    this.readMessages().subscribe({ error: () => this.error.set('inboxPanel.loadError') });
  }

  /** A notification read: its row and the count, without a re-read. */
  markedRead(id: string): void {
    this.notifications.update((all) => all.map((n) => (n.id === id ? { ...n, read: true } : n)));
    this.unread.update((u) => Math.max(0, u - 1));
  }

  /** A message sent: it leads the list. */
  sent(message: Message): void {
    this.messages.update((all) => [message, ...all]);
  }
}
