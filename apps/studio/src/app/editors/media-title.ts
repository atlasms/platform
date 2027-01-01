import { ChangeDetectionStrategy, Component, effect, inject, input, signal } from '@angular/core';
import { ContentText } from '../core/content-text.directive.ts';
import type { Asset } from '../core/generated/mam.types.ts';
import { AssetsService } from '../core/assets.service.ts';

/**
 * What a media item is called, by its id. Newsroom keeps no title, since who may read one is MAM's
 * to decide (newsroom.md §13d): it is asked for as the person who is looking, and where they may
 * not read it the id stands.
 */
@Component({
  selector: 'atlas-media-title',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText],
  template: `
    @if (asset(); as a) {
      <bdi [atlasText]="a">{{ a.title }}</bdi>
    } @else {
      <code>{{ assetId() }}</code>
    }
  `,
})
export class MediaTitle {
  readonly assetId = input.required<string>();

  private readonly assets = inject(AssetsService);
  protected readonly asset = signal<Asset | null>(null);

  constructor() {
    effect((onCleanup) => {
      const id = this.assetId();
      this.asset.set(null);
      const reading = this.assets.get(id).subscribe({
        next: (asset) => this.asset.set(asset),
        error: () => undefined,
      });
      onCleanup(() => reading.unsubscribe());
    });
  }
}
