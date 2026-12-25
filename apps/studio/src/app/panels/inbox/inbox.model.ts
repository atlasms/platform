import { HttpErrorResponse } from '@angular/common/http';
import type {
  Message,
  MessageRecipient,
  Notification,
} from '../../core/generated/notifications.types.ts';

/**
 * `user-1, #g-desk` → recipients: a bare id is a user, `#` names a group. Null when nothing or
 * something unreadable is given — the server is the authority on whether they exist.
 */
export function parseRecipients(text: string): MessageRecipient[] | null {
  const parts = text
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const out: MessageRecipient[] = [];
  for (const p of parts) {
    const group = p.startsWith('#');
    const id = group ? p.slice(1) : p;
    if (id === '') return null;
    out.push({ kind: group ? 'group' : 'user', id });
  }
  return out;
}

/** The service's own words for a refusal, when it gave any. */
export function reasonOf(err: unknown): string | null {
  if (!(err instanceof HttpErrorResponse)) return null;
  const body = err.error as { detail?: unknown; message?: unknown } | null;
  const text = body?.detail ?? body?.message;
  return typeof text === 'string' ? text : null;
}

export function recipientsOf(m: Message): string {
  return m.to.map((r) => (r.kind === 'group' ? `#${r.id}` : r.id)).join(', ');
}

/** A notification's mark: VS Code's status icons, coloured by the severity's token. */
export function severityIcon(severity: Notification['severity']): string {
  return severity === 'critical'
    ? 'codicon-error'
    : severity === 'warning'
      ? 'codicon-warning'
      : 'codicon-info';
}
