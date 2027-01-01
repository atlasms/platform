// The event → notification pipeline (EP-25.5; notifications.md §13e), routed as decided on
// 2026-10-18:
//
// | event                | type                  | to                                        |
// |----------------------|-----------------------|-------------------------------------------|
// | `asset.approved`     | `asset.approved`      | the asset's creator                       |
// | `asset.rejected`     | `asset.rejected`      | the asset's creator                       |
// | `asset.expired`      | `asset.re-review-due` | whoever approved it last                  |
// | `transcode.failed`   | `transcode.failed`    | whoever asked for the transcode           |
// | `message.sent`       | `message.mention`     | a user @-mentioned who can read it        |
// | `story.updated`      | `story.assigned`      | whoever it was given to (EP-38.2)         |
// | `story.updated`      | `story.returned`      | whoever has it, when it is sent back      |
//
// Every recipient is RE-CHECKED before anything is written: their policy (IAM's, as for a request)
// must let them read the subject — an asset in its category, owned by its creator — or they are
// told nothing (notifications.md §10: a notification must not reveal what its reader cannot see).
// Someone with no policy — a service id, a user since disabled — is told nothing. A mention reaches
// only someone the message is to, by name or through a group they are in now.
//
// One transaction per event: the seen-mark, every notification row and its `notification.raised`.
// The type as the channel has it decides whether anything is raised (`enabled`), its severity and
// its title in every locale; a person's own preference is EP-25.6's (`wants`).

