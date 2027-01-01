import {
  booleanAttribute,
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  Injector,
  input,
} from '@angular/core';
import { ContentLanguage } from './content-language.ts';
import { Refusals } from './refusals.ts';

/**
 * What a service wrote down in its own words (EP-45.12, WCAG 3.1.2): why a job failed, what a
 * check found. Shown in the reader's language where Studio knows the sentence, and as the English
 * it is, marked as such, where it does not.
 *
 * ```html
 * <p class="error" [atlasWords]="run.error"></p>
 * ```
 *
 * A refusal needs none of this: it is translated before a screen sees it (`refusalInterceptor`).
 */
@Component({
  // eslint-disable-next-line @angular-eslint/component-selector -- it goes on the element that is there
  selector: '[atlasWords]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[attr.lang]': 'language()', '[attr.dir]': 'direction()' },
  template: '{{ shown() }}',
})
export class ServiceWords {
  private readonly refusals = inject(Refusals);
  private readonly injector = inject(Injector);

  readonly atlasWords = input<string | null | undefined>();
  /**
   * A person may have written it, as an operator does who rejects a file. What Studio does not know
   * is then theirs, in the channel's language, and never called English.
   */
  readonly orPerson = input(false, { transform: booleanAttribute });
  /** Puts names for the ids in it, once it is translated. */
  readonly naming = input<(text: string) => string>((text) => text);

  private readonly said = computed(() => {
    const words = this.atlasWords();
    return words ? this.refusals.say(words) : '';
  });
  protected readonly shown = computed(() => this.naming()(this.said() ?? this.atlasWords() ?? ''));
  protected readonly language = computed(() => {
    if (this.said() !== null) return null;
    return this.orPerson() ? this.injector.get(ContentLanguage).of('') : 'en';
  });
  protected readonly direction = computed(() => {
    if (this.said() !== null) return null;
    return this.orPerson() ? 'auto' : 'ltr';
  });
}
