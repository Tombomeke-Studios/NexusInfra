import { describe, it, expect } from 'vitest';
import {
  PLATFORM_PERMISSIONS,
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
