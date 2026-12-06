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
 * Owner and admin hold everything. What sets an owner apart is not a permission
 * but rank: only an owner may touch an admin or make someone an owner
 * (`accountActionProblem`).
 */
const ADMIN: readonly PlatformPermission[] = PLATFORM_PERMISSIONS;

export const PLATFORM_ROLE_PERMISSIONS: Record<PlatformRole, readonly PlatformPermission[]> = {
  owner: ADMIN,
  admin: ADMIN,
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
