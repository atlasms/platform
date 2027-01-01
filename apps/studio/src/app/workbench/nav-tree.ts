import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type { ContentSource } from '../core/content-language.ts';
import { ContentText } from '../core/content-text.directive.ts';
import { LocaleService } from '../core/locale.service.ts';
import { Num } from '../core/format.pipes.ts';

/** A node of a panel's navigation tree: a group (it has children) or a leaf (it opens a tab). */
export interface NavNode {
  readonly id: string;
  /** Already translated. */
  readonly label: string;
  /** Whose text it is, when it is the customer's prose (EP-45.11) and not Studio's word. */
  readonly text?: ContentSource;
  /** A whole Codicon class; a group shows its chevron instead. */
  readonly icon?: string;
  readonly children?: readonly NavNode[];
  /** A count after the label (the Inbox's unread); nothing when null or 0. */
  readonly badge?: number | null;
  /** What the badge counts, for a screen reader ("unread"). */
  readonly badgeLabel?: string;
  /** Quiet text at the row's end (a schedule day's state). */
  readonly decoration?: string;
}

interface Row {
  readonly node: NavNode;
  readonly depth: number;
  readonly group: boolean;
}

/**
 * A panel's views as a TREE (#768, decided 2026-12-25): groups that fold, and leaves that each open
 * a tab in the editor area — a grid of that view's items, edited in a pane beside it. The leaf of
 * the focused tab is the selected row. Keyboard as VS Code's trees: ↑/↓ move, → opens a group or
 * steps into it, ← folds it or steps out, Enter opens. studio-frontend.md §2.
 */
@Component({
  selector: 'atlas-nav-tree',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, Num],
  template: `
    <ul class="tree nav-tree" role="tree" [attr.aria-label]="label()">
      @for (row of rows(); track row.node.id) {
        <li
          class="tree-row"
          role="treeitem"
          [style.--depth]="row.depth"
          [attr.data-node]="row.node.id"
          [attr.aria-level]="row.depth + 1"
          [attr.aria-expanded]="row.group ? !folded().has(row.node.id) : null"
          [attr.aria-selected]="!row.group && row.node.id === active() ? 'true' : null"
          [class.group]="row.group"
          tabindex="-1"
          [attr.tabindex]="row.node.id === focusId() ? 0 : -1"
          (click)="activate(row)"
          (keydown)="onKey($event)"
          (keydown.enter)="activate(row); $event.preventDefault()"
          (keydown.space)="activate(row); $event.preventDefault()"
          (focus)="focused.set(row.node.id)"
        >
          @if (row.group) {
            <span
              class="codicon"
              [class.codicon-chevron-down]="!folded().has(row.node.id)"
              [class.codicon-chevron-right]="folded().has(row.node.id)"
              aria-hidden="true"
            ></span>
          } @else if (row.node.icon) {
            <span [class]="'codicon ' + row.node.icon" aria-hidden="true"></span>
          }
          <span class="label" [atlasText]="row.node.text ?? false">{{ row.node.label }}</span>
          @if (row.node.decoration) {
            <span class="decoration">{{ row.node.decoration }}</span>
          }
          @if (row.node.badge) {
            <span
              class="badge"
              [attr.aria-label]="row.node.badge + ' ' + (row.node.badgeLabel ?? '')"
              >{{ row.node.badge | num }}</span
            >
          }
        </li>
      }
    </ul>
  `,
  styles: `
    :host {
      display: block;
    }
    .nav-tree {
      margin-inline: calc(-1 * var(--spacing-size120));
    }
    .tree-row {
      padding-inline-start: calc(var(--depth, 0) * 16px + var(--spacing-size120));
    }
    .tree-row.group {
      font-weight: 700;
      font-size: var(--font-size-body2);
      text-transform: uppercase;
    }
    .tree-row:focus-visible {
      outline: var(--size-stroke) solid var(--color-focus);
      outline-offset: -1px;
    }
    .label {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .decoration {
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    /* On a selected row the muted grey fell to 4.41:1 against the selection (dark palette): it takes
       the row's own colour there, as the grid's selected rows do (EP-45.7). */
    .tree-row[aria-selected='true'] .decoration {
      color: inherit;
    }
    .badge {
      margin-inline-end: var(--spacing-size60);
    }
    :host-context([dir='rtl']) .codicon-chevron-right {
      transform: scaleX(-1);
    }
  `,
})
export class NavTree {
  protected readonly locale = inject(LocaleService);

  readonly nodes = input.required<readonly NavNode[]>();
  /** The leaf whose tab is focused. */
  readonly active = input<string | null>(null);
  readonly label = input<string>('');
  readonly opened = output<string>();

  protected readonly folded = signal<ReadonlySet<string>>(new Set());
  protected readonly focused = signal<string | null>(null);

  protected readonly rows = computed<readonly Row[]>(() => {
    const out: Row[] = [];
    const walk = (nodes: readonly NavNode[], depth: number): void => {
      for (const node of nodes) {
        const group = (node.children?.length ?? 0) > 0;
        out.push({ node, depth, group });
        if (group && !this.folded().has(node.id)) walk(node.children ?? [], depth + 1);
      }
    };
    walk(this.nodes(), 0);
    return out;
  });

  /** The one row in the tab order: the focused, else the active leaf, else the first. */
  protected readonly focusId = computed(() => {
    const ids = this.rows().map((r) => r.node.id);
    for (const id of [this.focused(), this.active()]) if (id && ids.includes(id)) return id;
    return ids[0] ?? null;
  });

  protected activate(row: Row): void {
    this.focused.set(row.node.id);
    if (row.group) this.toggle(row.node.id);
    else this.opened.emit(row.node.id);
  }

  private toggle(id: string, fold?: boolean): void {
    this.folded.update((set) => {
      const next = new Set(set);
      const willFold = fold ?? !next.has(id);
      if (willFold) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  protected onKey(event: KeyboardEvent): void {
    const rows = this.rows();
    const at = rows.findIndex((r) => r.node.id === this.focusId());
    const row = rows[at];
    if (!row) return;
    const rtl = document.documentElement.dir === 'rtl';
    const key =
      event.key === 'ArrowRight' && rtl
        ? 'ArrowLeft'
        : event.key === 'ArrowLeft' && rtl
          ? 'ArrowRight'
          : event.key;
    let next: Row | undefined;
    switch (key) {
      case 'ArrowDown':
        next = rows[at + 1];
        break;
      case 'ArrowUp':
        next = rows[at - 1];
        break;
      case 'Home':
        next = rows[0];
        break;
      case 'End':
        next = rows[rows.length - 1];
        break;
      case 'ArrowRight':
        if (row.group && this.folded().has(row.node.id)) this.toggle(row.node.id, false);
        else if (row.group) next = rows[at + 1];
        break;
      case 'ArrowLeft':
        if (row.group && !this.folded().has(row.node.id)) this.toggle(row.node.id, true);
        else
          next = rows
            .slice(0, at)
            .reverse()
            .find((r) => r.depth < row.depth);
        break;
      default:
        return;
    }
    event.preventDefault();
    if (next) {
      this.focused.set(next.node.id);
      const host = (event.currentTarget as HTMLElement).closest('ul') as HTMLElement;
      queueMicrotask(() =>
        host.querySelector<HTMLElement>(`[data-node="${CSS.escape(next.node.id)}"]`)?.focus(),
      );
    }
  }
}
