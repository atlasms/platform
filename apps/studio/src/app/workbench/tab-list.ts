import { Directive, ElementRef, inject } from '@angular/core';

/**
 * A tab list's keyboard (WAI-ARIA tabs pattern; EP-45.2): on a `role="tablist"`, the arrow keys
 * move to the previous or next tab, wrapping at the ends, and Home and End to the first and the
 * last. In a right-to-left page the arrows follow the reading direction, so → goes back. Moving
 * also SELECTS the tab, as a click would: Studio's tabs switch what the area shows, and VS Code's
 * do the same.
 *
 * The tabs keep their own roving tabindex (the selected tab 0, the others -1), so the whole list
 * is one stop in the tab order. A tab list nested inside this one keeps its own keys, and an arrow
 * with a modifier is left alone: Ctrl+Shift and Ctrl+Alt with an arrow move an editor tab (EP-45.8).
 */
@Directive({
  selector: '[atlasTabList]',
  host: { '(keydown)': 'onKey($event)' },
})
export class TabList {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected onKey(event: KeyboardEvent): void {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const list = this.host.nativeElement;
    const current = (event.target as HTMLElement).closest<HTMLElement>('[role=tab]');
    if (!current || current.closest('[role=tablist]') !== list) return;
    const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role=tab]')).filter(
      (t) => t.closest('[role=tablist]') === list,
    );
    const at = tabs.indexOf(current);
    const back = getComputedStyle(list).direction === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    const ahead = back === 'ArrowLeft' ? 'ArrowRight' : 'ArrowLeft';
    let next: HTMLElement | undefined;
    if (event.key === ahead) next = tabs[(at + 1) % tabs.length];
    else if (event.key === back) next = tabs[(at - 1 + tabs.length) % tabs.length];
    else if (event.key === 'Home') next = tabs[0];
    else if (event.key === 'End') next = tabs[tabs.length - 1];
    if (!next) return;
    event.preventDefault();
    next.focus();
    if (next !== current) next.click();
  }
}
