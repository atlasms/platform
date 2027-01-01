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
import { HttpErrorResponse } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { map } from 'rxjs';
import { ContentText } from '../../../core/content-text.directive.ts';
import { Announcer } from '../../../core/announcer.ts';
import type { InboxTask } from '../../../core/generated/notifications.types.ts';
import { InboxService, type AssigneeKind } from '../../../core/inbox.service.ts';
import { InboxStore } from '../../../core/inbox.store.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import { ReviewContextStore } from '../../../core/review-context.store.ts';
import { SessionStore } from '../../../core/session.store.ts';
import { reasonOf } from '../../../panels/inbox/inbox.model.ts';
import { openStory } from '../../story.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

const TASK_KINDS = ['generic', 'edit', 'review', 'approve'] as const;

/**
 * Inbox › Tasks (EP-25.9; FR-APP-1): the caller's open tasks, oldest due first, each acted on in
 * the pane — only as the task's shape allows:
 *
 * - a task offered to a group or a role is CLAIMED first (first claim wins — a 409 is "someone
 *   took it"); one the caller holds is completed with an outcome;
 * - a REVIEW task (a `reviewPointId`) is never completed here — its verdict is given in MAM at that
 *   point, and closes it — so the pane opens the asset for that review instead;
 * - the holder may forward it, `task:admin` may forward any and cancel one that is not a
 *   workflow's; `task:assign` hands a new one out (New).
 *
 * Every action is the caller's request to Notifications, which authorizes it. The rows are the
 * {@link InboxStore}'s, which the Inbox panel counts too.
 */
