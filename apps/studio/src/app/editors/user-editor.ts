import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  signal,
  type OnInit,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { Assignment, ClientSecret, Role, Rule, User } from '../core/generated/iam.types.ts';
import { CategoryScope, describeScope } from '../core/category-scope.ts';
import { Announcer } from '../core/announcer.ts';
import { LocaleService } from '../core/locale.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { ulid } from '../core/ulid.ts';
import { UsersService } from '../core/users.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { EditorHeader, formId } from './editor-header.ts';
import { When } from '../core/format.pipes.ts';

/**
 * A user, as an editor tab (EP-20.7, basic): the profile, the account state, the credential,
 * and the direct grants. Every write is its own request against IAM (EP-10.4/10.6), because
 * each one is its own audited mutation there — a name is `user.updated`, a grant is
 * `permissions.changed` — so this editor has no "save everything" button: the name is the one
 * field held dirty until saved; state, password and grants apply when pressed.
 *
 * What a grant means is IAM's business: a role is a named bundle of rules the channel or the
 * platform defines; a rule is permissions with a scope. Both are shown as IAM holds them, and
 * revoking one reaches the gateway and the WebSocket service at once (permVersion). The
 * subject's own tab is refreshed by the session's policy the same way — this editor does not
 * pretend to know the effective policy; `GET /effective-permissions` does, and that is the
 * permissions view, not this story.
 */

/** An asset's lifecycle states (mam.yaml Asset.state) — what a rule may be narrowed to. */
const ASSET_STATES = ['created', 'processing', 'ready', 'approved', 'expired', 'rejected'] as const;

