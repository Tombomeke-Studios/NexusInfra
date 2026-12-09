import { describe, it, expect } from 'vitest';
import type { PermissionInfo, PlatformRoleInfo } from './api';
import type { PlatformPermission } from './platformAccess';
import { accountCount, canOwnServers, groupPermissions, permissionCount, permissionLock, replacementChoices, roleName, selectAllToggle, startingChoice, withBases } from './rolesView';

const role = (slug: string, permissions: PlatformRoleInfo['permissions'], extra: Partial<PlatformRoleInfo> = {}): PlatformRoleInfo => ({
  slug,
  name: slug[0].toUpperCase() + slug.slice(1),
  builtIn: ['owner', 'admin', 'observer', 'user'].includes(slug),
  locked: slug === 'owner' || slug === 'admin',
  permissions,
  accounts: 0,
  editable: true,
  deletable: false,
  forbidden: [],
  isDefault: slug === 'user',
  canMakeDefault: false,
  ...extra,
});

const roles = [
  role('owner', ['servers.create', 'nodes.view']),
  role('admin', ['servers.create', 'nodes.view']),
  role('observer', ['nodes.view']),
  role('user', ['servers.create']),
  role('support', ['accounts.view']),
];

describe('rolesView', () => {
  it('groups permissions in the editor order and leaves empty groups out', () => {
    const catalog: PermissionInfo[] = [
      { id: 'billing.admin', group: 'other', label: 'Billing' },
      { id: 'nodes.view', group: 'nodes', label: 'See nodes' },
      { id: 'servers.create', group: 'servers', label: 'Create servers' },
    ];
    expect(groupPermissions(catalog).map((g) => [g.label, g.permissions.map((p) => p.id)])).toEqual([
      ['Servers', ['servers.create']],
      ['Nodes', ['nodes.view']],
      ['Other', ['billing.admin']],
    ]);
  });

  it('words counts, and says All permissions for owner and admin', () => {
    expect(permissionCount(roles[0])).toBe('All permissions');
    expect(permissionCount(roles[3])).toBe('1 permission');
    expect(permissionCount(role('x', []))).toBe('0 permissions');
    expect(accountCount(1)).toBe('1 account');
    expect(accountCount(3)).toBe('3 accounts');
  });

  it("names a role, or shows the slug of one that is gone", () => {
    expect(roleName(roles, 'support')).toBe('Support');
    expect(roleName(roles, 'gone')).toBe('gone');
    expect(roleName(null, 'user')).toBe('user');
  });

  it('knows who may own servers from the role, not its name', () => {
    expect(canOwnServers(roles, 'user')).toBe(true);
    expect(canOwnServers(roles, 'support')).toBe(false);
    expect(canOwnServers(null, 'observer')).toBe(false);
    expect(canOwnServers(null, 'user')).toBe(true);
  });

  it('greys a permission the role cannot change, can never hold, or you do not hold', () => {
    expect(permissionLock(role('x', [], { editable: false }), 'nodes.view', ['nodes.view'])).toMatch(/cannot change this role/);
    expect(permissionLock(role('user', [], { forbidden: ['billing.admin'] }), 'billing.admin', ['billing.admin'])).toMatch(/Every new account/);
    expect(permissionLock(null, 'nodes.manage', ['nodes.view'])).toMatch(/hold yourself/);
    expect(permissionLock(null, 'nodes.view', ['nodes.view'])).toBeNull();
  });

  it('selects all, or clears all, of only the boxes that may be ticked', () => {
    const catalog: PermissionInfo[] = [
      { id: 'servers.create', group: 'servers', label: 'Create servers' },
      { id: 'nodes.view', group: 'nodes', label: 'See nodes' },
      { id: 'nodes.manage', group: 'nodes', label: 'Manage nodes' },
      { id: 'billing.admin', group: 'other', label: 'Billing' },
    ];
    // You hold everything but nodes.manage; the role can never get billing.admin.
    const user = role('user', [], { forbidden: ['billing.admin'] });
    const lockOf = (p: PlatformPermission) => permissionLock(user, p, ['servers.create', 'nodes.view', 'billing.admin']);
    expect(selectAllToggle(catalog, catalog, ['nodes.view'], lockOf)).toEqual({ label: 'Select all', next: ['servers.create', 'nodes.view'] });
    expect(selectAllToggle(catalog, catalog, ['servers.create', 'nodes.view'], lockOf)).toEqual({ label: 'Clear all', next: [] });
    // A greyed box that is ticked stays ticked: it is not yours to take away.
    expect(selectAllToggle(catalog, catalog, ['servers.create', 'nodes.view', 'nodes.manage'], lockOf)).toEqual({ label: 'Clear all', next: ['nodes.manage'] });
    // One group: only its own boxes change, in the catalogue's order.
    const nodes = catalog.filter((p) => p.group === 'nodes');
    expect(selectAllToggle(catalog, nodes, ['servers.create'], lockOf)).toEqual({ label: 'Select all', next: ['servers.create', 'nodes.view'] });
    // Nothing it may tick: no button.
    expect(selectAllToggle(catalog, catalog.slice(3), [], lockOf)).toBeNull();
    expect(selectAllToggle(catalog, catalog, [], (p) => permissionLock(role('x', [], { editable: false }), p, ['nodes.view']))).toBeNull();
  });

  it('keeps a permission that adds to another with that one', () => {
    const catalog: PermissionInfo[] = [
      { id: 'nodes.view', group: 'nodes', label: 'See nodes' },
      { id: 'nodes.stats', group: 'nodes', label: 'Stats', requires: 'nodes.view' },
      { id: 'nodes.network', group: 'nodes', label: 'Addresses', requires: 'nodes.view' },
    ];
    // Ticking stats ticks what it adds to.
    expect(withBases(catalog, [], ['nodes.stats'])).toEqual(['nodes.view', 'nodes.stats']);
    // Unticking the base unticks what adds to it.
    expect(withBases(catalog, ['nodes.view', 'nodes.stats', 'nodes.network'], ['nodes.stats', 'nodes.network'])).toEqual([]);
    expect(withBases(catalog, ['nodes.view'], ['nodes.view', 'nodes.network'])).toEqual(['nodes.view', 'nodes.network']);
  });

  it('offers as replacements only other roles below admin that you hold all of', () => {
    expect(replacementChoices(roles, 'support', ['servers.create', 'accounts.view']).map((r) => r.slug)).toEqual(['user']);
    expect(replacementChoices(roles, 'support', ['servers.create', 'nodes.view']).map((r) => r.slug)).toEqual(['observer', 'user']);
  });
});

describe('startingChoice', () => {
  it('starts on the role the server names when it is offered, else the first', () => {
    expect(startingChoice(['user', 'member'], 'member')).toBe('member');
    expect(startingChoice(['user', 'observer'], 'member')).toBe('user');
    expect(startingChoice(['user'], undefined)).toBe('user');
    expect(startingChoice([], 'member')).toBe('');
  });
});
