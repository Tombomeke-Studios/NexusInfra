// Custom platform roles — the rules for making, editing and deleting one.
//
// Pure, like platform.ts: every check takes the role table, so the whole set
// is unit-tested without a database. `roleRoutes.ts` is the HTTP side.
//
// The rules (Liam, 2026-12-07): owner and admin are locked; observer and user
// keep their names and cannot be deleted, but their permissions can change;
// you only put permissions you hold into a role, and only edit or delete a
// role whose permissions you all hold; on the hosted edition the default role
// — the one every new customer gets, `user` unless changed — never holds
// account, role or billing administration. Owner and admin are never the
// default, and the default is never deleted.

import {
  PLATFORM_PERMISSIONS,
  canOnPlatform,
  holdsEveryPermissionOf,
  isBuiltInRole,
  isLockedRole,
  isPlatformPermission,
  missingRequirements,
  type PlatformPermission,
  type RoleTable,
} from './platform.js';

/** How many roles an administrator may add beside the built-ins. */
export const MAX_CUSTOM_ROLES = 50;

/** What the default role can never hold on the hosted edition, where every customer signs up with it. */
export const HOSTED_DEFAULT_FORBIDDEN: readonly PlatformPermission[] = ['accounts.view', 'accounts.manage', 'accounts.roles', 'roles.manage', 'billing.admin'];

/** The permissions `slug` may not be given at all here, whoever asks: on hosted, the default role's. */
export function forbiddenPermissions(slug: string, hosted: boolean, table: RoleTable): PlatformPermission[] {
  return hosted && slug === table.defaultRole ? [...HOSTED_DEFAULT_FORBIDDEN] : [];
}

/** Why `name` cannot be a role's name, or null. Shown beside every account, so plain text. */
export function roleNameProblem(name: unknown, table: RoleTable, except?: string): string | null {
  if (typeof name !== 'string' || !name.trim()) return 'a role needs a name';
  if (name.trim().length > 32) return "a role's name is at most 32 characters";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f‪-‮⁦-⁩]/.test(name)) return "a role's name cannot contain control characters";
  const wanted = name.trim().toLowerCase();
  for (const role of table.values()) {
    if (role.slug !== except && role.name.toLowerCase() === wanted) return 'a role with that name exists';
  }
  return null;
}

/**
 * The slug for a new role named `name`: lower-case letters, digits and dashes,
 * never one that is taken or built in (`-2`, `-3`… when it would be). Fixed
 * once made — accounts point at it — so a rename changes only the name.
 */
export function slugFor(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/-+$/, '') || 'role';
  let slug = base;
  for (let n = 2; used.has(slug) || isBuiltInRole(slug); n++) slug = `${base}-${n}`;
  return slug;
}

/** A permission list from a request: every entry a known permission, no repeats, in the usual order. */
export function parsePermissions(value: unknown): { ok: true; permissions: PlatformPermission[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: 'permissions must be a list' };
  const unknown = value.filter((p) => !isPlatformPermission(p));
  if (unknown.length) return { ok: false, error: `not a permission: ${unknown.map(String).join(', ')}` };
  return { ok: true, permissions: PLATFORM_PERMISSIONS.filter((p) => value.includes(p)) };
}

export interface RoleChangeInput {
  /** The caller's own role. */
  actor: string;
  /** The role being edited, or null for a new one. */
  slug: string | null;
  /** The permissions asked for. */
  permissions: readonly PlatformPermission[];
  hosted: boolean;
  table: RoleTable;
}

/** Why the caller may not give a role these permissions, with the HTTP status; null when they may. */
export function roleChangeProblem(input: RoleChangeInput): { status: number; error: string } | null {
  const { actor, slug, permissions, hosted, table } = input;
  if (slug !== null) {
    if (isLockedRole(slug)) return { status: 409, error: 'Owner and Admin always hold every permission and cannot be changed' };
    if (!holdsEveryPermissionOf(actor, slug, table)) return { status: 403, error: "you can only change a role whose permissions you all hold" };
  }
  const alone = missingRequirements(permissions);
  if (alone.length) return { status: 400, error: alone.map((m) => `${m.permission} adds to ${m.requires}: give that too`).join('; ') };
  const beyond = permissions.filter((p) => !canOnPlatform(actor, p, table));
  if (beyond.length) return { status: 403, error: `you can only give permissions you hold yourself: ${beyond.join(', ')}` };
  const forbidden = slug === null ? [] : permissions.filter((p) => forbiddenPermissions(slug, hosted, table).includes(p));
  if (forbidden.length) return { status: 400, error: `every new account gets this role here, so it cannot hold ${forbidden.join(', ')}` };
  return null;
}

/**
 * Why the caller may not make `slug` the role every new account gets, with
 * the HTTP status; null when they may. Never owner or admin; only a role whose
 * permissions you all hold (the subset rule); on hosted, never one holding
 * what the default may not (`HOSTED_DEFAULT_FORBIDDEN`).
 */
export function defaultRoleProblem(input: { actor: string; slug: string; hosted: boolean; table: RoleTable }): { status: number; error: string } | null {
  const { actor, slug, hosted, table } = input;
  const role = table.get(slug);
  if (!role) return { status: 404, error: 'role not found' };
  if (isLockedRole(slug)) return { status: 400, error: 'Owner and Admin can never be the role new accounts get' };
  if (!holdsEveryPermissionOf(actor, slug, table)) return { status: 403, error: 'you can only make a role whose permissions you all hold the default' };
  const forbidden = hosted ? role.permissions.filter((p) => HOSTED_DEFAULT_FORBIDDEN.includes(p)) : [];
  if (forbidden.length) return { status: 400, error: `every new account would get this role here, so it cannot hold ${forbidden.join(', ')}` };
  return null;
}

/**
 * Why the caller may not delete `slug`, moving its accounts to `replacement`;
 * null when they may. Never the default role: another is chosen first, so new
 * accounts always have one to get.
 */
export function roleDeleteProblem(input: { actor: string; slug: string; replacement: string; table: RoleTable }): { status: number; error: string } | null {
  const { actor, slug, replacement, table } = input;
  if (isBuiltInRole(slug)) return { status: 409, error: 'a built-in role cannot be deleted' };
  if (!holdsEveryPermissionOf(actor, slug, table)) return { status: 403, error: 'you can only delete a role whose permissions you all hold' };
  if (slug === table.defaultRole) return { status: 409, error: 'new accounts get this role; make another role the default first' };
  if (replacement === slug || !table.has(replacement)) return { status: 400, error: 'choose another existing role for its accounts' };
  if (isLockedRole(replacement)) return { status: 400, error: 'its accounts can only move to a role below Admin' };
  if (!holdsEveryPermissionOf(actor, replacement, table)) return { status: 403, error: 'you can only give a role whose permissions you all hold' };
  return null;
}
