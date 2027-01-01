import { TestBed } from '@angular/core/testing';
import { ContentLanguage } from '../core/content-language.ts';

// What the specs ask of a screen that shows the customer's text (EP-45.11): is it marked with the
// language the channel writes in, and is nothing of Studio's marked with it.

/** The channel says, from here on, which language its people write in. */
export const channelWritesIn = (tag: string): void => {
  TestBed.inject(ContentLanguage).setChannel(tag);
};

/** The language each of these is marked with, null where it is not; one that is missing throws. */
export const langsOf = (root: Element, ...selectors: string[]): (string | null)[] =>
  selectors.map((selector) => {
    const found = root.querySelector(selector);
    if (!found) throw new Error(`no ${selector}`);
    return found.getAttribute('lang');
  });
