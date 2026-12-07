import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { InMemoryRepository } from './repository.js';
import { createUserService, type UserService } from './users.js';
import { createAccountRouter, createAuthRouter, createRequireAuth, createUserAdminRouter } from './auth.js';
import { createRoleRouter } from './roleRoutes.js';
import { BUILT_IN_ROLE_TABLE, loadRoleTable, setActiveRoleTable } from './platform.js';

function buildApp(users: UserService, repo: InMemoryRepository, hosted = false) {
  const app = express();
  app.use(express.json());
  app.use(createAuthRouter({ users, repo, allowSelfRegistration: hosted }));
  app.use(createRequireAuth({ repo }));
  app.use(createAccountRouter({ users, repo }));
  app.use(createUserAdminRouter({ users, repo }));
  app.use(createRoleRouter({ repo, hosted }));
  return app;
}

describe('platform roles over HTTP', () => {
  let repo: InMemoryRepository;
  let users: UserService;
  let app: express.Express;
  let owner: string;

  const tokenFor = async (email: string, password = 'a-password') =>
    (await request(app).post('/auth/login').send({ email, password })).body.token as string;
  async function makeAccount(email: string, platformRole = 'user') {
    const result = await users.register({ email, password: 'a-password', platformRole });
    if (!result.ok) throw new Error(result.error);
    return result.user;
  }
  const as = (token: string) => ({
    get: (path: string) => request(app).get(path).set('authorization', `Bearer ${token}`),
    post: (path: string, body: object) => request(app).post(path).set('authorization', `Bearer ${token}`).send(body),
    patch: (path: string, body: object) => request(app).patch(path).set('authorization', `Bearer ${token}`).send(body),
    delete: (path: string, body: object = {}) => request(app).delete(path).set('authorization', `Bearer ${token}`).send(body),
    put: (path: string, body: object) => request(app).put(path).set('authorization', `Bearer ${token}`).send(body),
  });
  async function ownServer(userId: string) {
    const config = await repo.createServerConfig({ userId, name: 'mine', dockerImage: 'nginx' });
    await repo.createDeployment(config.id, 'node-a');
  }

  beforeEach(async () => {
    repo = new InMemoryRepository();
    users = createUserService({ repo });
    await loadRoleTable(repo);
    app = buildApp(users, repo);
    await users.bootstrapOwner({ email: 'admin@local', password: 'admin123!' });
    owner = await tokenFor('admin@local', 'admin123!');
  });

  afterEach(() => setActiveRoleTable(BUILT_IN_ROLE_TABLE));

  it('lists the built-in roles with their accounts, what may be changed, and every permission grouped', async () => {
    await makeAccount('ada@example.com');
    const res = await as(owner).get('/roles');
    expect(res.status).toBe(200);
    expect(res.body.roles.map((r: { slug: string; accounts: number; editable: boolean; deletable: boolean }) => [r.slug, r.accounts, r.editable, r.deletable])).toEqual([
      ['owner', 1, false, false],
      ['admin', 0, false, false],
      ['observer', 0, true, false],
      ['user', 1, true, false],
    ]);
    expect(res.body.roles[0]).toMatchObject({ name: 'Owner', builtIn: true, locked: true, forbidden: [] });
    expect(res.body.permissions).toContainEqual({ id: 'roles.manage', group: 'accounts', label: 'Create, edit and delete roles' });
    // A permission that only adds to another one says which.
    expect(res.body.permissions).toContainEqual(expect.objectContaining({ id: 'nodes.stats', group: 'nodes', requires: 'nodes.view' }));
    expect(res.body.permissions).toContainEqual(expect.objectContaining({ id: 'nodes.network', group: 'nodes', requires: 'nodes.view' }));
    expect(res.body.canCreate).toBe(true);
  });

  it('shows the list to an observer, who may change none of it, and not to a user', async () => {
    await makeAccount('watcher@example.com', 'observer');
    await makeAccount('ada@example.com');
    const watcher = await as(await tokenFor('watcher@example.com')).get('/roles');
    expect(watcher.status).toBe(200);
    expect(watcher.body.roles.some((r: { editable: boolean }) => r.editable)).toBe(false);
    expect(watcher.body.canCreate).toBe(false);
    expect((await as(await tokenFor('watcher@example.com')).post('/roles', { name: 'x', permissions: [] })).status).toBe(403);
    expect((await as(await tokenFor('ada@example.com')).get('/roles')).status).toBe(403);
  });

  it('makes a role that can be given at once and applies on the next request', async () => {
    const res = await as(owner).post('/roles', { name: '  Support desk ', permissions: ['accounts.manage', 'accounts.view'] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ slug: 'support-desk', name: 'Support desk', permissions: ['accounts.view', 'accounts.manage'], builtIn: false, deletable: true });

    expect((await as(owner).get('/me')).body.creatableRoles).toContain('support-desk');
    const ada = await makeAccount('ada@example.com');
    const hers = await tokenFor('ada@example.com');
    expect((await as(hers).get('/users')).status).toBe(403);
    const given = await as(owner).patch(`/users/${ada.id}`, { platformRole: 'support-desk' });
    expect(given.status).toBe(200);
    expect((await as(hers).get('/users')).status).toBe(200);
    expect((await as(hers).get('/me')).body).toMatchObject({ platformRole: 'support-desk', platformRoleName: 'Support desk' });
  });

  it('refuses a taken name, an empty one, and a permission that does not exist', async () => {
    expect((await as(owner).post('/roles', { name: 'observer', permissions: [] })).status).toBe(409);
    expect((await as(owner).post('/roles', { name: '  ', permissions: [] })).status).toBe(400);
    expect((await as(owner).post('/roles', { name: 'Root', permissions: ['everything'] })).status).toBe(400);
    expect((await as(owner).post('/roles', { name: 'Support', permissions: [] })).status).toBe(201);
    expect((await as(owner).post('/roles', { name: 'SUPPORT', permissions: [] })).status).toBe(409);
  });

  describe('the subset rule', () => {
    let helpdesk: string;

    beforeEach(async () => {
      await as(owner).post('/roles', { name: 'Helpdesk', permissions: ['accounts.view', 'accounts.manage', 'accounts.roles', 'roles.manage', 'servers.create'] });
      await makeAccount('help@example.com', 'helpdesk');
      helpdesk = await tokenFor('help@example.com');
    });

    it('lets a role manager put only permissions it holds into a role', async () => {
      const refused = await as(helpdesk).post('/roles', { name: 'Ops', permissions: ['nodes.manage'] });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toMatch(/nodes\.manage/);
      expect((await as(helpdesk).post('/roles', { name: 'Clerk', permissions: ['accounts.view'] })).status).toBe(201);
    });

    it('keeps it off a role holding more than it does, and off its accounts', async () => {
      const list = (await as(helpdesk).get('/roles')).body.roles as { slug: string; editable: boolean }[];
      expect(list.filter((r) => r.editable).map((r) => r.slug)).toEqual(['user', 'helpdesk']);
      expect((await as(helpdesk).patch('/roles/observer', { permissions: [] })).status).toBe(403);

      const watcher = await makeAccount('watcher@example.com', 'observer');
      expect((await as(helpdesk).patch(`/users/${watcher.id}`, { displayName: 'Mine' })).status).toBe(403);
      const ada = await makeAccount('ada@example.com');
      expect((await as(helpdesk).patch(`/users/${ada.id}`, { platformRole: 'observer' })).status).toBe(403);
      expect((await as(helpdesk).patch(`/users/${ada.id}`, { platformRole: 'helpdesk' })).status).toBe(200);
    });
  });

  it("edits a built-in role's permissions, applying at once, but never its name or Owner and Admin", async () => {
    await makeAccount('watcher@example.com', 'observer');
    const watcher = await tokenFor('watcher@example.com');
    expect((await as(watcher).get('/me')).body.permissions).toContain('nodes.view');

    const res = await as(owner).patch('/roles/observer', { permissions: ['servers.all.view'] });
    expect(res.status).toBe(200);
    expect(res.body.permissions).toEqual(['servers.all.view']);
    expect((await as(watcher).get('/me')).body.permissions).toEqual(['servers.all.view']);

    expect((await as(owner).patch('/roles/observer', { name: 'Auditor' })).status).toBe(400);
    expect((await as(owner).patch('/roles/observer', { name: 'Observer' })).status).toBe(200);
    expect((await as(owner).patch('/roles/admin', { permissions: [] })).status).toBe(409);
    expect((await as(owner).patch('/roles/nope', { permissions: [] })).status).toBe(404);
  });

  it('renames a custom role and keeps its slug', async () => {
    await as(owner).post('/roles', { name: 'Support', permissions: [] });
    const res = await as(owner).patch('/roles/support', { name: 'Help' });
    expect(res.body).toMatchObject({ slug: 'support', name: 'Help' });
    expect((await as(owner).patch('/roles/support', { name: 'user' })).status).toBe(409);
  });

  it('keeps account, role and billing administration out of the user role on hosted', async () => {
    app = buildApp(users, repo, true);
    const list = (await as(owner).get('/roles')).body.roles as { slug: string; forbidden: string[] }[];
    expect(list.find((r) => r.slug === 'user')?.forbidden).toEqual(['accounts.view', 'accounts.manage', 'accounts.roles', 'roles.manage', 'billing.admin']);
    for (const p of ['accounts.view', 'roles.manage', 'billing.admin']) {
      expect((await as(owner).patch('/roles/user', { permissions: ['servers.create', p] })).status).toBe(400);
    }
    expect((await as(owner).patch('/roles/user', { permissions: ['servers.create', 'nodes.view'] })).status).toBe(200);
    // A custom role may hold them.
    expect((await as(owner).post('/roles', { name: 'Support', permissions: ['accounts.view'] })).status).toBe(201);
  });

  it('refuses node stats or addresses without nodes.view, which they add to', async () => {
    const refused = await as(owner).post('/roles', { name: 'Graphs', permissions: ['nodes.stats'] });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/nodes.stats adds to nodes.view/);
    expect((await as(owner).post('/roles', { name: 'Graphs', permissions: ['nodes.view', 'nodes.stats'] })).status).toBe(201);
  });

  it('allows account administration in the user role on community', async () => {
    expect((await as(owner).patch('/roles/user', { permissions: ['servers.create', 'accounts.view'] })).status).toBe(200);
  });

  it('refuses taking servers.create from a role whose accounts own servers', async () => {
    const ada = await makeAccount('ada@example.com');
    await ownServer(ada.id);
    const res = await as(owner).patch('/roles/user', { permissions: [] });
    expect(res.status).toBe(409);
    expect(res.body.servers).toBe(1);
  });

  it('stops webhooks reaching private addresses when the role no longer may', async () => {
    await as(owner).post('/roles', { name: 'Ops', permissions: ['notify.privateWebhooks'] });
    const ops = await makeAccount('ops@example.com', 'ops');
    await repo.createNotificationChannel({ userId: ops.id, kind: 'webhook', target: 'http://10.0.0.5/hook', format: 'json', events: [], secret: null, allowPrivate: true, enabled: true });
    expect((await as(owner).patch('/roles/ops', { permissions: [] })).status).toBe(200);
    expect((await repo.listNotificationChannels([ops.id]))[0].allowPrivate).toBe(false);
  });

  describe('deleting a role', () => {
    beforeEach(async () => {
      await as(owner).post('/roles', { name: 'Support', permissions: ['servers.create', 'accounts.view'] });
    });

    it('moves its accounts to User unless another role is picked', async () => {
      const ada = await makeAccount('ada@example.com', 'support');
      const res = await as(owner).delete('/roles/support');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ accountsMoved: 1 });
      expect((await repo.getUser(ada.id))?.platformRole).toBe('user');
      expect((await as(owner).get('/roles')).body.roles.map((r: { slug: string }) => r.slug)).not.toContain('support');
      expect((await as(owner).delete('/roles/support')).status).toBe(404);
    });

    it('moves them to the role picked, never to Admin, Owner or itself', async () => {
      const ada = await makeAccount('ada@example.com', 'support');
      expect((await as(owner).delete('/roles/support', { replacement: 'admin' })).status).toBe(400);
      expect((await as(owner).delete('/roles/support', { replacement: 'support' })).status).toBe(400);
      expect((await as(owner).delete('/roles/support', { replacement: 'nope' })).status).toBe(400);
      expect((await as(owner).delete('/roles/support', { replacement: 'observer' })).status).toBe(200);
      expect((await repo.getUser(ada.id))?.platformRole).toBe('observer');
    });

    it('never deletes a built-in role', async () => {
      expect((await as(owner).delete('/roles/user')).status).toBe(409);
      expect((await as(owner).delete('/roles/observer')).status).toBe(409);
    });

    it('moves them to the default role when none is picked, and never deletes the default', async () => {
      await as(owner).post('/roles', { name: 'Member', permissions: ['servers.create'] });
      await repo.setDefaultPlatformRole('member');
      await loadRoleTable(repo);
      const ada = await makeAccount('ada@example.com', 'support');
      expect((await as(owner).delete('/roles/support')).status).toBe(200);
      expect((await repo.getUser(ada.id))?.platformRole).toBe('member');

      const refused = await as(owner).delete('/roles/member', { replacement: 'user' });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/make another role the default first/);
      expect((await repo.getUser(ada.id))?.platformRole).toBe('member');
    });

    it('refuses a replacement that cannot own the servers its accounts own', async () => {
      const ada = await makeAccount('ada@example.com', 'support');
      await ownServer(ada.id);
      const res = await as(owner).delete('/roles/support', { replacement: 'observer' });
      expect(res.status).toBe(409);
      expect((await repo.getUser(ada.id))?.platformRole).toBe('support');
    });
  });
  describe('the role new accounts get', () => {
    beforeEach(async () => {
      await as(owner).post('/roles', { name: 'Member', permissions: ['servers.create', 'notify.nodeEvents'] });
      await repo.setDefaultPlatformRole('member');
      await loadRoleTable(repo);
    });

    it('is what an account made without a role gets, and what /me tells the form to start on', async () => {
      expect((await as(owner).get('/me')).body.defaultRole).toBe('member');
      const made = await as(owner).post('/users', { email: 'ada@example.com', password: 'a-password' });
      expect(made.status).toBe(201);
      expect(made.body.platformRole).toBe('member');
      // Another role can still be named.
      expect((await as(owner).post('/users', { email: 'bob@example.com', password: 'a-password', platformRole: 'observer' })).body.platformRole).toBe('observer');
    });

    it('is held to the subset rule like a role that is named', async () => {
      await as(owner).post('/roles', { name: 'Clerk', permissions: ['accounts.view', 'accounts.manage', 'servers.create'] });
      await makeAccount('clerk@example.com', 'clerk');
      const clerk = await tokenFor('clerk@example.com');
      expect((await as(clerk).get('/me')).body).toMatchObject({ defaultRole: 'member', creatableRoles: ['user', 'clerk'] });
      expect((await as(clerk).post('/users', { email: 'ada@example.com', password: 'a-password' })).status).toBe(403);
      expect((await as(clerk).post('/users', { email: 'ada@example.com', password: 'a-password', platformRole: 'user' })).status).toBe(201);
    });

    it('is what a hosted sign-up gets', async () => {
      app = buildApp(users, repo, true);
      const res = await request(app).post('/auth/register').send({ email: 'ada@example.com', password: 'a-password' });
      expect(res.status).toBe(201);
      expect(res.body.user.platformRole).toBe('member');
      expect((await as(res.body.token).get('/me')).body.permissions).toEqual(['servers.create', 'notify.nodeEvents']);
    });

    it('leaves the first-run owner an owner', async () => {
      const fresh = new InMemoryRepository();
      await fresh.createPlatformRole({ slug: 'member', name: 'Member', permissions: [] });
      await fresh.setDefaultPlatformRole('member');
      await loadRoleTable(fresh);
      await createUserService({ repo: fresh }).bootstrapOwner({ email: 'first@local', password: 'admin123!' });
      expect((await fresh.getUserByEmail('first@local'))?.platformRole).toBe('owner');
    });
  });
  describe('choosing the default role', () => {
    type Row = { slug: string; isDefault: boolean; canMakeDefault: boolean; deletable: boolean; forbidden: string[] };
    const rows = async (token: string) => (await as(token).get('/roles')).body.roles as Row[];

    beforeEach(async () => {
      await as(owner).post('/roles', { name: 'Member', permissions: ['servers.create'] });
    });

    it('says which role is the default and which the caller may make it', async () => {
      const res = await as(owner).get('/roles');
      expect(res.body.defaultRole).toBe('user');
      expect((res.body.roles as Row[]).map((r) => [r.slug, r.isDefault, r.canMakeDefault])).toEqual([
        ['owner', false, false],
        ['admin', false, false],
        ['observer', false, true],
        ['user', true, false],
        ['member', false, true],
      ]);
    });

    it('makes another role the default: new accounts get it, existing ones keep theirs', async () => {
      const ada = await makeAccount('ada@example.com');
      const res = await as(owner).put('/roles/default', { slug: 'member' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ slug: 'member', isDefault: true, canMakeDefault: false, deletable: false });
      expect((await as(owner).get('/roles')).body.defaultRole).toBe('member');
      expect((await as(owner).post('/users', { email: 'bob@example.com', password: 'a-password' })).body.platformRole).toBe('member');
      expect((await repo.getUser(ada.id))?.platformRole).toBe('user');
      // The old default can now be deleted like any role, and the new one cannot.
      expect((await as(owner).delete('/roles/member')).status).toBe(409);
      expect((await as(owner).put('/roles/default', { slug: 'member' })).status).toBe(200);
    });

    it('never makes Owner or Admin the default, nor a role that does not exist', async () => {
      expect((await as(owner).put('/roles/default', { slug: 'owner' })).status).toBe(400);
      expect((await as(owner).put('/roles/default', { slug: 'admin' })).status).toBe(400);
      expect((await as(owner).put('/roles/default', { slug: 'nope' })).status).toBe(404);
      expect((await as(owner).put('/roles/default', {})).status).toBe(404);
      expect((await as(owner).get('/roles')).body.defaultRole).toBe('user');
    });

    it('needs roles.manage and every permission of the role', async () => {
      await makeAccount('watcher@example.com', 'observer');
      expect((await as(await tokenFor('watcher@example.com')).put('/roles/default', { slug: 'member' })).status).toBe(403);

      await as(owner).post('/roles', { name: 'Helpdesk', permissions: ['accounts.view', 'roles.manage', 'servers.create'] });
      await makeAccount('help@example.com', 'helpdesk');
      const helpdesk = await tokenFor('help@example.com');
      expect((await rows(helpdesk)).filter((r) => r.canMakeDefault).map((r) => r.slug)).toEqual(['member', 'helpdesk']);
      expect((await as(helpdesk).put('/roles/default', { slug: 'observer' })).status).toBe(403);
      expect((await as(helpdesk).put('/roles/default', { slug: 'member' })).status).toBe(200);
    });

    it('leaves exactly one default when two changes arrive at once', async () => {
      await as(owner).post('/roles', { name: 'Guest', permissions: [] });
      const answers = await Promise.all([as(owner).put('/roles/default', { slug: 'member' }), as(owner).put('/roles/default', { slug: 'guest' })]);
      expect(answers.map((a) => a.status)).toEqual([200, 200]);
      expect((await rows(owner)).filter((r) => r.isDefault)).toHaveLength(1);
      expect((await repo.listPlatformRoles()).filter((r) => r.isDefault)).toHaveLength(1);
    });

    it('on hosted, never ends with a default holding account administration when the two changes overlap', async () => {
      app = buildApp(users, repo, true);
      // Slow writes, so each request's check would run before the other's write without the lock.
      const slow = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A) => {
        await new Promise((r) => setTimeout(r, 30));
        return fn(...args);
      };
      repo.listUsers = slow(repo.listUsers.bind(repo));
      repo.setDefaultPlatformRole = slow(repo.setDefaultPlatformRole.bind(repo));
      for (let round = 0; round < 3; round++) {
        await as(owner).put('/roles/default', { slug: 'user' });
        await as(owner).patch('/roles/member', { permissions: ['servers.create'] });
        const [patched, made] = await Promise.all([
          as(owner).patch('/roles/member', { permissions: ['servers.create', 'accounts.view'] }),
          as(owner).put('/roles/default', { slug: 'member' }),
        ]);
        // One of the two is refused, whichever came second.
        expect([patched.status, made.status].sort()).toEqual([200, 400]);
        const stored = await repo.listPlatformRoles();
        const member = stored.find((r) => r.slug === 'member');
        expect(member?.isDefault && member.permissions.includes('accounts.view')).toBe(false);
      }
    });

    it('on hosted, moves the account-administration rule to whichever role is the default', async () => {
      app = buildApp(users, repo, true);
      await as(owner).post('/roles', { name: 'Support', permissions: ['accounts.view'] });
      expect((await rows(owner)).find((r) => r.slug === 'support')?.canMakeDefault).toBe(false);
      const refused = await as(owner).put('/roles/default', { slug: 'support' });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatch(/accounts\.view/);

      expect((await as(owner).put('/roles/default', { slug: 'member' })).status).toBe(200);
      const list = await rows(owner);
      expect(list.find((r) => r.slug === 'member')?.forbidden).toEqual(['accounts.view', 'accounts.manage', 'accounts.roles', 'roles.manage', 'billing.admin']);
      expect(list.find((r) => r.slug === 'user')?.forbidden).toEqual([]);
      expect((await as(owner).patch('/roles/member', { permissions: ['servers.create', 'accounts.view'] })).status).toBe(400);
      expect((await as(owner).patch('/roles/user', { permissions: ['servers.create', 'accounts.view'] })).status).toBe(200);
      // A sign-up gets the new default.
      expect((await request(app).post('/auth/register').send({ email: 'ada@example.com', password: 'a-password' })).body.user.platformRole).toBe('member');
    });
  });
});
