import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { ContentLanguage } from '../core/content-language.ts';
import { fill } from '../core/format.ts';
import { languageName, languageOptions } from '../core/languages.ts';
import { LocaleService } from '../core/locale.service.ts';

/**
 * The choices of a language picker (EP-45.11), inside the form's own `<select>` so that it is laid
 * out and labelled as any other: every language by name, in the reader's language and alphabet.
 * Empty says what applies then — the category's, the channel's, or nothing.
 */
@Component({
  // eslint-disable-next-line @angular-eslint/component-selector
  selector: 'select[atlasLanguages]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <option value="" [selected]="chosen() === ''">{{ none() }}</option>
    @for (o of options(); track o.tag) {
      <option [value]="o.tag" [selected]="o.tag === chosen()">{{ o.name }}</option>
    }
  `,
})
export class LanguageOptions {
  /** The tag set here, or '' while nothing is. */
  readonly chosen = input.required<string>();
  /** The nearest category's, for when nothing is. */
  readonly inherited = input<string | null>(null);

  private readonly locale = inject(LocaleService);
  private readonly content = inject(ContentLanguage);

  protected readonly options = computed(() => languageOptions(this.locale.locale(), this.chosen()));
  protected readonly none = computed(() => {
    const inherited = this.inherited();
    const tag = inherited || this.content.channel();
    if (!tag) return `— ${this.locale.t('contentLanguage.none')}`;
    const from = inherited ? 'contentLanguage.inherits' : 'contentLanguage.channel';
    const locale = this.locale.locale();
    const language = languageName(tag, locale);
    return `— ${fill(this.locale.t(from), { language }, locale)}`;
  });
}
