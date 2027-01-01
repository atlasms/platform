import { computed, Directive, effect, inject, input, untracked } from '@angular/core';
import { ContentLanguage, type ContentSource } from './content-language.ts';

/**
 * Marks the CUSTOMER's text with the language it is in (EP-45.11, WCAG 3.1.2): a title, a
 * description, a script, a comment — what a person wrote, as against Studio's own words.
 *
 * ```html
 * <strong [atlasText]="asset">{{ asset.title }}</strong>   the asset's, its category's, the channel's
 * <p atlasText>{{ comment.reason }}</p>                    the channel's
 * ```
 *
 * It goes on the element that holds that text and nothing of Studio's: `lang` covers everything
 * inside. On an input or a textarea it also tells the browser which spelling to check.
 */
@Directive({ selector: '[atlasText]', host: { '[attr.lang]': 'language()' } })
export class ContentText {
  private readonly content = inject(ContentLanguage);

  readonly atlasText = input<ContentSource>('');

  protected readonly language = computed(() => this.content.of(this.atlasText()));
  private readonly needed = effect(() => {
    const source = this.atlasText();
    untracked(() => this.content.need(source));
  });
}