import {
  envelopeShapeErrors,
  ulid,
  validatePayload,
  type EntityRef,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import type { Message as BrokerMessage } from '@atlas/messaging';
import { canEnforce, type EffectivePolicy, type ResourceContext } from '@atlas/policy';
import { Conflict, Forbidden, ValidationError } from '@atlas/service-kit';
import { delta } from '@atlas/contracts';
import type { Notification } from './inbox.ts';
import {
  ALERT_AUDIENCE,
  BUILT_IN_TYPES,
  LOCALES,
  parseOverride,
  render,
  resolveType,
  type ResolvedType,
  type TypeOverride,
} from './notification-types.ts';
import { isOn } from './preferences.ts';
import type { PrincipalSource } from './principals.ts';
import { inboxChanged, outboxRecord } from './record.ts';
import type { InboxStore } from './store.ts';
import type { ActingCaller } from './task-actions.ts';

export type RaiseOutcome = 'applied' | 'duplicate' | 'skipped';

export interface PipelineOptions {
  store: InboxStore;
  /** A recipient's compiled policy, from IAM — undefined for someone with none. Required. */
  policyFor: (userId: string) => Promise<EffectivePolicy | undefined> | EffectivePolicy | undefined;
  /** For mentions: whether the mentioned person is in a group the message is to. */
  principals?: PrincipalSource;
  /** A person's own choice for a type (EP-25.6); absent, the type's default holds. */
  wants?: (channelId: string, userId: string, type: ResolvedType) => Promise<boolean>;
  now?: () => Date;
}

/** `@` and a user id (a ULID) — how a message names someone it means. */
const MENTION = /@([0-9A-HJKMNP-TV-Z]{26})\b/g;

export class NotificationPipeline {
  private readonly store: InboxStore;
  private readonly policyFor: PipelineOptions['policyFor'];
  private readonly principals: PrincipalSource | undefined;
  private readonly wants: NonNullable<PipelineOptions['wants']>;
  private readonly now: () => Date;

  constructor(options: PipelineOptions) {
    this.store = options.store;
    this.policyFor = options.policyFor;
    this.principals = options.principals;
    // A person's own choice (EP-25.6): mandatory always; otherwise theirs, else the default.
    this.wants =
      options.wants ??
      (async (channelId, userId, type) =>
        isOn(type, await this.store.preferences(channelId, userId)));
    this.now = options.now ?? (() => new Date());
  }

  // --- the registry, as a channel has it ---------------------------------------------------------

  /** Every type, as it applies in the channel — any authenticated caller (preferences read it). */
  async types(channelId: string): Promise<ResolvedType[]> {
    const overrides = new Map(
      (await this.store.typeOverrides(channelId)).map((o) => [o.key, o] as const),
    );
    return Object.values(BUILT_IN_TYPES).map((b) => resolveType(b, overrides.get(b.key)));
  }

  async type(channelId: string, key: string): Promise<ResolvedType | undefined> {
    return (await this.types(channelId)).find((t) => t.key === key);
  }

  /**
   * An operator's change to one type in their channel — `config:admin` there (the registry is
   * configuration, as transcode profiles are), a compare-and-set on the override's `version` (0 for
   * the first), audited.
   */
  async putType(
    caller: ActingCaller,
    key: string,
    ifVersion: number,
    body: Record<string, unknown>,
  ): Promise<ResolvedType> {
    const decision = canEnforce(caller.policy, 'config:admin', { channelId: caller.channelId });
    if (!decision.allowed) throw new Forbidden(decision.reason ?? 'missing config:admin');
    const fields = parseOverride(key, body);
    const before = (await this.store.typeOverrides(caller.channelId)).find((o) => o.key === key);
    if ((before?.version ?? 0) !== ifVersion)
      throw new Conflict(
        `notification type ${key} is at version ${before?.version ?? 0}, not ${ifVersion}`,
      );
    const after: TypeOverride = {
      key,
      channelId: caller.channelId,
      ...fields,
      version: ifVersion + 1,
      updatedBy: caller.userId,
      updatedAt: this.now().toISOString(),
    };
    const chain = {
      actor: { kind: 'user' as const, id: caller.userId },
      ...(caller.correlationId !== undefined ? { correlationId: caller.correlationId } : {}),
    };
    await this.store.transaction(async (tx) => {
      if (!(await tx.putTypeOverride(after, ifVersion)))
        throw new Conflict(`notification type ${key} changed under you — read it again`);
      await tx.enqueue(
        outboxRecord(
          'audit.recorded',
          caller.channelId,
          {
            entityType: 'notification-type',
            entityId: `${caller.channelId}:${key}`,
            revision: after.version,
            action: 'notification-type.updated',
            origin: { service: 'notifications' },
            delta: delta(before ? { ...before } : undefined, { ...after }),
          } satisfies EventPayloads['audit.recorded'],
          chain,
        ),
      );
    });
    return resolveType(BUILT_IN_TYPES[key]!, after);
  }

  // --- consumers ---------------------------------------------------------------------------------

  async consumeAssetApproved(msg: BrokerMessage): Promise<RaiseOutcome> {
    const e = this.envelopeOf<EventPayloads['asset.approved']>(msg, 'asset.approved');
    const p = e.payload;
    if (p.automatic === true || p.createdBy === undefined) return 'skipped'; // nobody asked
    return this.raise(
      msg,
      e,
      'asset.approved',
      [p.createdBy],
      assetRef(p.assetId),
      assetRead(e.channelId, p),
      {
        approver: p.approver,
      },
    );
  }

  async consumeAssetRejected(msg: BrokerMessage): Promise<RaiseOutcome> {
    const e = this.envelopeOf<EventPayloads['asset.rejected']>(msg, 'asset.rejected');
    const p = e.payload;
    if (p.createdBy === undefined) return 'skipped';
    return this.raise(
      msg,
      e,
      'asset.rejected',
      [p.createdBy],
      assetRef(p.assetId),
      assetRead(e.channelId, p),
      {
        reason: p.reason,
        ...(p.rejectedBy !== undefined ? { rejectedBy: p.rejectedBy } : {}),
      },
    );
  }

  async consumeAssetExpired(msg: BrokerMessage): Promise<RaiseOutcome> {
    const e = this.envelopeOf<EventPayloads['asset.expired']>(msg, 'asset.expired');
    const p = e.payload;
    if (p.priorApprover === undefined) return 'skipped'; // nobody to tell
    return this.raise(
      msg,
      e,
      'asset.re-review-due',
      [p.priorApprover],
      assetRef(p.assetId),
      assetRead(e.channelId, p),
      {},
    );
  }

  async consumeTranscodeFailed(msg: BrokerMessage): Promise<RaiseOutcome> {
    const e = this.envelopeOf<EventPayloads['transcode.failed']>(msg, 'transcode.failed');
    const p = e.payload;
    if (p.requestedBy === undefined) return 'skipped';
    // MTS does not know the asset's category: a reader narrowed to categories is not told, which is
    // the strict check failing closed rather than a reader told about an asset they cannot open.
    return this.raise(
      msg,
      e,
      'transcode.failed',
      [p.requestedBy],
      assetRef(p.assetId),
      { permission: 'asset:read', resource: { channelId: e.channelId, type: 'asset' } },
      { error: p.error.message },
    );
  }

  /**
   * `alert.raised` → ONE notification for everyone who holds `ops:read` in the channel, resolved to
   * its readers when an inbox is read (decided 2026-10-18), as a role's task is: someone granted
   * operations later sees the alert, someone who lost it does not. Holding `ops:read` is the read
   * check — it is the permission the log reads alerts under. Its severity is the alert's own.
   */
  async consumeAlertRaised(msg: BrokerMessage): Promise<RaiseOutcome> {
    const e = this.envelopeOf<EventPayloads['alert.raised']>(msg, 'alert.raised');
    const p = e.payload;
    const type = await this.type(e.channelId, 'alert');
    if (!type?.enabled) return 'skipped';
    const vars = { message: p.message, source: p.source, kind: p.kind };
    const titles = Object.fromEntries(LOCALES.map((l) => [l, render(type.title[l], vars)]));
    let outcome: RaiseOutcome = 'applied';
    await this.store.transaction(async (tx) => {
      if (!(await tx.markSeen(msg.id))) {
        outcome = 'duplicate';
        return;
      }
      await tx.insertShared({
        id: ulid(),
        channelId: e.channelId,
        type: 'alert',
        severity: p.severity,
        ...(p.subjectRef !== undefined ? { subjectRef: p.subjectRef } : {}),
        title: titles['en']!,
        titles,
        createdAt: this.now().toISOString(),
        audience: { permission: ALERT_AUDIENCE },
      });
    });
    return outcome;
  }

  /**
   * `workflow.task.escalated` → `task.escalated` (EP-34.6, decided 2026-12-06): to the escalation's
   * target, else to the task's own assignee — a person directly, a role or a group as ONE shared
   * notification resolved when an inbox is read, as their tasks are. Both actions notify; nothing
   * moves the task. A task not here YET is thrown to the broker (its `workflow.task.created` rides
   * another durable); one already closed is skipped — nobody is to work on it.
   */
  async consumeTaskEscalated(msg: BrokerMessage): Promise<RaiseOutcome> {
    const e = this.envelopeOf<EventPayloads['workflow.task.escalated']>(
      msg,
      'workflow.task.escalated',
    );
    const p = e.payload;
    const task = await this.store.task(p.taskId);
    if (!task || task.channelId !== e.channelId) {
      throw new Error(`task ${p.taskId} is not here yet`);
    }
    if (task.state === 'done' || task.state === 'cancelled') return 'skipped';
    const to = p.to ?? { kind: task.assigneeKind, id: task.assignee };
    const ref: EntityRef = { entityType: 'task', entityId: task.id };
    const vars = { task: task.title ?? task.kind };
    const kind = to.kind;
    if (kind === 'user') {
      // The asset is named by id only; reading it is the strict check, as for a failed transcode —
      // BMS does not know its category, so a reader narrowed to categories is not told.
      return this.raise(
        msg,
        e,
        'task.escalated',
        [to.id],
        ref,
        p.assetId !== undefined
          ? { permission: 'asset:read', resource: { channelId: e.channelId, type: 'asset' } }
          : undefined,
        vars,
      );
    }
    const type = await this.type(e.channelId, 'task.escalated');
    if (!type?.enabled) return 'skipped';
    const titles = Object.fromEntries(LOCALES.map((l) => [l, render(type.title[l], vars)]));
    let outcome: RaiseOutcome = 'applied';
    await this.store.transaction(async (tx) => {
      if (!(await tx.markSeen(msg.id))) {
        outcome = 'duplicate';
        return;
      }
      await tx.insertShared({
        id: ulid(),
        channelId: e.channelId,
        type: 'task.escalated',
        severity: type.severity,
        subjectRef: ref,
        title: titles['en']!,
        titles,
        createdAt: this.now().toISOString(),
        audience: { principal: { kind, id: to.id } },
      });
    });
    return outcome;
  }

  /**
   * `story.updated` → the person who has it, when it was given to them or sent back to them
   * (EP-38.2). Most changes to a story are neither, and nobody is told what they did themselves.
   */
  async consumeStoryUpdated(msg: BrokerMessage): Promise<RaiseOutcome> {
    const e = this.envelopeOf<EventPayloads['story.updated']>(msg, 'story.updated');
    const p = e.payload;
    if (p.deleted === true || p.assignee === undefined || p.assignee === p.by) return 'skipped';
    const type = p.changed?.includes('assignee')
      ? 'story.assigned'
      : p.reason !== undefined
        ? 'story.returned'
        : undefined;
    if (type === undefined) return 'skipped';
    return this.raise(
      msg,
      e,
      type,
      [p.assignee],
      { entityType: 'story', entityId: p.storyId },
      { permission: 'news:read', resource: { channelId: e.channelId } },
      { story: p.slug, reason: p.reason },
    );
  }

  /** `@<userId>` in a message → that person, when the message is theirs to read. */
  async consumeMessageSent(msg: BrokerMessage): Promise<RaiseOutcome> {
    const e = this.envelopeOf<EventPayloads['message.sent']>(msg, 'message.sent');
    const p = e.payload;
    const mentioned = new Set([...p.body.matchAll(MENTION)].map((m) => m[1]!));
    mentioned.delete(p.from);
    if (mentioned.size === 0) return 'skipped';
    const readers: string[] = [];
    for (const userId of mentioned) if (await this.readsMessage(userId, p.to)) readers.push(userId);
    if (readers.length === 0) return 'skipped';
    return this.raise(
      msg,
      e,
      'message.mention',
      readers,
      { entityType: 'message', entityId: p.id },
      undefined,
      {
        from: p.from,
      },
    );
  }

  // --- the one write -----------------------------------------------------------------------------

  private async raise(
    msg: BrokerMessage,
    envelope: Pick<Envelope, 'channelId' | 'messageId' | 'correlationId'>,
    key: string,
    recipients: string[],
    subjectRef: EntityRef,
    read: { permission: string; resource: ResourceContext } | undefined,
    vars: Record<string, string | undefined>,
  ): Promise<RaiseOutcome> {
    const type = await this.type(envelope.channelId, key);
    if (!type?.enabled) return 'skipped';
    const titles = Object.fromEntries(LOCALES.map((l) => [l, render(type.title[l], vars)]));
    const at = this.now().toISOString();
    const notifications: Notification[] = [];
    for (const userId of new Set(recipients)) {
      const policy = await this.policyFor(userId);
      if (!policy) continue; // a service, or someone IAM no longer has
      if (read && !canEnforce(policy, read.permission, read.resource).allowed) continue;
      if (!type.mandatory && !(await this.wants(envelope.channelId, userId, type))) continue;
      notifications.push({
        id: ulid(),
        channelId: envelope.channelId,
        userId,
        type: key,
        severity: type.severity,
        subjectRef,
        title: titles['en']!,
        titles,
        read: false,
        createdAt: at,
      });
    }
    if (notifications.length === 0) return 'skipped';
    let outcome: RaiseOutcome = 'applied';
    await this.store.transaction(async (tx) => {
      if (!(await tx.markSeen(msg.id))) {
        outcome = 'duplicate';
        return;
      }
      for (const n of notifications) {
        await tx.insertNotification(n);
        await tx.enqueue(
          outboxRecord(
            'notification.raised',
            n.channelId,
            {
              id: n.id,
              userId: n.userId,
              type: n.type,
              severity: n.severity,
              ...(n.subjectRef !== undefined ? { subjectRef: n.subjectRef } : {}),
              ...(n.title !== undefined ? { title: n.title } : {}),
              createdAt: n.createdAt,
            } satisfies EventPayloads['notification.raised'],
            {
              actor: { kind: 'service', id: 'notifications' },
              correlationId: envelope.correlationId ?? envelope.messageId,
              causationId: envelope.messageId,
            },
          ),
        );
        // EP-25.7: live to the one person it was raised for.
        for (const record of inboxChanged(
          n.channelId,
          [n.userId],
          { kind: 'notification', id: n.id, at: n.createdAt },
          {
            actor: { kind: 'service', id: 'notifications' },
            correlationId: envelope.correlationId ?? envelope.messageId,
            causationId: envelope.messageId,
          },
        ))
          await tx.enqueue(record);
      }
    });
    return outcome;
  }

  /** Is the message theirs to read — to them by name, or to a group they are in now? */
  private async readsMessage(
    userId: string,
    to: EventPayloads['message.sent']['to'],
  ): Promise<boolean> {
    if (to.some((r) => r.kind === 'user' && r.id === userId)) return true;
    const groups = to.filter((r) => r.kind === 'group').map((r) => r.id);
    if (groups.length === 0 || !this.principals) return false;
    // IAM away: thrown to the broker, which redelivers — a mention is not dropped for an outage.
    const theirs = await this.principals.principalsOf(userId);
    return theirs.some((p) => p.kind === 'group' && groups.includes(p.id));
  }

  private envelopeOf<P extends object>(msg: BrokerMessage, type: string): Envelope<P> {
    const shape = envelopeShapeErrors(msg.body);
    if (!shape.valid)
      throw new ValidationError(`message ${msg.id} on ${msg.subject} is not an envelope`);
    const envelope = msg.body as Envelope;
    if (envelope.type !== type)
      throw new ValidationError(`message ${msg.id} is a ${envelope.type}, not a ${type}`);
    const payload = validatePayload(type, envelope.payload);
    if (!payload.valid)
      throw new ValidationError(
        `message ${msg.id} payload does not match ${type}: ${payload.errors
          .map((x) => `${x.path} ${x.message}`)
          .join('; ')}`,
      );
    return envelope as Envelope<P>;
  }
}

const assetRef = (assetId: string): EntityRef => ({ entityType: 'asset', entityId: assetId });

/** Read the asset as MAM would let them: in its category, owned by its creator. */
function assetRead(
  channelId: string,
  p: { categoryPath?: string; createdBy?: string },
): { permission: string; resource: ResourceContext } {
  return {
    permission: 'asset:read',
    resource: {
      channelId,
      type: 'asset',
      ...(p.categoryPath !== undefined ? { categoryPath: p.categoryPath } : {}),
      ...(p.createdBy !== undefined ? { ownerId: p.createdBy } : {}),
    },
  };
}