@Component({
  selector: 'atlas-tasks-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, FormsModule, CollectionLayout, DataGrid],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('inboxPanel.view.tasks')"
      icon="codicon-tasklist"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="canAssign()"
      [createLabel]="locale.t('inboxPanel.assign')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('inboxPanel.assign') : chosen() ? titleOf(chosen()!) : ''"
      [paneText]="!creating() && chosen()?.title ? '' : false"
      [(filter)]="filter"
      (create)="startCreate()"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <label tools class="check only-overdue">
        <input
          type="checkbox"
          [checked]="inbox.onlyOverdue()"
          (change)="inbox.onlyOverdue.set($any($event.target).checked); load()"
        />
        <span>{{ locale.t('inboxPanel.onlyOverdue') }}</span>
      </label>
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
        [empty]="locale.t('inboxPanel.noTasks')"
        (chosen)="pick($event)"
      />
      @if (creating()) {
        <form detail class="create-form assign" (ngSubmit)="assign()">
          <label>
            <span>{{ locale.t('inboxPanel.assigneeKind') }}</span>
            <select name="kind" [(ngModel)]="newKindOfAssignee">
              @for (k of assigneeKinds; track k) {
                <option [value]="k">{{ locale.t('inboxPanel.assignee.' + k) }}</option>
              }
            </select>
          </label>
          <label>
            <span>{{ locale.t('inboxPanel.assigneeId') }}</span>
            <input name="assignee" [(ngModel)]="newAssignee" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('inboxPanel.taskKind') }}</span>
            <select name="taskKind" [(ngModel)]="newTaskKind">
              @for (k of taskKinds; track k) {
                <option [value]="k">{{ locale.t('inboxPanel.kind.' + k) }}</option>
              }
            </select>
          </label>
          <label>
            <span>{{ locale.t('inboxPanel.taskTitle') }}</span>
            <input
              name="title"
              atlasText
              maxlength="200"
              [(ngModel)]="newTitle"
              autocomplete="off"
            />
          </label>
          <label>
            <span>{{ locale.t('inboxPanel.taskDue') }}</span>
            <input name="due" type="datetime-local" [(ngModel)]="newDue" />
          </label>
          <label>
            <span>{{ locale.t('inboxPanel.taskAsset') }}</span>
            <input name="asset" [(ngModel)]="newAsset" autocomplete="off" />
          </label>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button
            class="primary assign-task"
            type="submit"
            [disabled]="busy() || !newAssignee.trim()"
          >
            {{ locale.t('inboxPanel.assignSubmit') }}
          </button>
        </form>
      } @else if (chosen(); as task) {
        <div detail class="task">
          <dl class="facts">
            <dt>{{ locale.t('inboxPanel.taskKind') }}</dt>
            <dd>{{ locale.t('inboxPanel.kind.' + task.kind) }}</dd>
            <dt>{{ locale.t('grid.assignee') }}</dt>
            <dd>{{ assigneeOf(task) }}</dd>
            @if (task.dueAt) {
              <dt>{{ locale.t('grid.due') }}</dt>
              <dd [class.overdue]="task.overdue">
                {{ when(task.dueAt) }}
                @if (task.overdue) {
                  · {{ locale.t('inboxPanel.overdue') }}
                }
              </dd>
            }
            @if (task.subjectRef; as s) {
              <dt>{{ locale.t('grid.subject') }}</dt>
              <dd class="mono">{{ s.entityType }} {{ s.entityId }}</dd>
            }
          </dl>
          @if (actionError()) {
            <p class="error" role="alert">{{ actionError() }}</p>
          }
          <div class="buttons actions">
            @if (task.assigneeKind !== 'user') {
              <button type="button" class="primary claim" [disabled]="busy()" (click)="claim(task)">
                {{ locale.t('inboxPanel.claim') }}
              </button>
            } @else if (task.reviewPointId) {
              <p class="muted review">
                {{ locale.t('inboxPanel.reviewInMam') }} “{{ task.reviewPointId }}”
              </p>
              @if (task.subjectRef?.entityType === 'asset') {
                <button
                  type="button"
                  class="primary open-review"
                  (click)="openReview(task, task.subjectRef!.entityId)"
                >
                  {{ locale.t('inboxPanel.openAsset') }}
                </button>
              }
            } @else {
              @for (outcome of outcomesOf(task); track outcome; let first = $first) {
                <button
                  type="button"
                  class="outcome"
                  [class.primary]="first"
                  [disabled]="busy()"
                  (click)="complete(task, outcome)"
                >
                  {{ locale.t('inboxPanel.outcome.' + outcome) }}
                </button>
              }
            }
            @if (task.subjectRef?.entityType === 'asset' && !task.reviewPointId) {
              <button
                type="button"
                class="open-asset"
                (click)="openAsset(task.subjectRef!.entityId)"
              >
                <span class="codicon codicon-file-media" aria-hidden="true"></span>
                {{ locale.t('inboxPanel.openAsset') }}
              </button>
            }
            @if (task.subjectRef?.entityType === 'story') {
              <button
                type="button"
                class="open-story"
                (click)="openStory(task.subjectRef!.entityId)"
              >
                <span class="codicon codicon-note" aria-hidden="true"></span>
                {{ locale.t('stories.open') }}
              </button>
            }
            @if (mayCancel(task)) {
              <button
                type="button"
                class="danger cancel-task"
                [disabled]="busy()"
                (click)="cancel(task)"
              >
                {{ locale.t('inboxPanel.cancelTask') }}
              </button>
            }
          </div>
          @if (mayForward(task)) {
            <form class="forward-form" (ngSubmit)="forward(task)">
              <h3 class="pane-header">{{ locale.t('inboxPanel.forward') }}</h3>
              <label>
                <span>{{ locale.t('inboxPanel.assigneeKind') }}</span>
                <select name="forwardKind" [(ngModel)]="forwardKind">
                  @for (k of assigneeKinds; track k) {
                    <option [value]="k">{{ locale.t('inboxPanel.assignee.' + k) }}</option>
                  }
                </select>
              </label>
              <label>
                <span>{{ locale.t('inboxPanel.assigneeId') }}</span>
                <input name="forwardTo" [(ngModel)]="forwardTo" autocomplete="off" />
              </label>
              <div class="buttons">
                <button type="submit" class="forward" [disabled]="busy() || !forwardTo.trim()">
                  {{ locale.t('inboxPanel.forward') }}
                </button>
              </div>
            </form>
          }
        </div>
      }
    </atlas-collection-layout>
  `,
  styleUrls: ['../collection.scss', './inbox.scss'],
})
export class TasksCollection extends CollectionBase<InboxTask> implements OnInit {
  protected readonly inbox = inject(InboxStore);
  private readonly api = inject(InboxService);
  private readonly reviews = inject(ReviewContextStore);
  private readonly session = inject(SessionStore);
  private readonly permissions = inject(PermissionService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly announcer = inject(Announcer);
  readonly rowId = (t: InboxTask): string => t.id;

  protected readonly assigneeKinds: readonly AssigneeKind[] = ['user', 'group', 'role'];
  protected readonly taskKinds = TASK_KINDS;
  protected readonly actionError = signal<string | null>(null);
  protected readonly chosen = computed(() => this.rows().find((t) => t.id === this.selected()));
  /** UX only — Notifications enforces `task:assign` and `task:admin`. */
  protected readonly canAssign = computed(() => {
    this.session.policy();
    return this.permissions.can('task:assign');
  });
  private readonly isTaskAdmin = computed(() => {
    this.session.policy();
    return this.permissions.can('task:admin');
  });

  protected newKindOfAssignee: AssigneeKind = 'user';
  protected newAssignee = '';
  protected newTaskKind: (typeof TASK_KINDS)[number] = 'generic';
  protected newTitle = '';
  protected newDue = '';
  protected newAsset = '';
  protected forwardKind: AssigneeKind = 'user';
  protected forwardTo = '';

  protected readonly columns: readonly GridColumn<InboxTask>[] = [
    {
      key: 'title',
      label: this.locale.t('grid.title'),
      value: (t) => this.titleOf(t),
      // Without a title of its own it is named by its kind, and that is Studio's word.
      text: (t) => (t.title ? '' : false),
    },
    {
      key: 'kind',
      label: this.locale.t('inboxPanel.taskKind'),
      value: (t) => this.locale.t('inboxPanel.kind.' + t.kind),
      width: '8rem',
    },
    {
      key: 'assignee',
      label: this.locale.t('grid.assignee'),
      value: (t) => this.assigneeOf(t),
      width: '12rem',
    },
    {
      key: 'due',
      label: this.locale.t('grid.due'),
      value: (t) => (t.dueAt ? this.when(t.dueAt) : ''),
      sortValue: (t) => t.dueAt ?? '',
      tone: (t) => (t.overdue ? 'danger' : null),
      width: '12rem',
    },
  ];

  /** The store's tasks are the rows — a re-read by the panel, the socket or the timer lands here. */
  private readonly mirror = effect(() => this.rows.set(this.inbox.tasks()));

  override ngOnInit(): void {
    this.inbox.attach(this.destroyRef, { read: false });
    super.ngOnInit();
  }

  protected fetch() {
    return this.inbox.read().pipe(map((inbox) => inbox.tasks));
  }

  protected override errorOf(): string {
    return this.locale.t('inboxPanel.loadError');
  }

  protected pick(task: InboxTask): void {
    this.choose(task);
    this.actionError.set(null);
    this.forwardTo = '';
  }

  protected titleOf(t: InboxTask): string {
    return t.title ?? this.locale.t('inboxPanel.kind.' + t.kind);
  }

  protected assigneeOf(t: InboxTask): string {
    return t.assigneeKind === 'user'
      ? t.assignee
      : `${this.locale.t('inboxPanel.offeredTo.' + t.assigneeKind)} ${t.assignee}`;
  }

  protected outcomesOf(task: InboxTask): readonly string[] {
    return task.kind === 'approve' ? ['approved', 'rejected'] : ['done'];
  }

  /** The holder may pass a task on; an admin may pass any. A review task waits for its verdict. */
  protected mayForward(task: InboxTask): boolean {
    if (task.reviewPointId) return false;
    const mine = task.assigneeKind === 'user' && task.assignee === this.session.userId();
    return mine || this.isTaskAdmin();
  }

  /** An admin cancels a task — never a workflow's, which only its workflow ends. */
  protected mayCancel(task: InboxTask): boolean {
    return this.isTaskAdmin() && task.workflowInstanceId === undefined;
  }

  protected assign(): void {
    const assignee = this.newAssignee.trim();
    if (!assignee || this.busy()) return;
    const due = this.newDue ? new Date(this.newDue) : undefined;
    const asset = this.newAsset.trim();
    this.busy.set(true);
    this.createError.set(null);
    this.api
      .createTask({
        assignee,
        assigneeKind: this.newKindOfAssignee,
        kind: this.newTaskKind,
        ...(this.newTitle.trim() ? { title: this.newTitle.trim() } : {}),
        ...(due && !Number.isNaN(due.getTime()) ? { dueAt: due.toISOString() } : {}),
        ...(asset ? { subjectRef: { entityType: 'asset', entityId: asset } } : {}),
      })
      .subscribe({
        next: () => {
          this.newAssignee = '';
          this.newTitle = '';
          this.newDue = '';
          this.newAsset = '';
          this.busy.set(false);
          this.creating.set(false);
          this.announcer.say(this.locale.t('inboxPanel.done.assigned'));
          // Handed out — usually to someone else, so not a row here: the inbox is read again.
          this.load();
        },
        error: (err: unknown) =>
          this.createFailed(reasonOf(err) ?? this.locale.t('inboxPanel.actionError')),
      });
  }

  protected forward(task: InboxTask): void {
    const to = this.forwardTo.trim();
    if (!to || this.busy()) return;
    this.act(
      this.api.forward(task.id, to, this.forwardKind),
      'inboxPanel.completeRefused',
      'forwarded',
    );
  }

  protected cancel(task: InboxTask): void {
    this.act(this.api.cancel(task.id), 'inboxPanel.completeRefused', 'cancelled');
  }

  protected claim(task: InboxTask): void {
    this.act(this.api.claim(task.id), 'inboxPanel.claimTaken', 'claimed');
  }

  protected complete(task: InboxTask, outcome: string): void {
    this.act(this.api.complete(task.id, outcome), 'inboxPanel.completeRefused', 'completed');
  }

  /** A review task opens its asset FOR that review (EP-24.7): the point, and whether it approves. */
  protected openReview(task: InboxTask, assetId: string): void {
    if (task.reviewPointId)
      this.reviews.open(assetId, {
        reviewPointId: task.reviewPointId,
        approving: task.approving !== false,
      });
    this.openAsset(assetId);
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

  /**
   * A task action, then the inbox again; a 409 is the server's word on why not. What was done is
   * spoken (WCAG 4.1.3): the row it acted on may leave the list, and nothing else says so.
   */
  private act(
    request: ReturnType<InboxService['claim']>,
    conflictKey: string,
    done: 'claimed' | 'completed' | 'forwarded' | 'cancelled',
  ): void {
    this.busy.set(true);
    this.actionError.set(null);
    request.subscribe({
      next: () => {
        this.busy.set(false);
        this.forwardTo = '';
        this.announcer.say(this.locale.t('inboxPanel.done.' + done));
        this.load();
      },
      error: (err: unknown) => {
        this.busy.set(false);
        this.actionError.set(
          err instanceof HttpErrorResponse && err.status === 409
            ? this.locale.t(conflictKey)
            : (reasonOf(err) ?? this.locale.t('inboxPanel.actionError')),
        );
        this.load();
      },
    });
  }
}
