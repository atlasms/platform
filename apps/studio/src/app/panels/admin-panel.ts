import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { NavTree, type NavNode } from '../workbench/nav-tree.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { openCollection } from './collection-leaf.ts';

type AdminView =
  | 'users'
  | 'groups'
  | 'roles'
  | 'profiles'
  | 'categories'
  | 'vocabularies'
  | 'schemas'
  | 'people'
  | 'settings'
  | 'registries'
  | 'notifications'
  | 'rundownTemplates'
  | 'storage'
  | 'maintenance';

/** What reveals each view. The panel itself is revealed by any of these (panels.ts). */
type AdminGroup = 'users' | 'catalogue' | 'processing' | 'configuration';

/** The tree's roots, in order (#768, decided 2026-12-25: the groups are the roots). */
const GROUPS: readonly AdminGroup[] = ['users', 'catalogue', 'processing', 'configuration'];

const VIEWS: readonly {
  id: AdminView;
  group: AdminGroup;
  icon: string;
  permissions: readonly string[];
  /** The collection tab's key, when it is not `admin/<id>`: a view the Taxonomy panel offers too. */
  key?: string;
  /** What reading its list takes, when that is a grant of another kind than {@link permissions}. */
  reads?: string;
}[] = [
  { id: 'users', group: 'users', icon: 'codicon-person', permissions: ['user:admin'] },
  { id: 'groups', group: 'users', icon: 'codicon-organization', permissions: ['user:admin'] },
  { id: 'roles', group: 'users', icon: 'codicon-shield', permissions: ['user:admin'] },
  {
    id: 'profiles',
    group: 'processing',
    icon: 'codicon-gear',
    permissions: ['config:read', 'config:admin'],
  },
  // #260: the category tree — taxonomy administration.
  {
    id: 'categories',
    group: 'catalogue',
    icon: 'codicon-list-tree',
    permissions: ['taxonomy:admin'],
    key: 'taxonomy/categories',
  },
  // EP-28.3: the flat controlled vocabularies — taxonomy administration too.
  {
    id: 'vocabularies',
    group: 'catalogue',
    icon: 'codicon-tag',
    permissions: ['taxonomy:admin'],
    key: 'taxonomy/vocabularies',
  },
  // EP-27.4: the custom field schemas — what extended fields each media type / branch carries.
  {
    id: 'schemas',
    group: 'catalogue',
    icon: 'codicon-symbol-structure',
    permissions: ['metadata:admin'],
  },
  // EP-28.5: the people register.
  {
    id: 'people',
    group: 'catalogue',
    icon: 'codicon-account',
    permissions: ['people:admin'],
    key: 'taxonomy/people',
  },
  // EP-33.3: every owner's Tier-3 settings, generated from their descriptors.
  {
    id: 'settings',
    group: 'configuration',
    icon: 'codicon-settings',
    permissions: ['config:read', 'config:admin'],
  },
  // EP-33.4: the Tier-1 registries served generically — the media types first.
  {
    id: 'registries',
    group: 'configuration',
    icon: 'codicon-list-unordered',
    permissions: ['config:read', 'config:admin'],
  },
  // The notification-type registry (EP-25.5): a channel's titles, severity, on/off/mandatory.
  {
    id: 'notifications',
    group: 'configuration',
    icon: 'codicon-bell',
    permissions: ['config:admin'],
  },
  // EP-38.10: what a bulletin is made from. Configuration to write, and the newsroom's to read.
  {
    id: 'rundownTemplates',
    group: 'configuration',
    icon: 'codicon-list-ordered',
    permissions: ['config:admin'],
    reads: 'news:read',
  },
  // HSM's storage targets (ADR-0009).
  { id: 'storage', group: 'processing', icon: 'codicon-database', permissions: ['storage:admin'] },
  // Operator actions with no other home: rebuilding the search index.
  {
    id: 'maintenance',
    group: 'configuration',
    icon: 'codicon-tools',
    permissions: ['taxonomy:admin'],
  },
];

/**
 * The Admin panel (studio-frontend.md §1: Users, Groups, Roles/Rules, Field schemas, Theme) —
 * as built, four views: **Users** (EP-20.7), **Groups** and **Roles** (over the IAM admin
 * API of EP-10.4/10.6), and **Transcode profiles** (MTS's registry, EP-16.6). Each view lists and
 * creates; each item opens as an EDITOR TAB where the editing is. Since then: Categories (#260),
 * Vocabularies (EP-28.3), People (EP-28.5) and **Field schemas** (EP-27.4). Theme is the panel's
 * later view.
 *
 * Since #768 (decided 2026-12-25) the panel is a NAVIGATION TREE — the four groups as its roots,
 * the views as their leaves — and a leaf opens its view as a collection tab in the editor area: a
 * grid of the view's items, each edited in a pane beside it (editors/collection/).
 *
 * Each view is revealed by its own permission — people by `user:admin`, profiles by `config:*` —
 * and the panel by any of them (panels.ts). The services enforce in the row's channel; Studio
 * decides what to show, not what is allowed.
 */
@Component({
  selector: 'atlas-admin-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NavTree],
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.admin') }}</h2>
    <atlas-nav-tree
      [nodes]="tree()"
      [active]="active()"
      [label]="locale.t('workbench.panels.admin')"
      (opened)="open($any($event))"
    />
  `,
  styles: `
    :host {
      display: block;
    }
  `,
})
export class AdminPanel {
  protected readonly locale = inject(LocaleService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly editors = inject(EditorStore);

  /** The views this session may see — recomputed when the policy changes mid-session. */
  protected readonly views = computed(() => {
    this.session.policy(); // the dependency; the check reads it internally
    return VIEWS.filter(
      (v) =>
        this.permissions.canAny(v.permissions) &&
        (v.reads === undefined || this.permissions.can(v.reads)),
    );
  });

  /** The groups that have a view this session may see, each with its views as leaves. */
  protected readonly tree = computed<readonly NavNode[]>(() =>
    GROUPS.map((group) => ({
      id: 'group:' + group,
      label: this.locale.t('admin.group.' + group),
      children: this.views()
        .filter((v) => v.group === group)
        .map((v) => ({ id: v.id, label: this.locale.t('admin.' + v.id), icon: v.icon })),
    })).filter((g) => g.children.length > 0),
  );

  /** The leaf of the focused tab, when that tab is one of this panel's views. */
  protected readonly active = computed(() => {
    const tab = this.editors.activeTab();
    if (tab?.type !== 'collection') return null;
    return VIEWS.find((v) => keyOf(v) === tab.resourceId)?.id ?? null;
  });

  /** A leaf opens its view as a collection tab — or focuses the one already open. */
  protected open(id: AdminView): void {
    const view = VIEWS.find((v) => v.id === id);
    if (view) openCollection(this.editors, keyOf(view), this.locale.t('admin.' + id), view.icon);
  }
}

function keyOf(view: (typeof VIEWS)[number]): string {
  return view.key ?? 'admin/' + view.id;
}
