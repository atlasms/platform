import {
  HttpClient,
  HttpErrorResponse,
  type HttpEvent,
  type HttpInterceptorFn,
} from '@angular/common/http';
import { inject, Injectable, Injector, signal, untracked } from '@angular/core';
import { catchError, firstValueFrom, from, switchMap, throwError, type Observable } from 'rxjs';
import { ErrorReferenceStore } from './error-reference.ts';
import { contentLanguage, LocaleService, type Locale } from './locale.service.ts';
import { rulesIn, Translator, type Catalogue, type Rule } from './refusals.model.ts';

export type { Rule } from './refusals.model.ts';

/** The problem document every service refuses with (api-conventions; `@atlas/service-kit`). */
interface ProblemBody {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
  readonly correlationId?: string;
  /** What the service said, once `message` is in the reader's language. */
  readonly words?: string;
  readonly rules?: readonly Rule[];
}

function problemIn(err: unknown): ProblemBody | null {
  const body: unknown = err instanceof HttpErrorResponse ? err.error : null;
  if (typeof body !== 'object' || body === null) return null;
  const { code, message } = body as Partial<ProblemBody>;
  return typeof code === 'string' && typeof message === 'string' ? (body as ProblemBody) : null;
}

/** What the service itself said — to recognise a refusal by, never to show. */
export function wordsOf(err: unknown): string {
  const body = (err as { error?: { words?: unknown; message?: unknown } | null } | null)?.error;
  const words = body?.words ?? body?.message;
  return typeof words === 'string' ? words : '';
}

/**
 * A refusal's reasons, each with the service's words to place it by and the text to show.
 * `otherwise` is what to say of a failure that gives none.
 */
export function rulesOf(err: unknown, otherwise: string): readonly Rule[] {
  const rules = (err as { error?: { rules?: readonly Rule[] } | null } | null)?.error?.rules;
  if (rules) return rules;
  const words = wordsOf(err);
  return words ? rulesIn(words) : [{ words: otherwise, text: otherwise }];
}

/**
 * The services' refusals in the reader's language (EP-45.12, WCAG 3.1.2; studio-frontend.md §5.5).
 *
 * The services speak English, so an English Studio shows their words as they come, and this does
 * nothing there. In any other language it reads `/locales/refusals/<locale>.json`, when the first
 * refusal needs it, and {@link refusalInterceptor} passes every refusal on already translated: a
 * screen shows `err.error.message` and needs to know nothing of this.
 */
@Injectable({ providedIn: 'root' })
export class Refusals {
  private readonly injector = inject(Injector);
  private readonly locale = inject(LocaleService);
  private readonly references = inject(ErrorReferenceStore);

  private readonly translators = signal<ReadonlyMap<Locale, Translator>>(new Map());
  private readonly asked = new Map<Locale, Promise<Translator | null>>();

  /** Whether the services' own English is the reader's language. */
  spoken(): boolean {
    return contentLanguage(this.locale.locale()) === 'en';
  }

  /**
   * A service's words in the reader's language, or null where that is not known. For what is not a
   * refusal: a reason recorded on a job, what a check found. The first asks for the catalogue and
   * is null until it is here; the signal this reads then says so.
   */
  say(words: string): string | null {
    if (this.spoken()) return words;
    const locale = this.locale.locale();
    const translator = this.translators().get(locale);
    if (!translator) untracked(() => void this.translator(locale));
    return translator?.say(words) ?? null;
  }

  /** The refusal as a screen shows it. What the service said stays in `words` and `rules`. */
  async translated(err: HttpErrorResponse, body: ProblemBody): Promise<HttpErrorResponse> {
    const translator = await this.translator(this.locale.locale());
    if (!translator) return err;
    const { code, message: words } = body;
    // What cannot be translated is not shown as if it were: the status bar holds it, as English.
    const missing: string[] = [];
    const explain = (said: string) => {
      const { text, complete } = translator.explain(said, code);
      if (!complete && !missing.some((m) => m.includes(said))) missing.push(said);
      return { text, complete };
    };
    const whole = explain(words);
    const rules = translator.reasons(words).map((r) => ({ words: r, ...explain(r) }));
    const details = inDetails(body.details, (said) => explain(said).text);
    const id = body.correlationId ?? err.headers.get('x-correlation-id');
    const kept = missing.length > 0 && this.references.said(id, missing.join('; '));
    const shown = (r: { text: string; complete: boolean }): string =>
      r.complete || !kept ? r.text : `${r.text} ${translator.pointer}`;
    const error = {
      ...body,
      message: shown(whole),
      detail: shown(whole),
      words,
      rules: rules.map((r) => ({ words: r.words, text: shown(r) })),
      ...(body.details === undefined ? {} : { details }),
    };
    return new HttpErrorResponse({
      error,
      headers: err.headers,
      status: err.status,
      statusText: err.statusText,
      ...(err.url === null ? {} : { url: err.url }),
    });
  }

  private translator(locale: Locale): Promise<Translator | null> {
    const known = this.asked.get(locale);
    if (known) return known;
    const asked = firstValueFrom(
      this.injector.get(HttpClient).get<Catalogue>(`/locales/refusals/${locale}.json`),
    ).then(
      (catalogue) => {
        const translator = new Translator(catalogue, locale);
        this.translators.update((all) => new Map(all).set(locale, translator));
        return translator;
      },
      () => {
        // Not remembered: the next refusal asks again.
        this.asked.delete(locale);
        return null;
      },
    );
    this.asked.set(locale, asked);
    return asked;
  }
}

/**
 * `details` with every problem's `message` translated, and the service's own beside it as `words`.
 * A list of problems keeps its paths and codes.
 */
function inDetails(value: unknown, say: (message: string) => string): unknown {
  if (Array.isArray(value)) return value.map((v) => inDetails(v, say));
  if (typeof value !== 'object' || value === null) return value;
  const { message, ...rest } = value as { message?: unknown };
  const others = Object.entries(rest).map(([key, v]) => [key, inDetails(v, say)]);
  return {
    ...(Object.fromEntries(others) as object),
    ...(typeof message === 'string'
      ? { message: say(message), words: message }
      : message === undefined
        ? {}
        : { message: inDetails(message, say) }),
  };
}

/** Problems from a refusal, as the service said them: for a list `atlasWords` shows. */
export const asSaid = <T extends { message: string }>(problems: readonly T[]): T[] =>
  problems.map((p) => ({ ...p, message: (p as { words?: string }).words ?? p.message }));

/**
 * Passes a service's refusal on in the reader's language. Registered outermost: the reference of
 * the request is recorded by then, and a token that had expired is renewed.
 *
 * `Refusals` is asked for only when there is a refusal, not up front: `LocaleService` reads its
 * own files through this, while it is being made.
 */
export const refusalInterceptor: HttpInterceptorFn = (request, next) => {
  const injector = inject(Injector);
  return next(request).pipe(
    catchError((err: unknown): Observable<HttpEvent<unknown>> => {
      const body = problemIn(err);
      if (!body) return throwError(() => err);
      const refusals = injector.get(Refusals);
      if (refusals.spoken()) return throwError(() => err);
      return from(refusals.translated(err as HttpErrorResponse, body)).pipe(
        switchMap((said) => throwError(() => said)),
      );
    }),
  );
};
