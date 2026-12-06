import { describe, it, expect } from 'vitest';
import {
  PLATFORM_PERMISSIONS,
  accountActionProblem,
  accountAllowances,
  createAccountProblem,
  type AccountAction,
  canOnPlatform,
  holdsPlatformPermission,
  needsAdminScope,
  platformPermissionsOf,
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
    expect(platformPermissionsOf('observer')).toEqual(['servers.all.view', 'nodes.view', 'accounts.view', 'system.view', 'notify.nodeEvents']);
    expect(canOnPlatform('observer', 'servers.create')).toBe(false);
  });

  it('lets an admin manage an observer, and turn a user into one', () => {
    const admin = { id: 'a', platformRole: 'admin' };
    expect(accountActionProblem({ actor: admin, target: { id: 'x', platformRole: 'observer' }, action: 'delete', ownerCount: 1 })).toBeNull();
    expect(accountActionProblem({ actor: admin, target: { id: 'u', platformRole: 'user' }, action: 'role', newRole: 'observer', ownerCount: 1 })).toBeNull();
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
      const panel = /^(nodes|proxy|accounts|system|billing)\./.test(p) || p === 'databases.expose';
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
