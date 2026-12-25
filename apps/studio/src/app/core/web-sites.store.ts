import { Injectable, inject, signal } from '@angular/core';
import type { Subscription } from 'rxjs';
import type { WebTarget } from './generated/integration.types.ts';
import { WebConnectorService } from './web-connector.service.ts';

const byName = (a: WebTarget, b: WebTarget): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/**
 * The channel's web sites (EP-37.10), one copy for every view that shows them: the feeds panel's
 * list, each category tab's site picker. Integration announces no event when a site changes, so a
 * view used to keep the list it read when it opened — a site showed *No secret* in the panel after
 * its own tab had issued one, and an open category tab offered the sites as they were (#766).
 *
 * Now the views read this store, and a write this Studio makes puts its answer here: a created
 * site, a saved one, one whose secret was just issued. A change made elsewhere — another person,
 * another tab — still shows at the next read, which every view asks for when it opens. The side bar
 * is re-created on a channel switch (EP-30.4), so the next read is the new channel's.
 */
@Injectable({ providedIn: 'root' })
export class WebSitesStore {
  private readonly api = inject(WebConnectorService);

  private readonly _sites = signal<WebTarget[]>([]);
  /** The sites, by name. */
  readonly sites = this._sites.asReadonly();
  private readonly _loaded = signal(false);
  /** A read has answered (an empty list is a real answer only then). */
  readonly loaded = this._loaded.asReadonly();
  private readonly _failed = signal(false);
  /** The last read was refused or failed — without `feed:read`, say; what is shown stands. */
  readonly failed = this._failed.asReadonly();

  private inFlight: Subscription | undefined;

  /** Read the sites again. The newest read wins; an older one still in flight is dropped. */
  load(): void {
    this.inFlight?.unsubscribe();
    this.inFlight = this.api.sites().subscribe({
      next: (sites) => {
        this._sites.set([...sites].sort(byName));
        this._loaded.set(true);
        this._failed.set(false);
      },
      error: () => this._failed.set(true),
    });
  }

  /** A site as Integration just answered for it — created, saved or re-read — replaces its copy. */
  put(site: WebTarget): void {
    this._sites.update((sites) => [...sites.filter((s) => s.id !== site.id), site].sort(byName));
  }
}
