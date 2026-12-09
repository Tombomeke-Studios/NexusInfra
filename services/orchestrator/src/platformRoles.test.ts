import { describe, it, expect } from 'vitest';
import { roleTable } from './platform.js';
import { defaultRoleProblem, forbiddenPermissions, parsePermissions, roleChangeProblem, roleDeleteProblem, roleNameProblem, slugFor } from './platformRoles.js';

const table = roleTable([
  { slug: 'helpdesk', name: 'Helpdesk', permissions: ['accounts.view', 'accounts.manage', 'roles.manage', 'servers.create'] },
  { slug: 'ops', name: 'Ops', permissions: ['nodes.manage'] },
]);

describe('role names and slugs', () => {
  it('derives a slug that is free and never a built-in', () => {
    expect(slugFor('Support desk', [])).toBe('support-desk');
    expect(slugFor('Support desk', ['support-desk', 'support-desk-2'])).toBe('support-desk-3');
    expect(slugFor('Admin', [])).toBe('admin-2');
    expect(slugFor('Café ops!', [])).toBe('cafe-ops');
    expect(slugFor('🚀', [])).toBe('role');
    expect(slugFor('x'.repeat(40), []).length).toBe(32);
  });

  it('refuses an empty, long, control-character or taken name — case-insensitively, except the role itself', () => {
    expect(roleNameProblem('', table)).toMatch(/needs a name/);
    expect(roleNameProblem('x'.repeat(33), table)).toMatch(/at most 32/);
    expect(roleNameProblem('Ops‮', table)).toMatch(/control characters/);
    expect(roleNameProblem('ops', table)).toMatch(/exists/);
    expect(roleNameProblem('USER', table)).toMatch(/exists/);
    expect(roleNameProblem('OPS', table, 'ops')).toBeNull();
    expect(roleNameProblem('Auditors', table)).toBeNull();
  });

  it('reads a permission list, refusing anything unknown', () => {
    expect(parsePermissions(['nodes.view', 'servers.create', 'nodes.view'])).toEqual({ ok: true, permissions: ['servers.create', 'nodes.view'] });
    expect(parsePermissions('nodes.view')).toMatchObject({ ok: false });
    expect(parsePermissions(['root'])).toEqual({ ok: false, error: 'not a permission: root' });
  });
});

describe('changing a role', () => {
  const change = (actor: string, slug: string | null, permissions: Parameters<typeof roleChangeProblem>[0]['permissions'], hosted = false) =>
    roleChangeProblem({ actor, slug, permissions, hosted, table });

  it('never changes Owner or Admin', () => {
    expect(change('owner', 'admin', [])?.status).toBe(409);
    expect(change('owner', 'owner', [])?.status).toBe(409);
  });

  it('gives only permissions the caller holds, to a role whose permissions it all holds', () => {
    expect(change('helpdesk', null, ['nodes.view'])).toEqual({ status: 403, error: 'you can only give permissions you hold yourself: nodes.view' });
    expect(change('helpdesk', null, ['accounts.view'])).toBeNull();
    expect(change('helpdesk', 'ops', [])?.status).toBe(403);
    expect(change('helpdesk', 'user', ['servers.create', 'accounts.view'])).toBeNull();
    expect(change('admin', 'ops', ['nodes.view'])).toBeNull();
  });

  it('refuses node stats or addresses without nodes.view, which they add to', () => {
    expect(change('admin', 'ops', ['nodes.stats'])).toEqual({ status: 400, error: 'nodes.stats adds to nodes.view: give that too' });
    expect(change('admin', null, ['nodes.view', 'nodes.stats', 'nodes.network'])).toBeNull();
  });

  it('keeps account, role and billing administration out of the default role on hosted only', () => {
    expect(forbiddenPermissions('user', true, table)).toEqual(['accounts.view', 'accounts.manage', 'accounts.roles', 'roles.manage', 'billing.admin']);
    expect(forbiddenPermissions('user', false, table)).toEqual([]);
    expect(forbiddenPermissions('observer', true, table)).toEqual([]);
    expect(change('owner', 'user', ['servers.create', 'billing.admin'], true)?.status).toBe(400);
    expect(change('owner', 'user', ['servers.create', 'billing.admin'], false)).toBeNull();
    expect(change('owner', null, ['billing.admin'], true)).toBeNull();
  });

  it('moves that rule to whichever role is the default', () => {
    const t = roleTable([
      { slug: 'ops', name: 'Ops', permissions: ['nodes.manage'], isDefault: true },
      { slug: 'helpdesk', name: 'Helpdesk', permissions: [] },
    ]);
    expect(forbiddenPermissions('ops', true, t)).toEqual(['accounts.view', 'accounts.manage', 'accounts.roles', 'roles.manage', 'billing.admin']);
    expect(forbiddenPermissions('user', true, t)).toEqual([]);
    const refused = roleChangeProblem({ actor: 'owner', slug: 'ops', permissions: ['accounts.view'], hosted: true, table: t });
    expect(refused).toEqual({ status: 400, error: 'every new account gets this role here, so it cannot hold accounts.view' });
    expect(roleChangeProblem({ actor: 'owner', slug: 'user', permissions: ['accounts.view'], hosted: true, table: t })).toBeNull();
  });
});

