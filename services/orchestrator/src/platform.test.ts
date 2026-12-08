import { describe, it, expect } from 'vitest';
import {
  PLATFORM_PERMISSIONS,
  accountActionProblem,
  accountAllowances,
  createAccountProblem,
  type AccountAction,
  BUILT_IN_ROLE_TABLE,
  canOnPlatform,
  holdsEveryPermissionOf,
  holdsPlatformPermission,
  isBuiltInRole,
  isLockedRole,
  loadRoleTable,
  missingRequirements,
  needsAdminScope,
  platformPermissionsOf,
  rankOf,
  roleTable,
  setActiveRoleTable,
  withRequirements,
} from './platform.js';

describe('platform permissions', () => {
  it('gives an owner and an admin every permission', () => {
    for (const p of PLATFORM_PERMISSIONS) {
      expect(canOnPlatform('owner', p)).toBe(true);
      expect(canOnPlatform('admin', p)).toBe(true);
    }
  });

  it('lets a user create servers and nothing else', () => {
    expect(platformPermissionsOf('user')).toEqual(['servers.create']);
  });

  it('lets an observer see the panel and change nothing, not even create a server', () => {
    expect(platformPermissionsOf('observer')).toEqual(['servers.all.view', 'nodes.view', 'nodes.stats', 'nodes.network', 'accounts.view', 'system.view', 'notify.nodeEvents']);
    expect(canOnPlatform('observer', 'servers.create')).toBe(false);
  });

  it('lets an admin manage an observer, and turn a user into one', () => {
    const admin = { id: 'a', platformRole: 'admin' };
    expect(accountActionProblem({ actor: admin, target: { id: 'x', platformRole: 'observer' }, action: 'delete', ownerCount: 1 })).toBeNull();
    expect(accountActionProblem({ actor: admin, target: { id: 'u', platformRole: 'user' }, action: 'role', newRole: 'observer', ownerCount: 1 })).toBeNull();
  });

  it('lets only an owner or admin keep and use registry logins; managing them needs the admin scope', () => {
    for (const role of ['owner', 'admin']) {
      expect(canOnPlatform(role, 'registries.manage')).toBe(true);
      expect(canOnPlatform(role, 'registries.use')).toBe(true);
    }
    for (const role of ['user', 'observer']) {
      expect(canOnPlatform(role, 'registries.manage')).toBe(false);
      expect(canOnPlatform(role, 'registries.use')).toBe(false);
    }
    const deployToken = { platformRole: 'admin', scopes: ['write' as const] };
    expect(holdsPlatformPermission(deployToken, 'registries.manage')).toBe(false);
    // Attaching a login is server work: a deploy token may.
    expect(holdsPlatformPermission(deployToken, 'registries.use')).toBe(true);
  });

  it('gives an unknown or missing role nothing', () => {
    expect(platformPermissionsOf('superuser')).toEqual([]);
    expect(canOnPlatform(null, 'servers.create')).toBe(false);
    expect(canOnPlatform(undefined, 'nodes.view')).toBe(false);
  });

  it('holds an API token to the admin scope for panel administration only', () => {
    const deployToken = { platformRole: 'admin', scopes: ['write' as const] };
    expect(holdsPlatformPermission(deployToken, 'nodes.manage')).toBe(false);
    expect(holdsPlatformPermission(deployToken, 'accounts.view')).toBe(false);
    // Server work and the port-range allowance were never gated by the scope.
    expect(holdsPlatformPermission(deployToken, 'servers.all.manage')).toBe(true);
    expect(holdsPlatformPermission(deployToken, 'ports.outsideRange')).toBe(true);

    const adminToken = { platformRole: 'admin', scopes: ['admin' as const] };
    expect(holdsPlatformPermission(adminToken, 'nodes.manage')).toBe(true);
  });

  it('never lets a scope add what the role lacks', () => {
    expect(holdsPlatformPermission({ platformRole: 'user', scopes: ['write', 'admin'] }, 'nodes.view')).toBe(false);
  });

  it('gates every node, proxy, account, system and billing permission behind the admin scope', () => {
    for (const p of PLATFORM_PERMISSIONS) {
      const panel = /^(nodes|proxy|accounts|roles|system|billing)\./.test(p) || p === 'databases.expose' || p === 'registries.manage';
      expect(needsAdminScope(p)).toBe(panel);
    }
  });
});

