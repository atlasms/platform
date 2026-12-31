import { Injectable, inject, signal } from '@angular/core';
import { tap } from 'rxjs';
import { ApiClient } from './api-client.ts';
import type { ExportProfile, ExportProfileInput } from './generated/scheduling.types.ts';
import { SchedulingOperations as ops } from './generated/scheduling.operations.ts';

/**
 * The channel's export profiles, through the gateway (EP-31.10): the control rooms a schedule can be
 * sent to, and how each one's playout opens the files. Read under `schedule:read`, written under
 * `schedule:admin`. A change names the `version` it was read at; a 409 that is not about the name
 * means someone changed the profile first, and the answer is a reload, never a retry.
 */
@Injectable({ providedIn: 'root' })
export class ExportProfilesService {
  private readonly api = inject(ApiClient);
  private readonly writes = signal(0);

  /**
   * Moves with every profile written from this Studio. Nothing announces one live (its only event is
   * its audit record), so a screen that offers profiles reads them again when this moves.
   */
  readonly revision = this.writes.asReadonly();

  /** By name. */
  list() {
    return this.api.call(ops.listExportProfiles).as<ExportProfile[]>();
  }

  create(body: ExportProfileInput) {
    return this.api.call(ops.createExportProfile, { body }).as<ExportProfile>().pipe(this.moved());
  }

  /** The profile, whole, over `version`. */
  replace(id: string, version: number, body: ExportProfileInput) {
    return this.api
      .call(ops.updateExportProfile, { params: { id }, query: { version }, body })
      .as<ExportProfile>()
      .pipe(this.moved());
  }

  remove(id: string, version: number) {
    return this.api
      .call(ops.deleteExportProfile, { params: { id }, query: { version } })
      .as<void>()
      .pipe(this.moved());
  }

  private moved<T>() {
    return tap<T>(() => this.writes.update((n) => n + 1));
  }
}
