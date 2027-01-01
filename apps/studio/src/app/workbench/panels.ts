/**
 * The Activity Bar's view containers — one icon each
 * ([studio-frontend.md §2](../../../../../docs/architecture/studio-frontend.md)).
 *
 * Every panel names the permission that reveals it, so "which panels does this user see?" has one
 * answer derived from the policy rather than a rule repeated in each component. Panels whose
 * services do not exist yet are listed with `available: false` — they are part of the designed
 * shell, and pretending otherwise would hide how much of Studio is still ahead.
 */
export interface PanelDefinition {
  readonly id: string;
  /**
   * The locale key for the panel's name — `workbench.panels.<id>` — NOT the name itself.
   *
   * The activity bar renders this through `t()`, so the icon's tooltip and its screen-reader label
   * are Arabic in Arabic. A literal English `title` here is what made them the one part of the
   * shell that ignored EP-11.6, while `media-panel.ts` translated the very same name for its own
   * heading. One panel, one key.
   */
  readonly titleKey: string;
  /**
   * The Codicon, as its whole class (`codicon-<name>`) so scripts/kit.mjs finds it and emits its
   * rule. The design kit's choice per panel (studio-frontend §5).
   */
  readonly icon: string;
  /**
   * Seeing the panel at all requires this — or, given a list, ANY of it: a container whose views
   * need different grants (Admin: people under `user:admin`, the transcode profiles under
   * `config:*`) is revealed by each of them. Views inside gate themselves further. `null`: every
   * signed-in user has it — the Inbox is the caller's own (EP-25.9).
   */
  readonly permission: string | readonly string[] | null;
  readonly route: string;
  readonly available: boolean;
}

/** What reveals the Logs & Analytics panel: any one of its views' own (LOGS_VIEWS, logs-panel.ts). */
export const LOGS_PERMISSIONS: readonly string[] = [
  'logs:read',
  'ops:read',
  'analytics:read',
  'compliance:admin',
];

/** What reveals the Admin panel: any of its views' permissions (admin-panel.ts). */
export const ADMIN_PERMISSIONS: readonly string[] = [
  'user:admin',
  'config:read',
  'config:admin',
  // #260: the Categories view.
  'taxonomy:admin',
  // EP-28.5: the People view.
  'people:admin',
  // The Field schemas view (decided 2026-11-06).
  'metadata:admin',
  // The Storage view: HSM's storage targets.
  'storage:admin',
];

export const PANELS: readonly PanelDefinition[] = [
  {
    id: 'media',
    titleKey: 'workbench.panels.media',
    icon: 'codicon-file-media',
    permission: 'asset:read',
    route: '/media',
    available: true,
  },
  {
    id: 'search',
    titleKey: 'workbench.panels.search',
    icon: 'codicon-search',
    permission: 'asset:read',
    route: '/search',
    available: true,
  },
  {
    id: 'ingest',
    titleKey: 'workbench.panels.ingest',
    icon: 'codicon-cloud-upload',
    permission: 'ingest:read',
    route: '/ingest',
    // Served since EP-15.6: RIM's queue and review through the gateway's /api/v1/ingest route.
    available: true,
  },
  {
    id: 'schedule',
    titleKey: 'workbench.panels.schedule',
    icon: 'codicon-calendar',
    permission: 'schedule:read',
    route: '/schedule',
    available: true,
  },
  {
    id: 'newsroom',
    titleKey: 'workbench.panels.newsroom',
    icon: 'codicon-note',
    // EP-38.8: rundowns, stories and wires, all read under one grant (newsroom.md §4).
    permission: 'news:read',
    route: '/newsroom',
    available: true,
  },
  {
    id: 'inbox',
    titleKey: 'workbench.panels.inbox',
    icon: 'codicon-inbox',
    // Everyone's own tasks, notifications, messages and preferences (EP-25.9): Notifications
    // serves the caller's and nobody else's, so no permission reveals it.
    permission: null,
    route: '/inbox',
    available: true,
  },
  {
    id: 'workflows',
    titleKey: 'workbench.panels.workflows',
    icon: 'codicon-type-hierarchy',
    // The channel's workflows and BPMN in/out (EP-23.8): a reader exports, an admin also imports.
    permission: ['workflow:read', 'workflow:admin'],
    route: '/workflows',
    available: true,
  },
  {
    id: 'taxonomy',
    titleKey: 'workbench.panels.taxonomy',
    icon: 'codicon-tag',
    // The classification READ by those who use it (MAM's categories, vocabularies, people);
    // editing is Admin's. Keep in step with TAXONOMY_VIEWS.
    permission: ['taxonomy:read', 'people:read'],
    route: '/taxonomy',
    available: true,
  },
  {
    id: 'feeds',
    titleKey: 'workbench.panels.feeds',
    icon: 'codicon-rss',
    // EP-32.7: inbound feeds. `feed:admin` implies reading (configuration §8), so an administrator
    // without a separate read grant still sees the panel. Keep in step with the route's guard.
    permission: ['feed:read', 'feed:admin'],
    route: '/feeds',
    available: true,
  },
  {
    id: 'admin',
    titleKey: 'workbench.panels.admin',
    icon: 'codicon-settings-gear',
    // Each view reveals itself by its own permission, and the panel by any of them: Users,
    // Groups and Roles by `user:admin`; Transcode profiles (EP-16.6) by `config:read` or
    // `config:admin` — a channel's engineering lead need not administer its people to tune its
    // renditions. Keep this list in step with `AdminPanel`'s views and the route's guard.
    permission: ADMIN_PERMISSIONS,
    route: '/admin',
    available: true,
  },
  {
    id: 'logs',
    titleKey: 'workbench.panels.logs',
    icon: 'codicon-output',
    // The audit log (`logs:read`), its reports (`analytics:read`) and statistics (`ops:read`), and
    // its retention (`compliance:admin`): each view's own, in panels/logs-panel.ts.
    permission: LOGS_PERMISSIONS,
    route: '/logs',
    available: true,
  },
] as const;

export const panelById = (id: string): PanelDefinition | undefined =>
  PANELS.find((p) => p.id === id);
