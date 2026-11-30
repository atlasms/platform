import { Injectable, inject } from '@angular/core';
import { map } from 'rxjs';
import { ApiClient } from './api-client.ts';
import type { NotificationType } from './generated/notifications.types.ts';
import { NotificationsOperations as ops } from './generated/notifications.operations.ts';

/** What a channel may change about a type (EP-25.5): never its event or who it goes to. */
export interface NotificationTypeChange {
  severity?: NotificationType['severity'];
  enabled?: boolean;
  defaultOn?: boolean;
  mandatory?: boolean;
  title?: NotificationType['title'];
}

/**
 * The notification-type registry (EP-25.5): the built-in types are code — the event that raises
 * each and who it goes to — and a channel overrides the rest under `config:admin`: its title per
 * language, severity, whether it is on, on by default, or mandatory. Compare-and-set on the
 * override's version (0 before the first).
 */
@Injectable({ providedIn: 'root' })
export class NotificationTypesService {
  private readonly api = inject(ApiClient);

  list() {
    return this.api
      .call(ops.listNotificationTypes)
      .as<{ items: NotificationType[] }>()
      .pipe(map((page) => page.items));
  }

  put(key: string, version: number, change: NotificationTypeChange) {
    return this.api
      .call(ops.putNotificationType, { params: { key }, query: { version }, body: change })
      .as<NotificationType>();
  }
}