describe('account rank', () => {
  const owner = { id: 'o1', platformRole: 'owner' };
  const owner2 = { id: 'o2', platformRole: 'owner' };
  const admin = { id: 'a1', platformRole: 'admin' };
  const admin2 = { id: 'a2', platformRole: 'admin' };
  const user = { id: 'u1', platformRole: 'user' };
  const problem = (actor: typeof owner, target: typeof owner, action: AccountAction, newRole?: string, ownerCount = 2) =>
    accountActionProblem({ actor, target, action, newRole, ownerCount });

  it('lets an admin manage users but never another admin or an owner', () => {
    for (const action of ['password', 'edit', 'disable', 'delete'] as const) {
      expect(problem(admin, user, action)).toBeNull();
      expect(problem(admin, admin2, action)).toMatch(/only an owner/);
      expect(problem(admin, owner, action)).toMatch(/owner/);
    }
  });

  it('lets only an owner make someone an administrator or an owner', () => {
    expect(problem(admin, user, 'role', 'admin')).toMatch(/only an owner/);
    expect(problem(admin, user, 'role', 'owner')).toMatch(/only an owner/);
    expect(problem(owner, user, 'role', 'admin')).toBeNull();
    expect(problem(owner, user, 'role', 'owner')).toBeNull();
    expect(problem(owner, admin, 'role', 'user')).toBeNull();
  });

  it("keeps owners out of each other's accounts", () => {
    for (const action of ['password', 'edit', 'role', 'disable', 'delete'] as const) {
      expect(problem(owner, owner2, action, 'user')).toMatch(/owners cannot change each other/);
    }
  });

  it('lets anyone step down, but never the last owner', () => {
    expect(problem(owner, owner, 'role', 'admin', 2)).toBeNull();
    expect(problem(owner, owner, 'role', 'user', 1)).toMatch(/last owner/);
    expect(problem(admin, admin, 'role', 'user')).toBeNull();
    expect(problem(admin, admin, 'role', 'owner')).toMatch(/step down/);
    expect(problem(user, user, 'role', 'admin')).toMatch(/step down/);
  });

  it('never lets anyone disable or delete their own account', () => {
    expect(problem(owner, owner, 'disable')).toMatch(/your own account/);
    expect(problem(admin, admin, 'delete')).toMatch(/your own account/);
  });

  it('lets only an owner create an administrator or an owner', () => {
    expect(createAccountProblem(admin, 'user')).toBeNull();
    expect(createAccountProblem(admin, 'admin')).toMatch(/only an owner/);
    expect(createAccountProblem(owner, 'owner')).toBeNull();
  });
});

describe('account allowances', () => {
  const roles = ['owner', 'admin', 'observer', 'user'];
  it('tells an admin what they may do to a user, and that they may not promote', () => {
    const a = accountAllowances({ id: 'a', platformRole: 'admin' }, { id: 'u', platformRole: 'user' }, 1, roles);
    expect(a.actions).toEqual(['password', 'edit', 'role', 'disable', 'delete']);
    // Sideways is fine — a user may become an observer — but never up.
    expect(a.roles).toEqual(['observer']);
  });

  it('offers an owner every role for a user, and stepping down for themselves when not the last', () => {
    expect(accountAllowances({ id: 'o', platformRole: 'owner' }, { id: 'u', platformRole: 'user' }, 1, roles).roles).toEqual(['owner', 'admin', 'observer']);
    expect(accountAllowances({ id: 'o', platformRole: 'owner' }, { id: 'o', platformRole: 'owner' }, 2, roles)).toEqual({
      actions: ['password', 'edit', 'role'],
      roles: ['admin', 'observer', 'user'],
    });
    expect(accountAllowances({ id: 'o', platformRole: 'owner' }, { id: 'o', platformRole: 'owner' }, 1, roles).roles).toEqual([]);
  });

  it('offers nothing on another owner', () => {
    expect(accountAllowances({ id: 'o', platformRole: 'owner' }, { id: 'o2', platformRole: 'owner' }, 2, roles)).toEqual({ actions: [], roles: [] });
  });
});