@Component({
  selector: 'atlas-user-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [When, FormsModule, CategoryScope, EditorHeader],
  template: `
    @if (loadError()) {
      <p class="error" role="alert">{{ loadError() }}</p>
    } @else if (!user()) {
      <p class="muted">{{ locale.t('admin.loading') }}</p>
    } @else {
      <atlas-editor-header [heading]="user()!.username">
        <span
          class="tag"
          [class.success]="user()!.state === 'active'"
          [class.danger]="user()!.state !== 'active'"
          [attr.data-state]="user()!.state"
          >{{ locale.t('admin.state.' + user()!.state) }}</span
        >
        @if (user()!.channelId) {
          <span class="tag"
            >{{ locale.t('workbench.statusBar.channel') }} {{ user()!.channelId }}</span
          >
        } @else {
          <span class="tag">{{ locale.t('admin.platformWide') }}</span>
        }
        <button class="primary" type="submit" [attr.form]="formId" [disabled]="busy() || !dirty()">
          {{ locale.t('admin.save') }}
        </button>
        <button type="button" [disabled]="busy() || !dirty()" (click)="revert()">
          {{ locale.t('admin.revert') }}
        </button>
      </atlas-editor-header>
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }

      <section>
        <h3>{{ locale.t('admin.profile') }}</h3>
        <form class="fields" [id]="formId" (ngSubmit)="saveName()">
          <label>
            <span>{{ locale.t('admin.name') }}</span>
            <input name="name" [ngModel]="name()" (ngModelChange)="setName($event)" />
          </label>
        </form>
        <dl class="facts">
          <dt>{{ locale.t('admin.lastLogin') }}</dt>
          <dd>{{ (user()!.lastLogin | when) || '—' }}</dd>
          <dt>{{ locale.t('admin.lastPasswordChange') }}</dt>
          <dd>{{ (user()!.lastPasswordChange | when) || '—' }}</dd>
          <dt>permVersion</dt>
          <dd>{{ user()!.permVersion }}</dd>
        </dl>
      </section>

      <section>
        <h3>{{ locale.t('admin.account') }}</h3>
        <div class="row">
          @if (user()!.state === 'disabled' || user()!.state === 'locked') {
            <button type="button" [disabled]="busy()" (click)="setState('active')">
              {{ locale.t(user()!.state === 'locked' ? 'admin.unlock' : 'admin.enable') }}
            </button>
          } @else {
            <!-- The consequence is on the button, not in a dialog: disabling revokes every
                 session at once (iam.yaml updateUser), and a person about to press it should
                 read that where they are looking. -->
            <button
              type="button"
              class="danger"
              [disabled]="busy() || isSelf()"
              [title]="isSelf() ? locale.t('admin.notYourself') : locale.t('admin.disableWhy')"
              (click)="setState('disabled')"
            >
              {{ locale.t('admin.disable') }}
            </button>
            <span class="muted">{{ locale.t('admin.disableWhy') }}</span>
          }
        </div>
        @if (isService()) {
          <p class="muted">{{ locale.t('admin.service.noPassword') }}</p>
        } @else {
          <form class="row" (ngSubmit)="setPassword()">
            <label>
              <span>{{ locale.t('admin.newPassword') }}</span>
              <input
                name="password"
                type="password"
                autocomplete="new-password"
                [(ngModel)]="password"
                minlength="8"
              />
            </label>
            <button type="submit" [disabled]="busy() || password.length < 8">
              {{ locale.t('admin.setPassword') }}
            </button>
          </form>
        }
      </section>

      @if (isService()) {
        <section data-part="client-secrets">
          <h3>{{ locale.t('admin.service.secrets') }}</h3>
          <p class="muted">{{ locale.t('admin.service.secretsWhy') }}</p>
          @if (secret(); as s) {
            <div class="secret" role="alert">
              <p>
                <strong>{{ locale.t('admin.service.secretOnce') }}</strong>
              </p>
              <p class="muted">
                {{ locale.t('admin.service.clientId') }} <code dir="ltr">{{ user()!.id }}</code>
              </p>
              <code dir="ltr" class="value">{{ s }}</code>
              <div class="row">
                <button type="button" (click)="copy(s)">{{ locale.t('outbound.copy') }}</button>
                <button type="button" class="link" (click)="secret.set(null)">
                  {{ locale.t('outbound.stored') }}
                </button>
              </div>
            </div>
          }
          <form class="row" (ngSubmit)="issueSecret()">
            <input
              name="secretLabel"
              [attr.aria-label]="locale.t('admin.service.labelHint')"
              [(ngModel)]="secretLabel"
              maxlength="120"
              autocomplete="off"
              [placeholder]="locale.t('admin.service.labelHint')"
            />
            <button type="submit" [disabled]="busy() || liveSecrets() >= 2">
              {{ locale.t('admin.service.issue') }}
            </button>
            @if (liveSecrets() >= 2) {
              <span class="muted">{{ locale.t('admin.service.cap') }}</span>
            }
          </form>
          @if (secrets().length === 0) {
            <p class="muted">{{ locale.t('admin.service.none') }}</p>
          } @else {
            <ul class="grants">
              @for (c of secrets(); track c.id) {
                <li [class.revoked]="c.revokedAt">
                  <code dir="ltr">asc_{{ c.prefix }}…</code>
                  <span class="what">{{ c.label ?? '' }} · {{ c.createdAt | when }}</span>
                  @if (c.revokedAt) {
                    <span class="state" data-state="disabled"
                      >{{ locale.t('outbound.revoked') }} {{ c.revokedAt | when }}</span
                    >
                  } @else {
                    <button
                      type="button"
                      class="link"
                      [disabled]="busy()"
                      (click)="revokeSecret(c)"
                    >
                      {{ locale.t('admin.revoke') }}
                    </button>
                  }
                </li>
              }
            </ul>
          }
        </section>
      }

      <section>
        <h3>{{ locale.t('admin.grants') }}</h3>
        @if (assignments().length === 0) {
          <p class="muted">{{ locale.t('admin.noGrants') }}</p>
        } @else {
          <ul class="grants">
            @for (a of assignments(); track a.id) {
              <li>
                @if (a.roleId) {
                  <span class="kind">{{ locale.t('admin.role') }}</span>
                  <span class="what">{{ roleName(a.roleId) }}</span>
                } @else {
                  <span class="kind">{{ locale.t('admin.rule') }}</span>
                  <span class="what">{{ describeRule(a) }}</span>
                }
                <button type="button" class="link" [disabled]="busy()" (click)="revoke(a)">
                  {{ locale.t('admin.revoke') }}
                </button>
              </li>
            }
          </ul>
        }
        <form class="row" (ngSubmit)="grantRole()">
          <label>
            <span>{{ locale.t('admin.grantRole') }}</span>
            <select name="role" [(ngModel)]="roleId">
              <option value="">—</option>
              @for (role of grantableRoles(); track role.id) {
                <option [value]="role.id">{{ role.name ?? role.id }}</option>
              }
            </select>
          </label>
          <button type="submit" [disabled]="busy() || !roleId">
            {{ locale.t('admin.grant') }}
          </button>
        </form>
        <form class="row" (ngSubmit)="grantRule()">
          <label>
            <span>{{ locale.t('admin.grantRule') }}</span>
            <input
              name="permissions"
              [(ngModel)]="permissions"
              placeholder="asset:read, schedule:write"
              autocomplete="off"
            />
          </label>
          <atlas-category-scope [(paths)]="categoryPaths" />
          <fieldset class="states">
            <legend>{{ locale.t('admin.ruleStates') }}</legend>
            @for (s of assetStates; track s) {
              <label class="check">
                <input
                  type="checkbox"
                  [name]="'state-' + s"
                  [checked]="ruleStates().includes(s)"
                  (change)="toggleState(s, $any($event.target).checked)"
                />
                <span>{{ locale.t('dashboard.state.' + s) }}</span>
              </label>
            }
          </fieldset>
          <button type="submit" [disabled]="busy() || parsedPermissions().length === 0">
            {{ locale.t('admin.grant') }}
          </button>
        </form>
        <p class="muted">{{ locale.t('admin.ruleScope') }}</p>
      </section>
    }
  `,
  styleUrl: './admin-editor.scss',
  styles: `
    fieldset.states {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--spacing-size40) var(--spacing-size80);
      margin: 0;
      padding: 0;
      border: none;
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    fieldset.states legend {
      padding: 0;
      margin-block-end: 2px;
    }
    fieldset.states label.check {
      display: inline-flex;
      flex: none;
      align-items: center;
      gap: 4px;
    }
    .secret {
      border: 1px solid var(--color-border);
      padding: var(--spacing-size80);
      margin-block-end: var(--spacing-size80);
    }
    .secret .value {
      display: block;
      word-break: break-all;
      margin-block: var(--spacing-size40);
    }
  `,
})
export class UserEditor implements OnInit {
  readonly userId = input.required<string>();
  readonly tabId = input.required<string>();
  /** The form the header's Save submits. */
  protected readonly formId = formId();

