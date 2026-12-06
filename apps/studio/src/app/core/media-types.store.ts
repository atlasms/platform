import { Injectable, inject, signal } from '@angular/core';
import { ApiClient } from './api-client.ts';
import { MamOperations as mam } from './generated/mam.operations.ts';
import { SessionStore } from './session.store.ts';

/** A media type as the reference snapshot carries it — the channel's ENABLED ones. */
export interface MediaTypeRef {
  key: string;
  kind: string;
  labels?: Record<string, string>;
  sortOrder?: number;
}

/** The handlers, which every key that names one behaves as (configuration §12). */
const HANDLERS = new Set(['video', 'audio', 'image', 'document', 'live-event', 'other']);

/** The gateway's aggregate: each owner's snapshot under its service name (EP-08.5). */
interface Aggregate {
  services?: { mam?: { registries?: Record<string, MediaTypeRef[]> } };
}

/**
 * The channel's media types, from the reference snapshot (EP-33.4) — what a picker offers, and the
 * HANDLER an asset's media type behaves as: a channel's `promo` of video edits as video. Read once,
 * on first use; a failed read leaves the handlers alone in effect, which is what every asset written
 * before the registry has.
 */
@Injectable({ providedIn: 'root' })
export class MediaTypesStore {
  private readonly api = inject(ApiClient);
  private readonly session = inject(SessionStore);
  /** The channel the entries are for: a switch (EP-30.4) reads the new channel's. */
  private requestedFor: string | null | undefined;

  readonly entries = signal<readonly MediaTypeRef[]>([]);

  /** Load the snapshot's media types — once per channel. */
  ensure(): void {
    const channel = this.session.channelId();
    if (this.requestedFor === channel) return;
    this.requestedFor = channel;
    this.entries.set([]);
    this.api
      .call(mam.getReferenceSnapshot)
      .as<Aggregate>()
      .subscribe({
        next: (snapshot) => {
          if (this.requestedFor !== channel) return; // switched while it was in flight
          this.entries.set(snapshot.services?.mam?.registries?.['media-type'] ?? []);
        },
        error: () => this.entries.set([]),
      });
  }

  /** The handler a media type behaves as: its entry's, else the key itself if it names one. */
  handlerOf(mediaType: string): string | undefined {
    const entry = this.entries().find((e) => e.key === mediaType);
    if (entry) return entry.kind;
    if (HANDLERS.has(mediaType)) return mediaType;
    return mediaType === 'photo' ? 'image' : undefined;
  }

  /** What a picker offers: the enabled keys, in the registry's order — the handlers until loaded. */
  keys(): string[] {
    const entries = this.entries();
    return entries.length > 0 ? entries.map((e) => e.key) : ['video', 'audio', 'image', 'document'];
  }
}
