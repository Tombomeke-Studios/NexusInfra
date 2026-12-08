// Platform authorization — what an account may do to the panel itself.
//
// The panel-wide counterpart of access.ts, and pure for the same reason: no
// Express, no database, so the whole matrix is unit-tested. Code asks for a
// *permission*, never a role name. Before this, "is a platform administrator"
// was written out by hand in a dozen places, which is a dozen places to update
// for every new role and one place to forget.
//
// The server role (access.ts) and the platform role stay two different things:
// this says whether you administer the installation; that says what you may do
// to one server.

import { scopeAllowsAdmin, type ApiScope } from './apiTokens.js';

export type PlatformPermission =
  /** Create servers of your own. */
  | 'servers.create'
  /** See every server on the panel, as a viewer (status, stats, logs, settings — no secrets). */
  | 'servers.all.view'
  /** Manage every server on the panel, as its owner. */
  | 'servers.all.manage'
  /** Bind a directory of a node into a server (#268) — a host-escape primitive. */
  | 'servers.importDirectory'
  /**
   * The node pages for administrators: who holds which port on a node, and the
   * base that `nodes.stats` and `nodes.network` add to. The node list itself —
   * name, status, location, maintenance, live figures — every account sees.
   */
  | 'nodes.view'
  /** A node's resource history and disk use per server (adds to `nodes.view`). */
  | 'nodes.stats'
  /** Where a node is: its address, agent URL, connection and link state, proxy address (adds to `nodes.view`). */
  | 'nodes.network'
  /** Add, change, move servers between and remove nodes. */
  | 'nodes.manage'
  /** See the reverse proxy: every node's role and every route. */
  | 'proxy.view'
  /** Change the reverse proxy. */
  | 'proxy.manage'
  /** The list of accounts. */
  | 'accounts.view'
  /** Create accounts, reset passwords, edit, disable and delete — within the rank rules. */
  | 'accounts.manage'
  /** Change an account's platform role — within the rank rules. */
  | 'accounts.roles'
  /** Create, edit and delete platform roles — only with permissions you hold yourself. */
  | 'roles.manage'
  /** The System page: versions and the feature checklist. */
  | 'system.view'
  /** Give a server host ports outside its node's range (#520). */
  | 'ports.outsideRange'
  /** Publish a managed database on the node's LAN (#490). */
  | 'databases.expose'
  /** Be told when a node goes down or comes back. */
  | 'notify.nodeEvents'
  /** Send webhooks to private addresses (the LAN, the panel's own network). */
  | 'notify.privateWebhooks'
  /** The provider's billing pages: plans, every account's credit (hosted). */
  | 'billing.admin'
  /** Add, test, change and remove the panel's private registry logins. */
  | 'registries.manage'
  /** Attach one of the panel's registry logins to a server, so its image is pulled with it. */
  | 'registries.use';

export const PLATFORM_PERMISSIONS: readonly PlatformPermission[] = [
  'servers.create',
  'servers.all.view',
  'servers.all.manage',
  'servers.importDirectory',
  'nodes.view',
  'nodes.stats',
  'nodes.network',
  'nodes.manage',
  'proxy.view',
  'proxy.manage',
  'accounts.view',
  'accounts.manage',
  'accounts.roles',
  'roles.manage',
  'system.view',
  'ports.outsideRange',
  'databases.expose',
  'notify.nodeEvents',
  'notify.privateWebhooks',
  'billing.admin',
  'registries.manage',
  'registries.use',
];

/** How the Roles editor groups the permissions. */
export type PermissionGroup = 'servers' | 'nodes' | 'proxy' | 'accounts' | 'system' | 'other';

/**
 * Each permission's group and the words the panel shows for it — answered by
 * `GET /roles`, so the dashboard keeps no copy of the list. In the order of
 * `PLATFORM_PERMISSIONS`. `requires`: a permission that only adds to another
 * one, and means nothing without it — a role holds it only with that one too.
 */
