// What the signed-in account may do to the panel itself. The list comes from
// `GET /me` (`permissions`), computed by the orchestrator's `platform.ts` — the
// panel keeps no copy of the matrix, so a new or custom role needs no change
// here. Hiding a control is never a security measure; the API decides.

import type { CurrentUser } from './api';

export type PlatformPermission =
  | 'servers.create'
  | 'servers.all.view'
  | 'servers.all.manage'
  | 'servers.importDirectory'
  | 'nodes.view'
  | 'nodes.stats'
  | 'nodes.network'
  | 'nodes.manage'
  | 'proxy.view'
  | 'proxy.manage'
  | 'accounts.view'
  | 'accounts.manage'
  | 'accounts.roles'
  | 'roles.manage'
  | 'system.view'
  | 'ports.outsideRange'
  | 'databases.expose'
  | 'notify.nodeEvents'
  | 'notify.privateWebhooks'
  | 'billing.admin'
  | 'registries.manage'
  | 'registries.use';

/** Whether `me` holds `permission`. No account, or an answer without the list, holds nothing. */
export function hasPermission(me: Pick<CurrentUser, 'permissions'> | null | undefined, permission: PlatformPermission): boolean {
  return me?.permissions?.includes(permission) ?? false;
}
