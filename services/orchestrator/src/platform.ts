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
import type { PlatformRole } from './users.js';

export type PlatformPermission =
  /** Create servers of your own. */
  | 'servers.create'
  /** See every server on the panel, as a viewer (status, stats, logs, settings — no secrets). */
  | 'servers.all.view'
  /** Manage every server on the panel, as its owner. */
  | 'servers.all.manage'
  /** Bind a directory of a node into a server (#268) — a host-escape primitive. */
  | 'servers.importDirectory'
  /** See nodes whole (addresses, agent URL, link state), their disk and history. */
  | 'nodes.view'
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
  | 'billing.admin';

export const PLATFORM_PERMISSIONS: readonly PlatformPermission[] = [
  'servers.create',
  'servers.all.view',
  'servers.all.manage',
  'servers.importDirectory',
  'nodes.view',
  'nodes.manage',
  'proxy.view',
  'proxy.manage',
  'accounts.view',
  'accounts.manage',
  'accounts.roles',
  'system.view',
  'ports.outsideRange',
  'databases.expose',
  'notify.nodeEvents',
  'notify.privateWebhooks',
  'billing.admin',
];

const USER: readonly PlatformPermission[] = ['servers.create'];

/**
 * Sees the whole panel, changes nothing (Liam, 2026-12-06): every server as a
 * server viewer — status, stats, logs, settings, but never environment values,
 * files, the console or the terminal, which can hold passwords — the nodes
 * whole, the accounts and the System page. Cannot create or own servers.
 */
const OBSERVER: readonly PlatformPermission[] = ['servers.all.view', 'nodes.view', 'accounts.view', 'system.view', 'notify.nodeEvents'];

/**
 * Owner and admin hold everything. What sets an owner apart is not a permission
 * but rank: only an owner may touch an admin or make someone an owner
 * (`accountActionProblem`).
 */
const ADMIN: readonly PlatformPermission[] = PLATFORM_PERMISSIONS;

export const PLATFORM_ROLE_PERMISSIONS: Record<PlatformRole, readonly PlatformPermission[]> = {
  owner: ADMIN,
  admin: ADMIN,
  observer: OBSERVER,
  user: USER,
};

/** Whether `role` holds `permission`. An unknown role holds nothing. */
export function canOnPlatform(role: PlatformRole | string | null | undefined, permission: PlatformPermission): boolean {
  if (!role) return false;
  return (PLATFORM_ROLE_PERMISSIONS as Record<string, readonly PlatformPermission[] | undefined>)[role]?.includes(permission) ?? false;
}

/** Everything `role` holds — what `/me` tells the panel, so it never mirrors this table. */
export function platformPermissionsOf(role: PlatformRole | string | null | undefined): PlatformPermission[] {
  return PLATFORM_PERMISSIONS.filter((p) => canOnPlatform(role, p));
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
  'nodes.manage',
  'proxy.view',
  'proxy.manage',
  'accounts.view',
  'accounts.manage',
  'accounts.roles',
  'system.view',
  'databases.expose',
  'billing.admin',
]);

export function needsAdminScope(permission: PlatformPermission): boolean {
  return ADMIN_SCOPED.has(permission);
}

/**
 * Whether this caller may use `permission`: their role holds it, and an API
 * token also holds the `admin` scope where the permission needs one.
 */
export function holdsPlatformPermission(
  caller: { platformRole: PlatformRole | string; scopes?: readonly ApiScope[] },
  permission: PlatformPermission
): boolean {
  if (!canOnPlatform(caller.platformRole, permission)) return false;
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
// installation.

/** What can be done to an account from the Accounts page. */
export type AccountAction = 'password' | 'edit' | 'role' | 'disable' | 'delete';

// An observer ranks with a user: any account manager may manage one.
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
}

/**
 * Why `actor` may not do `action` to `target`, or null when they may. Whether
 * the actor manages accounts at all is the route's permission check; this is
 * the rank on top of it.
 */
export function accountActionProblem(input: AccountActionInput): string | null {
  const { actor, target, action, newRole, ownerCount } = input;
  const self = actor.id === target.id;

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
    }
    return null;
  }

  if (target.platformRole === 'owner') return "only an owner can change their own account; owners cannot change each other's";
  if (target.platformRole === 'admin' && actor.platformRole !== 'owner') return "only an owner can change an administrator's account";
  if (action === 'role' && newRole !== undefined && rankOf(newRole) >= rankOf('admin') && actor.platformRole !== 'owner') {
    return 'only an owner can make someone an administrator or an owner';
  }
  return null;
}

/** Why `actor` may not create an account with `role`, or null. */
export function createAccountProblem(actor: { platformRole: string }, role: string): string | null {
  if (rankOf(role) >= rankOf('admin') && actor.platformRole !== 'owner') {
    return 'only an owner can create an administrator or an owner';
  }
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
  roles: readonly string[]
): { actions: AccountAction[]; roles: string[] } {
  const actions = ACCOUNT_ACTIONS.filter((action) => action === 'role' || !accountActionProblem({ actor, target, action, ownerCount }));
  const assignable = roles.filter((r) => r !== target.platformRole && !accountActionProblem({ actor, target, action: 'role', newRole: r, ownerCount }));
  return { actions: assignable.length ? actions : actions.filter((a) => a !== 'role'), roles: assignable };
}