export const PERMISSION_INFO: Record<PlatformPermission, { group: PermissionGroup; label: string; requires?: PlatformPermission }> = {
  'servers.create': { group: 'servers', label: 'Create servers of their own' },
  'servers.all.view': { group: 'servers', label: 'See every server (no secrets)' },
  'servers.all.manage': { group: 'servers', label: 'Manage every server, as its owner' },
  'servers.importDirectory': { group: 'servers', label: "Bind a node's directory into a server" },
  'nodes.view': { group: 'nodes', label: 'See the node pages and who holds which port' },
  'nodes.stats': { group: 'nodes', label: 'Resource history and disk by server', requires: 'nodes.view' },
  'nodes.network': { group: 'nodes', label: 'Addresses, agent URLs and connections', requires: 'nodes.view' },
  'nodes.manage': { group: 'nodes', label: 'Add, change and remove nodes' },
  'proxy.view': { group: 'proxy', label: 'See the reverse proxy' },
  'proxy.manage': { group: 'proxy', label: 'Change the reverse proxy' },
  'accounts.view': { group: 'accounts', label: 'See the accounts' },
  'accounts.manage': { group: 'accounts', label: 'Create, edit, disable and delete accounts' },
  'accounts.roles': { group: 'accounts', label: "Change an account's role" },
  'roles.manage': { group: 'accounts', label: 'Create, edit and delete roles' },
  'system.view': { group: 'system', label: 'See the System page' },
  'ports.outsideRange': { group: 'other', label: "Use ports outside a node's range" },
  'databases.expose': { group: 'other', label: 'Publish a database on the LAN' },
  'notify.nodeEvents': { group: 'other', label: 'Be told when a node goes down' },
  'notify.privateWebhooks': { group: 'other', label: 'Send webhooks to private addresses' },
  'billing.admin': { group: 'other', label: 'Billing administration (hosted)' },
  'registries.manage': { group: 'other', label: 'Add, test and remove private registry logins' },
  'registries.use': { group: 'other', label: "Pull a server's image with a registry login" },
};

/** The roles every installation has. Owner and admin are locked; observer and user can be edited, never deleted. */
export type BuiltInRole = 'owner' | 'admin' | 'observer' | 'user';

/** Most to least. */
export const BUILT_IN_ROLES: readonly BuiltInRole[] = ['owner', 'admin', 'observer', 'user'];

export function isBuiltInRole(slug: string): slug is BuiltInRole {
  return (BUILT_IN_ROLES as readonly string[]).includes(slug);
}

/**
 * Owner and admin hold every permission, always — including one added in a
 * later release — so their rows cannot be edited and what is stored for them
 * is never read.
 */
export function isLockedRole(slug: string): boolean {
  return slug === 'owner' || slug === 'admin';
}

const USER: readonly PlatformPermission[] = ['servers.create'];

/**
 * Sees the whole panel, changes nothing (Liam, 2026-12-06): every server as a
 * server viewer — status, stats, logs, settings, but never environment values,
 * files, the console or the terminal, which can hold passwords — the nodes
 * whole (their stats and where they are too), the accounts and the System page.
 * Cannot create or own servers.
 */
const OBSERVER: readonly PlatformPermission[] = ['servers.all.view', 'nodes.view', 'nodes.stats', 'nodes.network', 'accounts.view', 'system.view', 'notify.nodeEvents'];

/**
 * Owner and admin hold everything. What sets an owner apart is not a permission
 * but rank: only an owner may touch an admin or make someone an owner
 * (`accountActionProblem`).
 */
const ADMIN: readonly PlatformPermission[] = PLATFORM_PERMISSIONS;

/**
 * The built-in roles as they start. Observer and user are rows an administrator
 * may edit since custom roles; these are what the migration seeded and what
 * stands in if a row is ever missing.
 */