describe('the default role', () => {
  const make = (actor: string, slug: string, hosted = false) => defaultRoleProblem({ actor, slug, hosted, table });

  it('is never Owner or Admin, and must exist', () => {
    expect(make('owner', 'owner')?.status).toBe(400);
    expect(make('owner', 'admin')?.status).toBe(400);
    expect(make('owner', 'gone')?.status).toBe(404);
    expect(make('owner', 'observer')).toBeNull();
  });

  it('is only a role whose permissions the caller all holds', () => {
    expect(make('helpdesk', 'ops')).toEqual({ status: 403, error: 'you can only make a role whose permissions you all hold the default' });
    expect(make('helpdesk', 'user')).toBeNull();
    expect(make('helpdesk', 'helpdesk')).toBeNull();
  });

  it('on hosted, never holds account, role or billing administration', () => {
    expect(make('owner', 'helpdesk', true)).toEqual({ status: 400, error: 'every new account would get this role here, so it cannot hold accounts.view, accounts.manage, roles.manage' });
    expect(make('owner', 'observer', true)?.status).toBe(400);
    expect(make('owner', 'ops', true)).toBeNull();
    expect(make('owner', 'helpdesk', false)).toBeNull();
  });
});

describe('deleting a role', () => {
  const del = (actor: string, slug: string, replacement: string) => roleDeleteProblem({ actor, slug, replacement, table });

  it('never deletes a built-in role', () => {
    expect(del('owner', 'user', 'observer')?.status).toBe(409);
  });

  it('needs every permission of the role and of its replacement', () => {
    expect(del('helpdesk', 'ops', 'user')?.status).toBe(403);
    expect(del('helpdesk', 'helpdesk', 'observer')?.status).toBe(403);
    expect(del('helpdesk', 'helpdesk', 'user')).toBeNull();
  });

  it('moves accounts only to another existing role below Admin', () => {
    expect(del('owner', 'ops', 'ops')?.status).toBe(400);
    expect(del('owner', 'ops', 'gone')?.status).toBe(400);
    expect(del('owner', 'ops', 'admin')?.status).toBe(400);
    expect(del('owner', 'ops', 'owner')?.status).toBe(400);
    expect(del('owner', 'ops', 'helpdesk')).toBeNull();
  });

  it('never deletes the role new accounts get', () => {
    const withDefault = roleTable([{ slug: 'ops', name: 'Ops', permissions: [], isDefault: true }]);
    expect(roleDeleteProblem({ actor: 'owner', slug: 'ops', replacement: 'user', table: withDefault })).toMatchObject({ status: 409, error: expect.stringMatching(/default/) });
  });
});
