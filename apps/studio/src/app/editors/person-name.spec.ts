import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { LocaleService } from '../core/locale.service.ts';
import { NamesStore } from '../core/names.store.ts';
import { EnglishLocale, textOf } from '../testing/newsroom.ts';
import { PersonName } from './person-name.ts';

describe('a person on screen (EP-38.9)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  const shown = (userId: string) => {
    const names: Partial<NamesStore> = {
      load: () => undefined,
      isMe: (id) => id === 'u1',
      nameOf: (id) => (id === 'u2' ? 'Jo Marsh' : null),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: NamesStore, useValue: names },
        { provide: LocaleService, useValue: new EnglishLocale() },
      ],
    });
    const fixture = TestBed.createComponent(PersonName);
    fixture.componentRef.setInput('userId', userId);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  it('is “you”, or their name', () => {
    expect(shown('u1').textContent!.trim()).toBe('you');
    TestBed.resetTestingModule();
    expect(shown('u2').textContent!.trim()).toBe('Jo Marsh');
  });

  it('whose name may not be read is their id, set as one', () => {
    expect(textOf(shown('u3'), 'code')).toBe('u3');
  });
});
