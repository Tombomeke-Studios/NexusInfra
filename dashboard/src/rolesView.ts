// The Roles list's wording and rules, pure. What a role holds, who may change
// it and what it can never get all come from `GET /roles`; this only words and
// groups them. Hiding or greying a control is never a security measure — the
// API refuses regardless.

import type { PermissionGroup, PermissionInfo, PlatformRoleInfo } from './api';
import type { PlatformPermission } from './platformAccess';

const GROUPS: { group: PermissionGroup; label: string }[] = [
  { group: 'servers', label: 'Servers' },
  { group: 'nodes', label: 'Nodes' },
  { group: 'proxy', label: 'Reverse proxy' },
  { group: 'accounts', label: 'Accounts and roles' },
  { group: 'system', label: 'System' },
  { group: 'other', label: 'Other' },
];

/** The permissions in the editor's groups, in order; a group with none is left out. */
export function groupPermissions(catalog: readonly PermissionInfo[]): { group: PermissionGroup; label: string; permissions: PermissionInfo[] }[] {
  return GROUPS.map((g) => ({ ...g, permissions: catalog.filter((p) => p.group === g.group) })).filter((g) => g.permissions.length > 0);
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "All permissions" for owner and admin, else how many. */
export function permissionCount(role: Pick<PlatformRoleInfo, 'locked' | 'permissions'>): string {
  return role.locked ? 'All permissions' : count(role.permissions.length, 'permission');
}

export function accountCount(n: number): string {
  return count(n, 'account');
}

/** A role's name, or its slug when the list does not have it (a role that is gone holds nothing). */
export function roleName(roles: readonly PlatformRoleInfo[] | null, slug: string): string {
  return roles?.find((r) => r.slug === slug)?.name ?? slug;
}

/** Whether accounts with this role may own servers — who may take over a deleted account's. */
export function canOwnServers(roles: readonly PlatformRoleInfo[] | null, slug: string): boolean {
  const role = roles?.find((r) => r.slug === slug);
  // Without the list, only what the account page knew before roles were data.
  return role ? role.permissions.includes('servers.create') : slug !== 'observer';
}

/**
 * Why a permission's box is greyed out in this role's editor, or null when it
 * may be ticked: the role cannot change, it can never hold it here, or you do
 * not hold it yourself (the subset rule).
 */
export function permissionLock(role: Pick<PlatformRoleInfo, 'editable' | 'forbidden'> | null, permission: PlatformPermission, mine: readonly PlatformPermission[]): string | null {
  if (role && !role.editable) return 'You cannot change this role';
  if (role?.forbidden.includes(permission)) return 'Every new account gets this role, so it cannot hold this here';
  if (!mine.includes(permission)) return 'You can only give permissions you hold yourself';
  return null;
}

/**
 * Keep a permission that only adds to another (`requires`, e.g. node stats on
 * top of seeing the nodes) together with that one: ticking it ticks its base,
 * unticking the base unticks it. `before` is the list before the change.
 */
export function withBases(catalog: readonly PermissionInfo[], before: readonly PlatformPermission[], after: readonly PlatformPermission[]): PlatformPermission[] {
  const next = new Set(after);
  for (const p of catalog) {
    if (!p.requires || !next.has(p.id) || next.has(p.requires)) continue;
    if (before.includes(p.id)) next.delete(p.id);
    else next.add(p.requires);
  }
  return catalog.map((c) => c.id).filter((id) => next.has(id));
}

/**
 * "Select all" / "Clear all" over some of the permissions — the whole list or
 * one group (Liam: tick everything, then untick what the role should not get).
 * It only touches the boxes that may be ticked: one greyed out (not yours to
 * give, or never for this role) stays as it is. Clears when every box it may
 * tick is ticked, else ticks them all. Null when there is nothing it may tick.
 * `next` keeps the catalogue's order.
 */
export function selectAllToggle(
  catalog: readonly PermissionInfo[],
  within: readonly PermissionInfo[],
  picked: readonly PlatformPermission[],
  lockOf: (p: PlatformPermission) => string | null
): { label: 'Select all' | 'Clear all'; next: PlatformPermission[] } | null {
  const free = within.map((p) => p.id).filter((p) => !lockOf(p));
  if (!free.length) return null;
  if (free.every((p) => picked.includes(p))) return { label: 'Clear all', next: withBases(catalog, picked, picked.filter((p) => !free.includes(p))) };
  return { label: 'Select all', next: withBases(catalog, picked, catalog.map((c) => c.id).filter((p) => picked.includes(p) || free.includes(p))) };
}

/** The roles a deleted role's accounts may move to: another one below admin that you hold all of. */
export function replacementChoices(roles: readonly PlatformRoleInfo[], slug: string, mine: readonly PlatformPermission[]): PlatformRoleInfo[] {
  return roles.filter((r) => r.slug !== slug && !r.locked && r.permissions.every((p) => mine.includes(p)));
}

/** Shown above the default role's permissions: a change there reaches everyone. */
export const DEFAULT_ROLE_WARNING = 'Every new account gets this role — a change here applies to all of them.';

/** What making a role the default does — the danger zone's line and its confirmation. */
export const DEFAULT_ROLE_EFFECT = 'Every account created from now on gets this role: by an administrator unless they pick another, and on a hosted panel everyone who signs up. A deleted role\'s accounts move to it too.';

/** Why the default cannot move to this role, for someone who manages roles. */
export const CANNOT_MAKE_DEFAULT = 'Only a role whose permissions you all hold can be the default — never Owner or Admin, and on hosted none that administers accounts, roles or billing.';

/**
 * Which of `choices` a picker starts on: `preferred` (the server's default
 * role) when it is one of them, else the first. Empty when there are none.
 */
export function startingChoice(choices: readonly string[], preferred: string | undefined): string {
  return preferred !== undefined && choices.includes(preferred) ? preferred : (choices[0] ?? '');
}
