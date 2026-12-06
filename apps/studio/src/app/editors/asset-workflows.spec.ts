// EP-34.5 — where an asset is in its flows: its runs, each with the steps it waits in named from the
// catalog; a run of a workflow not in the catalog shows ids; Open takes the workflow to the designer.

import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CatalogEntry, WorkflowInstance } from '../core/generated/bms.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { WorkflowCatalogStore } from '../core/workflow-catalog.store.ts';
import { WorkflowsService } from '../core/workflows.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { AssetWorkflows } from './asset-workflows.ts';

const ASSET = '01K000000000000000000ASSET';
const WF = '01K0000000000000000000WF01';
const GONE = '01K0000000000000000000WF02';

const run = (over: Partial<WorkflowInstance>): WorkflowInstance => ({
  id: '01K00000000000000000RUN001',
  channelId: 'ch12',
  workflowId: WF,
  version: 3,
  assetId: ASSET,
  state: 'waiting',
  currentSteps: ['s_review'],
  startedAt: '2026-12-06T10:00:00.000Z',
  startedBy: 'bms',
  ...over,
});

const entry = {
  id: WF,
  name: 'Ingest to air',
  revision: 4,
  version: 3,
  definition: {
    name: 'Ingest to air',
    steps: [
      { id: 's_start', kind: 'start', name: 'Start' },
      { id: 's_review', kind: 'human-task', name: 'Editorial review' },
    ],
    transitions: [],
  },
} as unknown as CatalogEntry;

class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    return key;
  }
}

function setup(answer: () => ReturnType<WorkflowsService['instancesOfAsset']>) {
  const asked: string[] = [];
  TestBed.configureTestingModule({
    providers: [
      {
        provide: WorkflowsService,
        useValue: {
          instancesOfAsset: (id: string) => {
            asked.push(id);
            return answer();
          },
        },
      },
      {
        provide: WorkflowCatalogStore,
        useValue: { byId: signal(new Map([[WF, entry]])) },
      },
      { provide: LocaleService, useClass: FakeLocale },
      EditorStore,
    ],
  });
  const fixture = TestBed.createComponent(AssetWorkflows);
  fixture.componentRef.setInput('assetId', ASSET);
  fixture.detectChanges();
  return {
    fixture,
    root: fixture.nativeElement as HTMLElement,
    asked,
    editors: TestBed.inject(EditorStore),
  };
}

describe('AssetWorkflows', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('lists the asset’s runs with the steps they wait in, named from the catalog', () => {
    const t = setup(() =>
      of({
        items: [
          run({}),
          run({
            id: '01K00000000000000000RUN002',
            workflowId: GONE,
            currentSteps: ['s_x'],
            state: 'running',
          }),
        ],
      }),
    );
    expect(t.asked).toEqual([ASSET]);
    const items = [...t.root.querySelectorAll('.runs li')].map((li) =>
      li.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(items[0]).toContain('Ingest to air');
    expect(items[0]).toContain('assetWorkflows.state.waiting');
    expect(items[0]).toContain('Editorial review');
    // Not in the catalog (inactive): ids, never a blank.
    expect(items[1]).toContain(GONE);
    expect(items[1]).toContain('s_x');
  });

  it('Open takes the workflow to the designer; none and a failed read say so', () => {
    const t = setup(() => of({ items: [run({})] }));
    (t.root.querySelector('.runs button') as HTMLButtonElement).click();
    const tabs = t.editors.layout().groups.flatMap((g) => g.tabs);
    expect(tabs.map((x) => x.id)).toEqual([`workflow:${WF}`]);

    TestBed.resetTestingModule();
    const none = setup(() => of({ items: [] }));
    expect(none.root.textContent).toContain('assetWorkflows.none');

    TestBed.resetTestingModule();
    const failed = setup(() => throwError(() => new Error('down')));
    expect(failed.root.textContent).toContain('assetWorkflows.loadError');
  });
});
