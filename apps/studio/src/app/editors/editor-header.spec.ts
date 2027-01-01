import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { EditorHeader, formId } from './editor-header.ts';
import { expectAccessible } from '../testing/accessible.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [EditorHeader],
  template: `
    <atlas-editor-header heading="Smoke drama" [path]="path()" [version]="version()">
      <span class="tag warning">Deprecated</span>
      <button class="primary" type="submit" [attr.form]="id">Save</button>
    </atlas-editor-header>
    <form [id]="id" (submit)="$event.preventDefault(); saved = saved + 1">
      <input name="label" aria-label="Label" />
    </form>
  `,
})
class Host {
  readonly id = formId();
  readonly path = signal<string | null>('/drama/');
  readonly version = signal<number | null>(4);
  saved = 0;
}

describe('EditorHeader (issue 768)', () => {
  const mount = () => {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    return { fixture, root: fixture.nativeElement as HTMLElement };
  };

  it('names the item: its title, its path, its tags and its version, then its actions', () => {
    const { root } = mount();
    const header = root.querySelector('atlas-editor-header')!;
    expect(header.querySelector('h2')?.textContent).toBe('Smoke drama');
    expect(header.querySelector('.path')?.textContent).toBe('/drama/');
    expect(header.querySelector('.path')?.getAttribute('dir')).toBe('ltr');
    expect(header.querySelector('.name .tag')?.textContent).toBe('Deprecated');
    expect(header.querySelector('.version')?.textContent).toBe('v4');
    expect(header.querySelector('.actions button')?.textContent).toBe('Save');
  });

  it('marks the title as the customer’s text only where it is (EP-45.11)', () => {
    const fixture = TestBed.createComponent(EditorHeader);
    channelWritesIn('fa');
    fixture.componentRef.setInput('heading', 'editor');
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(langsOf(root, 'h2'), 'a role’s key').toEqual([null]);
    fixture.componentRef.setInput('headingText', '');
    fixture.detectChanges();
    expect(langsOf(root, 'h2')).toEqual(['fa']);
  });

  it('breaks no WCAG rule axe can check', async () => {
    const { root } = mount();
    await expectAccessible(root);
  });

  it('leaves out a path and a version the item does not have', () => {
    const { fixture, root } = mount();
    fixture.componentInstance.path.set(null);
    fixture.componentInstance.version.set(null);
    fixture.detectChanges();
    expect(root.querySelector('.path')).toBeNull();
    expect(root.querySelector('.version')).toBeNull();
  });

  it("submits the form from outside it, by the form's id — which no two editors share", () => {
    const { fixture, root } = mount();
    (root.querySelector('atlas-editor-header button') as HTMLButtonElement).click();
    expect(fixture.componentInstance.saved).toBe(1);
    expect(formId()).not.toBe(formId());
  });
});