  private readonly api = inject(UsersService);
  private readonly editors = inject(EditorStore);
  private readonly session = inject(SessionStore);
  protected readonly locale = inject(LocaleService);
  private readonly announcer = inject(Announcer);

  protected readonly user = signal<User | null>(null);
  protected readonly assignments = signal<Assignment[]>([]);
  protected readonly roles = signal<Role[]>([]);
  protected readonly loadError = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly name = signal('');
  protected readonly dirty = signal(false);
  protected password = '';
  protected secretLabel = '';
  protected roleId = '';
  /** ADR-0013: a service principal's client secrets, and the one just issued — held until dismissed. */
  protected readonly secrets = signal<ClientSecret[]>([]);
  protected readonly secret = signal<string | null>(null);
  protected readonly isService = computed(() => this.user()?.kind === 'service');
  protected readonly liveSecrets = computed(
    () => this.secrets().filter((c) => !c.revokedAt).length,
  );
  /** The lifecycle states the next rule is narrowed to (authorization-model §5); none = any. */
  protected readonly assetStates = ASSET_STATES;
  protected readonly ruleStates = signal<string[]>([]);
  protected permissions = '';

  /** Disabling yourself would revoke the session doing it — refused here before IAM refuses it. */
  protected readonly isSelf = computed(() => this.user()?.id === this.session.userId());
  /** Roles not already held: a second grant of the same role is a 409 IAM would return anyway. */
  protected readonly grantableRoles = computed(() => {
    const held = new Set(this.assignments().map((a) => a.roleId));
    return this.roles().filter((r) => !held.has(r.id));
  });
  /** Read on each check rather than a `computed`: `permissions` is a form field, not a signal. */
  protected parsedPermissions(): string[] {
    return parsePermissions(this.permissions);
  }

  ngOnInit(): void {
    this.reload();
  }

  protected reload(): void {
    this.loadError.set(null);
    this.api.get(this.userId()).subscribe({
      next: (user) => {
        this.user.set(user);
        this.name.set(user.name ?? '');
        this.setDirty(false);
        if (user.kind === 'service') this.loadSecrets();
      },
      error: () => this.loadError.set(this.locale.t('admin.loadError')),
    });
    this.api.assignments(this.userId()).subscribe({
      next: (list) => this.assignments.set(list),
      error: () => this.loadError.set(this.locale.t('admin.loadError')),
    });
    this.api.roles().subscribe({ next: (list) => this.roles.set(list), error: () => undefined });
  }

  protected setName(value: string): void {
    this.name.set(value);
    this.setDirty(value.trim() !== (this.user()?.name ?? ''));
  }

  /** Back to the name as last read, the one field Save sends. */
  protected revert(): void {
    this.name.set(this.user()?.name ?? '');
    this.setDirty(false);
  }

  protected saveName(): void {
    if (!this.dirty() || this.busy()) return;
    this.write({ name: this.name().trim() });
  }

  protected setState(state: 'active' | 'disabled'): void {
    if (state === 'disabled' && this.isSelf()) return;
    this.write({ state });
  }

  protected setPassword(): void {
    if (this.password.length < 8) return;
    this.write({ password: this.password }, () => (this.password = ''));
  }

  protected issueSecret(): void {
    if (this.busy() || !this.isService()) return;
    this.busy.set(true);
    this.error.set(null);
    const label = this.secretLabel.trim();
    this.api.issueClientSecret(this.userId(), label === '' ? undefined : label).subscribe({
      next: ({ secret, clientSecret }) => {
        this.busy.set(false);
        this.secretLabel = '';
        this.secret.set(clientSecret);
        this.secrets.update((list) => [secret, ...list]);
      },
      error: (err) => this.fail(err),
    });
  }

