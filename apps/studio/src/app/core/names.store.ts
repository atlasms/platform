import { Injectable, computed, inject, signal } from '@angular/core';
import type { User } from './generated/iam.types.ts';
import { PermissionService } from './permission.service.ts';
import { SessionStore } from './session.store.ts';
import { UsersService } from './users.service.ts';

/** One page of IAM's users, and the most pages a name is looked for in. */
const PAGE = 200;
const MOST_PAGES = 10;

/**
 * Who a user id is, as far as this person may know (EP-38.9).
 *
 * IAM tells names only to whoever administers users (`user:admin`), so for anybody else an id stays
 * an id, except their own. One place decides it: when names may be read more widely, this is what
 * changes, and every screen that shows a person follows.
 */
@Injectable({ providedIn: 'root' })
export class NamesStore {
  private readonly users = inject(UsersService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);

  private readonly names = signal<ReadonlyMap<string, string>>(new Map());
  /** Whose reading it is, and in which channel: the next person's are not the last one's. */
  private askedFor: string | null = null;

  /** The people there are to choose from, by name. Empty for whoever may not read them. */
  readonly people = computed(() =>
    [...this.names()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );

  /** Read them, once for a channel. Asking again costs nothing. */
  load(): void {
    const asking = `${this.session.userId()}@${this.session.channelId()}`;
    if (asking === this.askedFor) return;
    this.names.set(new Map());
    this.askedFor = null;
    if (!this.permissions.can('user:admin')) return;
    this.askedFor = asking;
    this.read(asking, undefined, MOST_PAGES);
  }

  isMe(id: string): boolean {
    return id === this.session.userId();
  }

  nameOf(id: string): string | null {
    return this.names().get(id) ?? null;
  }

  private read(asking: string, after: string | undefined, pages: number): void {
    this.users.list({ limit: PAGE, ...(after !== undefined ? { after } : {}) }).subscribe({
      next: (page) => {
        if (asking !== this.askedFor) return;
        this.names.update((names) => new Map([...names, ...page.items.filter(person).map(named)]));
        if (page.nextCursor !== undefined && pages > 1) {
          this.read(asking, page.nextCursor, pages - 1);
        }
      },
      // Without them the ids are shown, as for everybody else. The next screen asks again.
      error: () => {
        if (asking === this.askedFor) this.askedFor = null;
      },
    });
  }
}

const person = (u: User): boolean => u.kind !== 'service';
const named = (u: User): [string, string] => [u.id, u.name ?? u.username];
