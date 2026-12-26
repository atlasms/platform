import { inject, type Provider } from '@angular/core';
import {
  F_A11Y_CONFIG,
  mergeA11yConfig,
  type IFA11yMessages,
  type IFA11yResolvedConfig,
} from '@foblex/flow';
import { LocaleService } from '../core/locale.service.ts';

/** `{name}` placeholders filled — the locales' convention (`{n}`, `{count}`). */
function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) =>
    key in values ? String(values[key]) : whole,
  );
}

/**
 * Foblex Flow's keyboard layer (EP-45.5), switched on and spoken in the person's language: arrow
 * keys move over steps and connections, Space picks a step up and puts it down, C connects, Delete
 * removes — each gesture still reaching the designer as the event the pointer's would
 * (`fMoveNodes`, `fCreateConnection`, `fDeleteSelected`), so the definition stays the one source.
 *
 * `F_A11Y_CONFIG` is provided directly rather than through `withA11y()`, which copies the messages
 * once: each message here is read from the locale when it is spoken, so switching language mid-way
 * changes what the canvas says. (The canvas's role description and instructions are written to the
 * DOM once, when the canvas first renders.)
 *
 * Two messages are left to the designer: after a connection or a removal Foblex would speak first
 * and the designer would then refuse or confirm, so the designer alone announces both
 * (`workflowEditor.connected`, `workflowEditor.removed`).
 */
export function provideFlowA11y(): Provider {
  return {
    provide: F_A11Y_CONFIG,
    useFactory: (): IFA11yResolvedConfig => {
      const locale = inject(LocaleService);
      const t = (key: string, values: Record<string, string | number> = {}) =>
        fill(locale.t(`workflowEditor.canvas.${key}`), values);
      const messages: IFA11yMessages = {
        get flow() {
          return t('flow');
        },
        get node() {
          return t('node');
        },
        get group() {
          return t('group');
        },
        get connection() {
          return t('connection');
        },
        get instructions() {
          return t('instructions');
        },
        get selectionCleared() {
          return t('selectionCleared');
        },
        get connectCancelled() {
          return t('connectCancelled');
        },
        get connectUnavailable() {
          return t('connectUnavailable');
        },
        get connectRequiresSingleNode() {
          return t('connectRequiresSingleNode');
        },
        // Each connection carries its own name (`workflowEditor.edgeOf`); this is only a fallback.
        connectionLabel: (from, to) => fill(locale.t('workflowEditor.edgeOf'), { from, to }),
        nodeFocused: (label, index, total) => t('nodeFocused', { label, index, total }),
        connectionFocused: (label) => label,
        allSelected: (count) => t('allSelected', { count }),
        itemsCount: (count) => t('itemsCount', { count }),
        grabbed: (label) => t('grabbed', { label }),
        moved: (x, y) => `${Math.round(x)}, ${Math.round(y)}`,
        dropped: (label, x, y) => t('dropped', { label, x: Math.round(x), y: Math.round(y) }),
        moveCancelled: (label) => t('moveCancelled', { label }),
        connectStarted: (label) => t('connectStarted', { label }),
        connectTarget: (label, index, total) => t('connectTarget', { label, index, total }),
        connected: () => '',
        deleteRequested: () => '',
        zoom: (percent) => t('zoom', { percent }),
      };
      // `mergeA11yConfig` gives the default keys and steps; the messages are set after it, since
      // its spread would read every getter once and keep the values.
      return { ...mergeA11yConfig({}), messages };
    },
  };
}