describe('the role table (custom roles)', () => {
  const table = roleTable([
    { slug: 'owner', name: 'Owner', permissions: [] },
    { slug: 'observer', name: 'Observer', permissions: ['nodes.view', 'not.a.permission'] },
    { slug: 'support', name: 'Support', permissions: ['accounts.view', 'accounts.manage', 'accounts.roles', 'servers.create'] },
    { slug: 'viewer', name: 'Viewer', permissions: ['servers.all.view'] },
  ]);

  it('gives owner and admin everything whatever is stored, and keeps a missing built-in as it started', () => {
    expect(platformPermissionsOf('owner', table)).toEqual([...PLATFORM_PERMISSIONS]);
    expect(platformPermissionsOf('admin', table)).toEqual([...PLATFORM_PERMISSIONS]);
    expect(platformPermissionsOf('user', table)).toEqual(['servers.create']);
  });

  it('reads an edited built-in and a custom role, dropping permissions it does not know', () => {
    expect(platformPermissionsOf('observer', table)).toEqual(['nodes.view']);
    expect(canOnPlatform('support', 'accounts.manage', table)).toBe(true);
    expect(canOnPlatform('support', 'nodes.view', table)).toBe(false);
    expect([...table.keys()]).toEqual(['owner', 'admin', 'observer', 'user', 'support', 'viewer']);
  });

  it('drops a permission that adds to one the role lacks: node stats or addresses without nodes.view', () => {
    const t = roleTable([
      { slug: 'alone', name: 'Alone', permissions: ['nodes.stats', 'nodes.network', 'servers.create'] },
      { slug: 'whole', name: 'Whole', permissions: ['nodes.view', 'nodes.stats', 'nodes.network'] },
      { slug: 'observer', name: 'Observer', permissions: ['nodes.network'] },
    ]);
    expect(platformPermissionsOf('alone', t)).toEqual(['servers.create']);
    expect(platformPermissionsOf('whole', t)).toEqual(['nodes.view', 'nodes.stats', 'nodes.network']);
    expect(platformPermissionsOf('observer', t)).toEqual([]);
    expect(withRequirements(['nodes.stats', 'nodes.view'])).toEqual(['nodes.stats', 'nodes.view']);
    expect(missingRequirements(['nodes.network', 'servers.create'])).toEqual([{ permission: 'nodes.network', requires: 'nodes.view' }]);
  });

  it('carries the role new accounts get: the row marked default, never owner or admin, else user', () => {
    expect(BUILT_IN_ROLE_TABLE.defaultRole).toBe('user');
    expect(roleTable([{ slug: 'member', name: 'Member', permissions: [], isDefault: true }]).defaultRole).toBe('member');
    expect(roleTable([{ slug: 'observer', name: 'Observer', permissions: [], isDefault: true }]).defaultRole).toBe('observer');
    expect(roleTable([{ slug: 'admin', name: 'Admin', permissions: [], isDefault: true }]).defaultRole).toBe('user');
    expect(roleTable([{ slug: 'member', name: 'Member', permissions: [] }]).defaultRole).toBe('user');
  });

  it('gives roles.manage to owner and admin only, behind the admin scope', () => {
    expect(canOnPlatform('admin', 'roles.manage')).toBe(true);
    expect(canOnPlatform('observer', 'roles.manage')).toBe(false);
    expect(needsAdminScope('roles.manage')).toBe(true);
  });

  it('answers from the table the process holds when none is passed', () => {
    setActiveRoleTable(table);
    try {
      expect(canOnPlatform('support', 'accounts.manage')).toBe(true);
    } finally {
      setActiveRoleTable(BUILT_IN_ROLE_TABLE);
    }
    expect(canOnPlatform('support', 'accounts.manage')).toBe(false);
  });

  it('loads the stored roles, keeps the newest of two overlapping reads, and keeps the table when a read fails', async () => {
    let release: (rows: { slug: string; name: string; permissions: string[] }[]) => void = () => {};
    const slow = loadRoleTable({ listPlatformRoles: () => new Promise((resolve) => (release = resolve)) });
    await loadRoleTable({ listPlatformRoles: async () => [{ slug: 'new', name: 'New', permissions: ['nodes.view'] }] });
    release([{ slug: 'old', name: 'Old', permissions: ['nodes.view'] }]);
    await slow;
    try {
      expect(canOnPlatform('new', 'nodes.view')).toBe(true);
      expect(canOnPlatform('old', 'nodes.view')).toBe(false);
      await expect(loadRoleTable({ listPlatformRoles: async () => Promise.reject(new Error('down')) })).rejects.toThrow('down');
      expect(canOnPlatform('new', 'nodes.view')).toBe(true);
    } finally {
      setActiveRoleTable(BUILT_IN_ROLE_TABLE);
    }
  });

  it('knows which roles are built in and which are locked', () => {
    expect(isBuiltInRole('observer')).toBe(true);
    expect(isBuiltInRole('support')).toBe(false);
    expect(isLockedRole('admin')).toBe(true);
    expect(isLockedRole('user')).toBe(false);
  });

  describe('the subset rule', () => {
    const support = { id: 's', platformRole: 'support' };
    const problem = (target: { id: string; platformRole: string }, action: AccountAction, newRole?: string) =>
      accountActionProblem({ actor: support, target, action, newRole, ownerCount: 1, roles: table });

    it('lets a custom role manage an account whose role it covers', () => {
      expect(holdsEveryPermissionOf('support', 'user', table)).toBe(true);
      expect(problem({ id: 'u', platformRole: 'user' }, 'password')).toBeNull();
    });

    it('keeps it off an account whose role holds more than it does', () => {
      expect(problem({ id: 'v', platformRole: 'viewer' }, 'edit')).toMatch(/whose role's permissions you all hold/);
      expect(problem({ id: 'o', platformRole: 'observer' }, 'disable')).toMatch(/whose role's permissions you all hold/);
    });

    it('lets it give only a role it covers', () => {
      expect(problem({ id: 'u', platformRole: 'user' }, 'role', 'viewer')).toMatch(/give a role/);
      expect(problem({ id: 'u', platformRole: 'user' }, 'role', 'support')).toBeNull();
      expect(createAccountProblem(support, 'viewer', table)).toMatch(/give a role/);
      expect(createAccountProblem(support, 'user', table)).toBeNull();
    });

    it('ranks every custom role below admin', () => {
      expect(problem({ id: 'a', platformRole: 'admin' }, 'edit')).toMatch(/only an owner/);
      expect(rankOf('support')).toBeLessThan(rankOf('admin'));
    });

    it('offers only the roles it covers', () => {
      const a = accountAllowances(support, { id: 'u', platformRole: 'user' }, 1, [...table.keys()], table);
      expect(a.roles).toEqual(['support']);
      expect(accountAllowances(support, { id: 'v', platformRole: 'viewer' }, 1, [...table.keys()], table)).toEqual({ actions: [], roles: [] });
    });

    it('lets an admin give any custom role', () => {
      const admin = { id: 'a', platformRole: 'admin' };
      expect(accountActionProblem({ actor: admin, target: { id: 'u', platformRole: 'user' }, action: 'role', newRole: 'viewer', ownerCount: 1, roles: table })).toBeNull();
    });
  });
});