  protected revokeSecret(c: ClientSecret): void {
    if (this.busy()) return;
    if (!globalThis.confirm?.(this.locale.t('admin.service.revokeConfirm'))) return;
    this.busy.set(true);
    this.error.set(null);
    this.api.revokeClientSecret(this.userId(), c.id).subscribe({
      next: (revoked) => {
        this.busy.set(false);
        this.secrets.update((list) => list.map((x) => (x.id === revoked.id ? revoked : x)));
      },
      error: (err) => this.fail(err),
    });
  }

  protected copy(secret: string): void {
    void globalThis.navigator?.clipboard?.writeText(secret);
  }

  protected toggleState(state: string, on: boolean): void {
    this.ruleStates.update((list) =>
      on ? [...new Set([...list, state])] : list.filter((s) => s !== state),
    );
  }

  private loadSecrets(): void {
    this.api.clientSecrets(this.userId()).subscribe({
      next: (list) => this.secrets.set(list),
      error: () => this.error.set(this.locale.t('admin.loadError')),
    });
  }

  protected grantRole(): void {
    if (!this.roleId) return;
    this.grant({ roleId: this.roleId }, () => (this.roleId = ''));
  }

  /** Category subtrees the next rule is narrowed to (authorization-model §4); none = channel-wide. */
  protected readonly categoryPaths = signal<string[]>([]);

  /** The next rule's scope: the channel, and the chosen category subtrees if any. */
  private scopeOf(
    channelId: string | null | undefined,
  ): { scope: NonNullable<Rule['scope']> } | Record<string, never> {
    const paths = this.categoryPaths();
    const states = this.ruleStates();
    if (!channelId && paths.length === 0 && states.length === 0) return {};
    return {
      scope: {
        ...(channelId ? { channelIds: [channelId] } : {}),
        ...(paths.length > 0 ? { categoryPaths: paths } : {}),
        ...(states.length > 0 ? { states } : {}),
      },
    };
  }

  /** A rule scoped to the user's own channel — the one an admin here may grant (iam admin.ts). */
  protected grantRule(): void {
    const permissions = this.parsedPermissions();
    if (permissions.length === 0) return;
    const channelId = this.user()?.channelId;
    this.grant(
      {
        rule: {
          id: ulid(),
          effect: 'allow',
          permissions,
          ...this.scopeOf(channelId),
        },
      },
      () => {
        this.permissions = '';
        this.categoryPaths.set([]);
        this.ruleStates.set([]);
      },
    );
  }

  protected revoke(assignment: Assignment): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    this.api.revoke(this.userId(), assignment.id).subscribe({
      next: () => {
        this.assignments.update((list) => list.filter((a) => a.id !== assignment.id));
        this.busy.set(false);
      },
      error: (err) => this.fail(err),
    });
  }

  protected roleName(roleId: string): string {
    const role = this.roles().find((r) => r.id === roleId);
    return role?.name ?? roleId;
  }

  protected describeRule(a: Assignment): string {
    const rule = a.rule;
    if (!rule) return '';
    const scope = describeScope(rule.scope);
    const effect = rule.effect === 'deny' ? 'deny ' : '';
    return `${effect}${rule.permissions.join(', ')}${scope}`;
  }

  private write(patch: Parameters<UsersService['update']>[1], then?: () => void): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    this.api.update(this.userId(), patch).subscribe({
      next: (user) => {
        this.announcer.say(this.locale.t('editor.saved'));
        this.user.set(user);
        this.name.set(user.name ?? '');
        this.setDirty(false);
        this.busy.set(false);
        then?.();
      },
      error: (err) => this.fail(err),
    });
  }

  private grant(input: Parameters<UsersService['grant']>[1], then?: () => void): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    this.api.grant(this.userId(), input).subscribe({
      next: (assignment) => {
        this.announcer.say(this.locale.t('editor.saved'));
        this.assignments.update((list) => [...list, assignment]);
        this.busy.set(false);
        then?.();
      },
      error: (err) => this.fail(err),
    });
  }

  private fail(err: { error?: { message?: string } }): void {
    this.error.set(err?.error?.message ?? this.locale.t('admin.writeError'));
    this.busy.set(false);
  }

  private setDirty(dirty: boolean): void {
    this.dirty.set(dirty);
    this.editors.setDirty(this.tabId(), dirty);
  }
}

/** "asset:read, schedule:write" → the permissions, trimmed, de-duplicated, `noun:verb` only. */
export function parsePermissions(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[,\s]+/)
        .map((p) => p.trim())
        .filter((p) => /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/.test(p)),
    ),
  ];
}
