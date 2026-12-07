// What `GET /me` answers as `permissions` for a built-in role — the orchestrator's
// `platform.ts`, copied for tests only. The panel itself never computes it.
import type { PlatformPermission } from '../platformAccess';

const ALL: PlatformPermission[] = [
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

export function permissionsFor(role: string): PlatformPermission[] {
  if (role === 'owner' || role === 'admin') return ALL;
  if (role === 'user') return ['servers.create'];
  if (role === 'observer') return ['servers.all.view', 'nodes.view', 'nodes.stats', 'nodes.network', 'accounts.view', 'system.view', 'notify.nodeEvents'];
  return [];
}
