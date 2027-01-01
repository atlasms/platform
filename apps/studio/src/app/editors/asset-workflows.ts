import { Component, effect, inject, input, signal } from '@angular/core';
import { EditorStore } from '../workbench/editor.store.ts';
import type { WorkflowInstance } from '../core/generated/bms.types.ts';
import { ContentText } from '../core/content-text.directive.ts';
import { LocaleService } from '../core/locale.service.ts';
import { WorkflowCatalogStore } from '../core/workflow-catalog.store.ts';
import { WorkflowsService } from '../core/workflows.service.ts';
import { ServiceWords } from '../core/service-words.component.ts';

/**
 * Where an asset is in its flows (FR-BMS-6, EP-34.5): its workflow runs, newest first, each with the
 * steps it waits in — its POSITION — named from the channel's catalog of active workflows (the
 * definition every signed-in user holds, EP-22.11). A run of a workflow no longer active shows
 * its step ids. Opening one takes the workflow to the designer, where its live overlay is.
 */
@Component({
  selector: 'atlas-asset-workflows',
  imports: [ContentText, ServiceWords],
  template: `
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    } @else if (!loaded()) {
      <p class="muted">{{ locale.t('assetWorkflows.loading') }}</p>
    } @else if (runs().length === 0) {
      <p class="muted">{{ locale.t('assetWorkflows.none') }}</p>
    } @else {
      <ul class="runs">
        @for (run of runs(); track run.id) {
          <li>
            <div class="head">
              <strong atlasText>{{ workflowName(run) }}</strong>
              <span class="meta">
                v{{ run.version }} · {{ locale.t('assetWorkflows.state.' + run.state) }}
              </span>
              <button type="button" (click)="open(run)">
                {{ locale.t('assetWorkflows.open') }}
              </button>
            </div>
            @if (run.currentSteps.length > 0) {
              <p class="position">
                {{ locale.t('assetWorkflows.at') }}
                @for (step of run.currentSteps; track step; let last = $last) {
                  <span class="step" atlasText>{{ stepName(run, step) }}</span>{{
                    last ? '' : ', '
                  }}
                }
              </p>
            } @else if (run.error) {
              <p class="error" [atlasWords]="run.error"></p>
            }
          </li>
        }
      </ul>
    }
  `,
  styles: `
    .runs {
      list-style: none;
      margin: 0;
      padding: 0;
      display: grid;
      gap: var(--spacing-size80);
    }
    .runs li {
      border: 1px solid var(--color-border);
      border-radius: var(--radius-small);
      padding: var(--spacing-size80) var(--spacing-size120);
    }
    .head {
      display: flex;
      align-items: center;
      gap: var(--spacing-size80);
    }
    .head button {
      margin-inline-start: auto;
    }
    .meta,
    .muted {
      color: var(--color-fg-muted);
    }
    .position {
      margin: 0.25rem 0 0;
    }
    .step {
      font-weight: 600;
    }
    .error {
      color: var(--color-danger-text);
      margin: 0.25rem 0 0;
    }
  `,
})
export class AssetWorkflows {
  private readonly api = inject(WorkflowsService);
  private readonly catalog = inject(WorkflowCatalogStore);
  private readonly editors = inject(EditorStore);
  protected readonly locale = inject(LocaleService);

  readonly assetId = input.required<string>();

  protected readonly runs = signal<WorkflowInstance[]>([]);
  protected readonly loaded = signal(false);
  protected readonly error = signal<string | null>(null);

  constructor() {
    effect(() => this.load(this.assetId()));
  }

  private load(assetId: string): void {
    this.loaded.set(false);
    this.error.set(null);
    this.api.instancesOfAsset(assetId).subscribe({
      next: (page) => {
        this.runs.set(page.items);
        this.loaded.set(true);
      },
      error: () => this.error.set(this.locale.t('assetWorkflows.loadError')),
    });
  }

  protected workflowName(run: WorkflowInstance): string {
    return this.catalog.byId().get(run.workflowId)?.name ?? run.workflowId;
  }

  /** A step's name from the catalog's definition; its id when the workflow is not active. */
  protected stepName(run: WorkflowInstance, stepId: string): string {
    const entry = this.catalog.byId().get(run.workflowId);
    return entry?.definition.steps.find((s) => s.id === stepId)?.name ?? stepId;
  }

  protected open(run: WorkflowInstance): void {
    this.editors.open({
      type: 'workflow',
      resourceId: run.workflowId,
      title: this.workflowName(run),
      icon: 'codicon-type-hierarchy',
    });
  }
}
