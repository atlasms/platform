import { inject, Injectable, signal } from '@angular/core';
import { tap, type Observable } from 'rxjs';
import { CategoriesService } from './categories.service.ts';
import type { Category } from './generated/mam.types.ts';
import { PermissionService } from './permission.service.ts';

/**
 * Whose text it is: a media item, which may say its own language; a tag already known; nothing,
 * which is the channel's; or `false` — not the customer's words, or nobody can say.
 */
export type ContentSource =
  | string
  | false
  | null
  | undefined
  | { readonly textLanguage?: string | undefined; readonly categoryId?: string | undefined };

/**
 * Each category's language, its own or its nearest ancestor's — MAM's inheritance (data-model §2.7),
 * resolved over the tree as MAM answers it: in path order, so a parent is always met first.
 */
export function languagesOf(tree: readonly Category[]): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const c of tree) {
    const tag = c.defaults?.textLanguage ?? (c.parentId ? out.get(c.parentId) : undefined);
    if (tag) out.set(c.id, tag);
  }
  return out;
}

/**
 * The language the CUSTOMER's text is written in (EP-45.11, WCAG 3.1.2) — a title, a description, a
 * script, a comment — so that a screen reader pronounces a Persian title as Persian in an English
 * Studio. The nearest that says it wins: the asset, its category, the category above, then the
 * channel's `content.language`. Where none does, the text carries no language, as before.
 *
 * Templates reach it through `atlasText` ({@link ContentText}), not directly.
 */
@Injectable({ providedIn: 'root' })
export class ContentLanguage {
  private readonly categoriesApi = inject(CategoriesService);
  private readonly permissions = inject(PermissionService);

  private readonly _channel = signal<string | null>(null);
  /** The channel's own, or null where it has not said. */
  readonly channel = this._channel.asReadonly();
  private readonly byCategory = signal<ReadonlyMap<string, string>>(new Map());
  /** Whether somebody reads, or has read, this channel's tree. */
  private asked = false;
  /** Which channel's session it is: an answer that arrives after a switch is not this one's. */
  private epoch = 0;

  /** Another channel, or nobody: what was known is not about it. */
  reset(): void {
    this.epoch += 1;
    this.asked = false;
    this._channel.set(null);
    this.byCategory.set(new Map());
  }

  /** What IAM's `studio` settings say (`content.language`) — read with the channel's look. */
  setChannel(value: unknown): void {
    this._channel.set(typeof value === 'string' && value !== '' ? value : null);
  }

  /** The language the text states itself: the asset's or its category's. Null leaves it to the channel. */
  own(source: ContentSource): string | null {
    if (typeof source === 'string' || !source) return source || null;
    const inherited = source.categoryId ? this.byCategory().get(source.categoryId) : undefined;
    return source.textLanguage || inherited || null;
  }

  /** The language the text is in, or null where nobody has said. */
  of(source: ContentSource): string | null {
    return source === false ? null : (this.own(source) ?? this._channel());
  }

  /**
   * Make sure the tree is known when `source` can only be answered by it. Read once for a channel,
   * and only if something on screen asks: most of Studio shows no media at all.
   */
  need(source: ContentSource): void {
    if (this.asked || typeof source === 'string' || !source) return;
    if (source.textLanguage || !source.categoryId) return;
    if (!this.permissions.can('taxonomy:read')) return;
    this.follow(this.categoriesApi.list(true)).subscribe({ error: () => undefined });
  }

  /** Learn from a reading of the tree that somebody makes anyway, so it is not read twice. */
  follow(tree: Observable<Category[]>): Observable<Category[]> {
    this.asked = true;
    const epoch = this.epoch;
    return tree.pipe(
      tap((all) => {
        if (epoch === this.epoch) this.byCategory.set(languagesOf(all));
      }),
    );
  }
}
