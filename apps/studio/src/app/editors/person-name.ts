import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { LocaleService } from '../core/locale.service.ts';
import { NamesStore } from '../core/names.store.ts';

/** A person by their id: "you", their name where this session may read it, or the id (EP-38.9). */
@Component({
  selector: 'atlas-person',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (name(); as n) {
      <bdi>{{ n }}</bdi>
    } @else {
      <code>{{ userId() }}</code>
    }
  `,
})
export class PersonName {
  readonly userId = input.required<string>();

  private readonly names = inject(NamesStore);
  private readonly locale = inject(LocaleService);

  protected readonly name = computed(() =>
    this.names.isMe(this.userId()) ? this.locale.t('story.you') : this.names.nameOf(this.userId()),
  );

  constructor() {
    this.names.load();
  }
}
