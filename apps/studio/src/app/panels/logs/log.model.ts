import type { AuditEvent, LogQuery } from '../../core/generated/logging.types.ts';
import type { EditorStore } from '../../workbench/editor.store.ts';

/** What an audit record is about, when the entry is one. */
export interface Audited {
  entityType: string;
  entityId: string;
  action: string;
  revision: number;
}

export function auditedOf(e: AuditEvent): Audited | undefined {
  if (e.type !== 'audit.recorded') return undefined;
  const p = e.payload as Partial<Audited> | null;
  if (!p || typeof p.entityType !== 'string' || typeof p.entityId !== 'string') return undefined;
  return {
    entityType: p.entityType,
    entityId: p.entityId,
    action: typeof p.action === 'string' ? p.action : '',
    revision: typeof p.revision === 'number' ? p.revision : 0,
  };
}

/** Open one entity's history as an editor tab (`history:<type>/<id>`). */
export function openHistory(editors: EditorStore, entityType: string, entityId: string): void {
  editors.open({
    type: 'history',
    resourceId: `${entityType}/${entityId}`,
    title: `${entityType} ${entityId}`,
    icon: 'codicon-history',
  });
}

/** The log browse's filter as the person typed it. */
export interface LogFilter {
  types: string;
  correlationId: string;
  actorId: string;
  /** `datetime-local` values, the browser's zone. */
  from: string;
  to: string;
}

export const NO_LOG_FILTER: LogFilter = {
  types: '',
  correlationId: '',
  actorId: '',
  from: '',
  to: '',
};

/** A `datetime-local` value (the browser's zone) as an instant; '' when empty or not a time. */
function instant(local: string): string {
  if (!local) return '';
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

/** The filter as logging reads it — only what was given. */
export function logQuery(f: LogFilter, limit = 50): LogQuery {
  const types = f.types
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '');
  const from = instant(f.from);
  const to = instant(f.to);
  return {
    limit,
    ...(types.length > 0 ? { types } : {}),
    ...(f.correlationId.trim() ? { correlationId: f.correlationId.trim() } : {}),
    ...(f.actorId.trim() ? { actorId: f.actorId.trim() } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
}
