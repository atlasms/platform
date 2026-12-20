import { describe, expect, it } from 'vitest';
import type { Category } from '../core/generated/mam.types.ts';
import { draftOf, patchOf } from './category-editor.ts';

const at = '2026-10-09T00:00:00.000Z';
const category = (over: Partial<Category> = {}): Category => ({
  id: 'c1',
  channelId: 'ch12',
  key: 'season-1',
  path: '/drama/the-series/season-1/',
  depth: 3,
  labels: { en: 'Season 1' },
  sortOrder: 0,
  mediaAddable: true,
  version: 4,
  createdBy: 'u1',
  createdAt: at,
  updatedAt: at,
  ...over,
});

describe('the category editor’s PATCH (EP-28.2)', () => {
  it('sends only what changed: a default set is merged, a default emptied is inherited again', () => {
    const before = category({ defaults: { genre: 'drama', supplyType: 'acquired' } });
    const d = draftOf(before);
    d.defaults.genre = 'thriller';
    d.defaults.supplyType = '';
    d.defaults.productionGroup = '  Studio B ';
    expect(patchOf(before, d)).toEqual({
      defaults: { genre: 'thriller', productionGroup: 'Studio B' },
      inherit: ['supplyType'],
    });
  });

  it('a policy is set, or inherited by choosing Inherit — false is a value, not "unset"', () => {
    const before = category({ reviewNeeded: true, keepDuration: 'P30D' });
    const d = draftOf(before);
    expect(d.reviewNeeded).toBe('true');
    d.reviewNeeded = 'false';
    d.keepDuration = '';
    d.defaultExpiry = 'P1Y';
    expect(patchOf(before, d)).toEqual({
      reviewNeeded: false,
      defaultExpiry: 'P1Y',
      inherit: ['keepDuration'],
    });

    const off = draftOf(before);
    off.reviewNeeded = '';
    expect(patchOf(before, off)).toEqual({ inherit: ['reviewNeeded'] });
  });

  it('EP-28.4: a list default is set as chosen, emptied to inherit; tags are typed comma-separated', () => {
    const before = category({ defaults: { subjectIds: ['S1'], tags: ['news'] } });
    const d = draftOf(before);
    expect([d.lists.subjectIds, d.tags]).toEqual([['S1'], 'news']);
    d.lists.subjectIds = [];
    d.lists.classificationIds = ['C1', 'C2'];
    d.tags = ' sport, , live ';
    expect(patchOf(before, d)).toEqual({
      defaults: { classificationIds: ['C1', 'C2'], tags: ['sport', 'live'] },
      inherit: ['subjectIds'],
    });
    const cleared = draftOf(before);
    cleared.tags = '';
    expect(patchOf(before, cleared)).toEqual({ inherit: ['tags'] });
  });

  it('EP-37.2: the EPG fields are set like the policies — "hide" is a value, emptied inherits', () => {
    const before = category({ showInEpg: true, epgTitle: 'The Series' });
    const d = draftOf(before);
    expect([d.showInEpg, d.epgTitle, d.epgDescription]).toEqual(['true', 'The Series', '']);
    d.showInEpg = 'false';
    d.epgTitle = '';
    d.epgDescription = '  A drama in three seasons. ';
    expect(patchOf(before, d)).toEqual({
      showInEpg: false,
      epgDescription: 'A drama in three seasons.',
      inherit: ['epgTitle'],
    });
    const off = draftOf(before);
    off.showInEpg = '';
    expect(patchOf(before, off)).toEqual({ inherit: ['showInEpg'] });
  });

  it('EP-37.3: the web profile — choices set or inherit, typed fields trimmed or emptied to inherit', () => {
    const before = category({
      webState: 'published',
      sendTrigger: 'on-approval',
      webTitle: 'The Series',
      featured: true,
    });
    const d = draftOf(before);
    expect([d.webState, d.sendTrigger, d.featured, d.web.webTitle, d.web.publishEnd]).toEqual([
      'published',
      'on-approval',
      'true',
      'The Series',
      '',
    ]);
    d.sendTrigger = 'manual';
    d.featured = 'false';
    d.webState = '';
    d.web.webTitle = '';
    d.web.publishEnd = ' 2027-12-31T23:59:59Z ';
    expect(patchOf(before, d)).toEqual({
      sendTrigger: 'manual',
      featured: false,
      publishEnd: '2027-12-31T23:59:59Z',
      inherit: ['webState', 'webTitle'],
    });
  });

  it('an untouched draft is no patch at all', () => {
    const before = category({ defaults: { genre: 'drama' }, defaultExpiry: 'P1Y' });
    expect(patchOf(before, draftOf(before))).toEqual({});
  });
});

describe('the category editor’s web site (EP-37.10)', () => {
  it('names a site by its key, and emptying it inherits again', () => {
    const before = category();
    const d = draftOf(before);
    expect(d.web.webTarget).toBe('');
    d.web.webTarget = 'main-site';
    expect(patchOf(before, d)).toEqual({ webTarget: 'main-site' });

    const set = category({ webTarget: 'main-site' });
    const cleared = draftOf(set);
    expect(cleared.web.webTarget).toBe('main-site');
    cleared.web.webTarget = '';
    expect(patchOf(set, cleared)).toEqual({ inherit: ['webTarget'] });
  });
});