export const PLATFORM_ROLE_PERMISSIONS: Record<BuiltInRole, readonly PlatformPermission[]> = {
  owner: ADMIN,
  admin: ADMIN,
  observer: OBSERVER,
  user: USER,
};

const BUILT_IN_NAMES: Record<BuiltInRole, string> = { owner: 'Owner', admin: 'Admin', observer: 'Observer', user: 'User' };

export function isPlatformPermission(value: unknown): value is PlatformPermission {
  return typeof value === 'string' && (PLATFORM_PERMISSIONS as readonly string[]).includes(value);
}

/** One platform role: what accounts point at (`slug`), what people read (`name`), what it holds. */
export interface PlatformRoleDefinition {
  slug: string;
  name: string;
  permissions: readonly PlatformPermission[];
}

/**
 * Every role there is, by slug — a role not in it holds nothing — and
 * `defaultRole`, the one every new account gets.
 */
export type RoleTable = ReadonlyMap<string, PlatformRoleDefinition> & { readonly defaultRole: string };

/** What new accounts get when the stored default is missing or unusable: as before it could be chosen. */
export const FALLBACK_DEFAULT_ROLE = 'user';

/**
 * `permissions` less any that adds to a permission not among them
 * (`PERMISSION_INFO[p].requires`): `nodes.stats` without `nodes.view` is
 * nothing, so it is never held that way.
 */
export function withRequirements(permissions: readonly PlatformPermission[]): PlatformPermission[] {
  return permissions.filter((p) => {
    const base = PERMISSION_INFO[p].requires;
    return !base || permissions.includes(base);
  });
}

/** The permissions in `permissions` whose base permission is missing — a role cannot be given those alone. */
export function missingRequirements(permissions: readonly PlatformPermission[]): { permission: PlatformPermission; requires: PlatformPermission }[] {
  return permissions.flatMap((p) => {
    const base = PERMISSION_INFO[p].requires;
    return base && !permissions.includes(base) ? [{ permission: p, requires: base }] : [];
  });
}

/**
 * The role table from stored rows (`repo.listPlatformRoles()`). A permission
 * this release does not know is dropped, and so is one whose base permission
 * the row lacks (`withRequirements`); owner and admin get every permission
 * whatever is stored; a built-in row that is missing stands in as it started.
 * Built-ins first, then the rest in the order given. The row marked
 * `isDefault` is the default role — unless it is owner or admin, which never
 * are, or none is marked: then `user`.
 */
export function roleTable(rows: readonly { slug: string; name: string; permissions: readonly string[]; isDefault?: boolean }[]): RoleTable {
  const marked = rows.find((r) => r.isDefault)?.slug;
  const defaultRole = marked && !isLockedRole(marked) ? marked : FALLBACK_DEFAULT_ROLE;
  const table = Object.assign(new Map<string, PlatformRoleDefinition>(), { defaultRole });
  for (const slug of BUILT_IN_ROLES) {
    const row = rows.find((r) => r.slug === slug);
    const permissions = isLockedRole(slug) || !row ? PLATFORM_ROLE_PERMISSIONS[slug] : withRequirements(PLATFORM_PERMISSIONS.filter((p) => row.permissions.includes(p)));
    table.set(slug, { slug, name: BUILT_IN_NAMES[slug], permissions });
  }
  for (const row of rows) {
    if (table.has(row.slug)) continue;
    table.set(row.slug, { slug: row.slug, name: row.name, permissions: withRequirements(PLATFORM_PERMISSIONS.filter((p) => row.permissions.includes(p))) });
  }
  return table;
}

/** The built-in roles alone, as they start — what holds until the stored table is loaded. */
export const BUILT_IN_ROLE_TABLE: RoleTable = roleTable([]);

// The process's current table: loaded from the database at start and again
// after every role change (`roleRoutes.ts`), so a change applies on the next
// request. Everything below takes a table and defaults to this one, so the
// rules stay pure and a test passes its own.
let active: RoleTable = BUILT_IN_ROLE_TABLE;

