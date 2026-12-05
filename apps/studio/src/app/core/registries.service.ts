import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { ApiClient } from './api-client.ts';
import type {
  MediaTypeEntry,
  MediaTypeInput,
  MediaTypeRegistry,
  MediaTypeReplace,
} from './generated/mam.types.ts';
import { MamOperations as mam } from './generated/mam.operations.ts';

/**
 * A Tier-1 registry as the generic view sees it (EP-33.4; configuration-and-reference-data.md §12):
 * the kinds (Tier-0 handlers) an entry may have, and its entries. Every registry an owner serves at
 * `/registries/<name>` answers this shape, so the view needs no knowledge of what a kind does.
 */
export type Registry = MediaTypeRegistry;
export type RegistryEntry = MediaTypeEntry;
export type RegistryEntryInput = MediaTypeInput;
export type RegistryEntryReplace = MediaTypeReplace;

/** One registry Studio can administer: its name, its title, and its owner's operations. */
export interface RegistryClient {
  readonly name: string;
  readonly titleKey: string;
  list(): Observable<Registry>;
  create(input: RegistryEntryInput): Observable<RegistryEntry>;
  replace(key: string, body: RegistryEntryReplace): Observable<RegistryEntry>;
}

/**
 * The registries Studio administers generically. A later registry (AI capabilities, human-task
 * templates) is one more entry here, pointing at its owner's operations — the view and the editor
 * do not change.
 */
@Injectable({ providedIn: 'root' })
export class RegistriesService {
  private readonly api = inject(ApiClient);

  readonly registries: readonly RegistryClient[] = [
    {
      name: 'media-type',
      titleKey: 'registries.names.media-type',
      list: () => this.api.call(mam.getMediaTypeRegistry).as<Registry>(),
      create: (input) => this.api.call(mam.createMediaType, { body: input }).as<RegistryEntry>(),
      replace: (key, body) =>
        this.api.call(mam.replaceMediaType, { params: { key }, body }).as<RegistryEntry>(),
    },
  ];

  client(name: string): RegistryClient | undefined {
    return this.registries.find((r) => r.name === name);
  }
}
