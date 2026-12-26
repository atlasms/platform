import { Directive, ElementRef, inject, type OnDestroy, type OnInit } from '@angular/core';

declare const ngDevMode: boolean | undefined;

let problemCount = 0;

/** The control a problem is about: the first one in the label or `.field` it is written in. */
function controlOf(message: Element): HTMLElement | null {
  const field = message.closest('label, .field, td');
  return field?.querySelector<HTMLElement>('input, select, textarea') ?? null;
}

/**
 * A field's problem, tied to its control (EP-45.4, WCAG 3.3.1 and 1.3.1): the control is marked
 * `aria-invalid` and the message becomes part of its description, so a screen reader says what is
 * wrong on reaching the field, not only when the text happens to be read.
 *
 * Put it on the message, which a form renders only while the problem stands:
 * `<small class="error" atlasProblem>{{ m }}</small>`. It adds its id to the control's
 * `aria-describedby` and takes it out again when the message goes, and the control stays invalid
 * while any of its messages remain. Studio's forms write a message beside its control, inside the
 * same `<label>` or `.field` (or table cell); the directive finds the control there, so a message
 * placed anywhere else names nothing.
 */
@Directive({ selector: '[atlasProblem]', host: { 'data-problem': '' } })
export class Problem implements OnInit, OnDestroy {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private control: HTMLElement | null = null;
  private id = '';

  ngOnInit(): void {
    const el = this.host.nativeElement;
    this.id = el.id || `problem-${++problemCount}`;
    el.id = this.id;
    this.control = controlOf(el);
    if (!this.control) {
      if (ngDevMode) console.warn('atlasProblem: no control beside this message', el);
      return;
    }
    const ids = (this.control.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
    this.control.setAttribute('aria-describedby', [...ids, this.id].join(' '));
    this.control.setAttribute('aria-invalid', 'true');
  }

  ngOnDestroy(): void {
    const control = this.control;
    if (!control) return;
    const ids = (control.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .filter((id) => id !== '' && id !== this.id);
    if (ids.length > 0) control.setAttribute('aria-describedby', ids.join(' '));
    else control.removeAttribute('aria-describedby');
    // Still invalid while another of its problems is shown; a hint it also describes is not one.
    const doc = control.ownerDocument;
    if (!ids.some((id) => doc.getElementById(id)?.hasAttribute('data-problem')))
      control.removeAttribute('aria-invalid');
  }
}