export function activeRoleTable(): RoleTable {
  return active;
}

export function setActiveRoleTable(table: RoleTable): void {
  active = table;
}

let loads = 0;

/**
 * Read the stored roles into the process's table — at start, after every role
 * change and now and then (`index.ts`). When two reads overlap, only the one
 * started last is kept, so a slow older read never puts back a role just
 * changed. A read that fails throws and leaves the table as it was.
 */
export async function loadRoleTable(source: { listPlatformRoles(): Promise<{ slug: string; name: string; permissions: string[]; isDefault?: boolean }[]> }): Promise<RoleTable> {
  const mine = ++loads;
  const table = roleTable(await source.listPlatformRoles());
  if (mine === loads) active = table;
  return active;
}

/** Whether `role` holds `permission`. An unknown role holds nothing. */
export function canOnPlatform(role: string | null | undefined, permission: PlatformPermission, roles: RoleTable = active): boolean {
  if (!role) return false;
  return roles.get(role)?.permissions.includes(permission) ?? false;
}

/** Everything `role` holds — what `/me` tells the panel, so it never mirrors the table. */
export function platformPermissionsOf(role: string | null | undefined, roles: RoleTable = active): PlatformPermission[] {
  return PLATFORM_PERMISSIONS.filter((p) => canOnPlatform(role, p, roles));
}

/**
 * Whether `holder` holds every permission of `role` — the subset rule (Liam,
 * 2026-12-07): you give a role, or touch an account that has one, only when
 * none of its permissions is beyond your own. An unknown role holds nothing,
 * so anyone may.
 */
export function holdsEveryPermissionOf(holder: string, role: string, roles: RoleTable = active): boolean {
  return platformPermissionsOf(role, roles).every((p) => canOnPlatform(holder, p, roles));
}

/**
 * The permissions an API token may use only with the `admin` scope (#228): the
 * ones that administer the installation. A deploy token on an administrator's
 * account should deploy, not create accounts — and the account holding it
 * usually has no idea it could. Server work (`servers.*`) and the port-range
 * and notification allowances are not gated, as they were not before.
 */
const ADMIN_SCOPED: ReadonlySet<PlatformPermission> = new Set<PlatformPermission>([
  'nodes.view',
  'nodes.stats',
  'nodes.network',
  'nodes.manage',
  'proxy.view',
  'proxy.manage',
  'accounts.view',
  'accounts.manage',
  'accounts.roles',
  'roles.manage',
  'system.view',
  'databases.expose',
  'billing.admin',
  'registries.manage',
]);

export function needsAdminScope(permission: PlatformPermission): boolean {
  return ADMIN_SCOPED.has(permission);
}

/**
 * Whether this caller may use `permission`: their role holds it, and an API
 * token also holds the `admin` scope where the permission needs one.
 */
export function holdsPlatformPermission(
  caller: { platformRole: string; scopes?: readonly ApiScope[] },
  permission: PlatformPermission,
  roles: RoleTable = active
): boolean {
  if (!canOnPlatform(caller.platformRole, permission, roles)) return false;
  if (caller.scopes && needsAdminScope(permission)) return scopeAllowsAdmin(caller.scopes);
  return true;
}

// ---------------------------------------------------------------------------
// Rank — who may touch whose account (Liam, 2026-11-30)
//
// The permissions above say *whether* you manage accounts; rank says *whose*.
// Several owners may exist. An owner's account is touched only by that owner
// (they may step down, never as the last one); an admin's only by an owner;
// everyone else's by anyone holding `accounts.manage`. Without this, any
// administrator an owner appointed could lock that owner out and take the
// installation. Custom roles rank with user and observer, below admin; the
// subset rule (`holdsEveryPermissionOf`) keeps a custom role that manages
// accounts from reaching an account, or giving a role, stronger than its own.

/** What can be done to an account from the Accounts page. */
export type AccountAction = 'password' | 'edit' | 'role' | 'disable' | 'delete';

// An observer ranks with a user: any account manager may manage one. So does
// every custom role, which always sits below admin.
const RANK: Record<string, number> = { user: 1, observer: 1, admin: 2, owner: 3 };

/** An unknown role ranks as the least. */
export function rankOf(role: string): number {
  return RANK[role] ?? 1;
}

export interface AccountActionInput {
  actor: { id: string; platformRole: string };
  target: { id: string; platformRole: string };
  action: AccountAction;
  /** For `role`: the role asked for. */
  newRole?: string;
  /** How many owner accounts exist now. */
  ownerCount: number;
  /** The roles to judge by; the process's current table when absent. */
  roles?: RoleTable;
}

const SUBSET_TARGET = "you can only change an account whose role's permissions you all hold";
const SUBSET_ROLE = 'you can only give a role whose permissions you all hold';

/**
 * Why `actor` may not do `action` to `target`, or null when they may. Whether
 * the actor manages accounts at all is the route's permission check; this is
 * the rank on top of it.
 */
export function accountActionProblem(input: AccountActionInput): string | null {
  const { actor, target, action, newRole, ownerCount, roles = active } = input;
  const self = actor.id === target.id;
  const givesTooMuch = action === 'role' && newRole !== undefined && !holdsEveryPermissionOf(actor.platformRole, newRole, roles);

  if (self) {
    if (action === 'disable') return 'you cannot disable your own account';
    if (action === 'delete') return 'you cannot delete your own account';
    if (action === 'role') {
      if (newRole === undefined || rankOf(newRole) >= rankOf(target.platformRole)) {
        return 'you can only step down to a lower role yourself';
      }
      if (target.platformRole === 'owner' && ownerCount <= 1) {
        return 'you are the last owner; make someone else an owner first';
      }
      if (givesTooMuch) return SUBSET_ROLE;
    }
    return null;
  }

  if (target.platformRole === 'owner') return "only an owner can change their own account; owners cannot change each other's";
  if (target.platformRole === 'admin' && actor.platformRole !== 'owner') return "only an owner can change an administrator's account";
  if (action === 'role' && newRole !== undefined && rankOf(newRole) >= rankOf('admin') && actor.platformRole !== 'owner') {
    return 'only an owner can make someone an administrator or an owner';
  }
  if (!holdsEveryPermissionOf(actor.platformRole, target.platformRole, roles)) return SUBSET_TARGET;
  if (givesTooMuch) return SUBSET_ROLE;
  return null;
}

/** Why `actor` may not create an account with `role`, or null. */
export function createAccountProblem(actor: { platformRole: string }, role: string, roles: RoleTable = active): string | null {
  if (rankOf(role) >= rankOf('admin') && actor.platformRole !== 'owner') {
    return 'only an owner can create an administrator or an owner';
  }
  if (!holdsEveryPermissionOf(actor.platformRole, role, roles)) return SUBSET_ROLE;
  return null;
}

const ACCOUNT_ACTIONS: readonly AccountAction[] = ['password', 'edit', 'role', 'disable', 'delete'];

/**
 * What `actor` may do to `target`, and which roles they may give it — what the
 * Accounts page offers, so it needs no copy of the rank rules. `roles` is the
 * set it may *change to*; the current role is not in it.
 */
export function accountAllowances(
  actor: { id: string; platformRole: string },
  target: { id: string; platformRole: string },
  ownerCount: number,
  roles: readonly string[],
  table: RoleTable = active
): { actions: AccountAction[]; roles: string[] } {
  const actions = ACCOUNT_ACTIONS.filter((action) => action === 'role' || !accountActionProblem({ actor, target, action, ownerCount, roles: table }));
  const assignable = roles.filter((r) => r !== target.platformRole && !accountActionProblem({ actor, target, action: 'role', newRole: r, ownerCount, roles: table }));
  return { actions: assignable.length ? actions : actions.filter((a) => a !== 'role'), roles: assignable };
}
