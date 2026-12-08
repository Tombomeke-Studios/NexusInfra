import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { readPayload, type EventEnvelope } from 'shared';
import { InMemoryRepository } from './repository.js';
import { createApiRouter } from './api.js';
import { SecretBox } from './secretBox.js';
import { credentialAad } from './credentials.js';
import { RegistryPullError, type EnsureImageTarget } from './registryPull.js';

// A server pulling its image with a private registry login (R2, R6, S4), through
// the deployment API. The agent is a fake `ensureImage`; the key and password are fake.

const box = new SecretBox(Buffer.alloc(32, 4));
type Role = 'owner' | 'admin' | 'observer' | 'user';

describe('registry logins on servers', () => {
  let repo: InMemoryRepository;
  let published: { key: string; envelope: EventEnvelope }[];
  let pulls: EnsureImageTarget[];
  let pullError: Error | null;
  let statusAsks: { auth?: unknown }[];

  beforeEach(async () => {
    repo = new InMemoryRepository();
    published = [];
    pulls = [];
    pullError = null;
    statusAsks = [];
    for (const [id, platformRole] of [['admin', 'admin'], ['user', 'user']] as const) {
      await repo.createUser({ id, email: `${id}@example.com`, displayName: id, passwordHash: '!', platformRole });
    }
    await repo.upsertNode({ id: 'node-1', name: 'node-1', lastHeartbeat: new Date().toISOString(), cpuPercent: 1, ramUsedMb: 100, ramTotalMb: 8000 });
    for (const [id, host] of [['c-ghcr', 'ghcr.io'], ['c-lan', 'registry.lan:5000']]) {
      await repo.createCredential({ id, label: id, kinds: ['registry'], host, username: 'bot', secret: box.seal('fake-token', credentialAad(id, ['registry'])), createdBy: 'admin' });
    }
  });

  const appAs = (id: string, platformRole: Role, opts: { registryBox?: SecretBox | null } = { registryBox: box }) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as express.Request & { principal?: unknown; userId?: string }).principal = { id, platformRole };
      (req as express.Request & { userId?: string }).userId = id;
      next();
    });
    app.use(
      createApiRouter({
        repo,
        checkQuota: async () => ({ allowed: true, limit: Infinity }),
        getEntitlements: async () => null,
        getStanding: async () => null,
        hostPortsInUse: async () => new Map(),
        publish: async (key, envelope) => {
          published.push({ key, envelope });
          return true;
        },
        runBeforeStart: (run) => void run(),
        ensureImage: async (target) => {
          pulls.push(target);
          if (pullError) throw pullError;
          return { pulled: true, digest: 'sha256:x' };
        },
        imageStatus: async (q) => {
          statusAsks.push({ auth: q.auth });
          return { status: 'current' };
        },
        ...('registryBox' in opts ? { registryBox: opts.registryBox } : {}),
      })
    );
    return app;
  };

  const create = (app: express.Express, body: Record<string, unknown>) =>
    request(app).post('/deployments').send({ name: 'app', dockerImage: 'ghcr.io/me/app:1', ...body });
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const starts = () => published.filter((p) => p.key === 'infra.server.start');

  it('creates a server with a login: pulls with it first, and the start command carries no login', async () => {
    const res = await create(appAs('admin', 'admin'), { registryCredentialId: 'c-ghcr' });
    expect(res.status).toBe(201);
    await settle();
    expect(pulls).toMatchObject([{ image: 'ghcr.io/me/app:1', registryCredentialId: 'c-ghcr', deploymentId: res.body.id }]);
    expect(starts()).toHaveLength(1);
    const payload = readPayload(starts()[0].envelope.event) as Record<string, unknown>;
    expect(JSON.stringify(payload)).not.toContain('fake-token');
    expect(JSON.stringify(payload)).not.toContain('c-ghcr');
    expect((await repo.getDeploymentConfig(res.body.id))?.registryCredentialId).toBe('c-ghcr');
  });

  it('does not start a server whose pull failed, and says why', async () => {
    pullError = new RegistryPullError("this node's agent is too old to pull with a registry login — update the node agent");
    const res = await create(appAs('admin', 'admin'), { registryCredentialId: 'c-ghcr' });
    await settle();
    expect(starts()).toHaveLength(0);
    const detail = await repo.getDeployment(res.body.id);
    expect(detail?.status).toBe('failed');
    expect(detail?.events.map((e) => e.message).join('\n')).toMatch(/update the node agent/);
  });

  it('refuses a login for another registry, an unknown one, one without registries.use, and one without SECRETS_KEY', async () => {
    expect((await create(appAs('admin', 'admin'), { registryCredentialId: 'c-lan' })).status).toBe(400);
    expect((await create(appAs('admin', 'admin'), { registryCredentialId: 'nope' })).status).toBe(400);
    expect((await create(appAs('user', 'user'), { registryCredentialId: 'c-ghcr' })).status).toBe(403);
    expect((await create(appAs('admin', 'admin', { registryBox: null }), { registryCredentialId: 'c-ghcr' })).status).toBe(503);
    expect((await create(appAs('admin', 'admin', {}), { registryCredentialId: 'c-ghcr' })).status).toBe(400);
    // Without a login nothing changes: no pull, a start at once.
    expect((await create(appAs('user', 'user'), {})).status).toBe(201);
    expect(pulls).toEqual([]);
  });

  it('starts a stopped server with a login only after pulling', async () => {
    const { body } = await create(appAs('admin', 'admin'), { registryCredentialId: 'c-ghcr' });
    await settle();
    await repo.updateDeploymentStatus(body.id, { status: 'stopped', containerId: null });
    pulls = [];
    published = [];
    expect((await request(appAs('admin', 'admin')).post(`/deployments/${body.id}/start`)).status).toBe(202);
    await settle();
    expect(pulls).toHaveLength(1);
    expect(starts()).toHaveLength(1);
  });

  it('checks a changed login or image against the login, and logs the change', async () => {
    const { body } = await create(appAs('admin', 'admin'), { registryCredentialId: 'c-ghcr' });
    await settle();
    const admin = appAs('admin', 'admin');
    expect((await request(admin).patch(`/deployments/${body.id}`).send({ name: 'renamed' })).status).toBe(200);
    expect((await request(admin).patch(`/deployments/${body.id}`).send({ dockerImage: 'nginx' })).status).toBe(400);
    expect((await request(admin).patch(`/deployments/${body.id}`).send({ dockerImage: 'registry.lan:5000/app', registryCredentialId: 'c-lan' })).status).toBe(200);
    expect((await repo.getDeploymentConfig(body.id))?.registryCredentialId).toBe('c-lan');
    expect((await request(admin).patch(`/deployments/${body.id}`).send({ dockerImage: 'nginx', registryCredentialId: null })).status).toBe(200);
    const events = (await repo.getDeployment(body.id))!.events.map((e) => e.message).join('\n');
    expect(events).toMatch(/login changed: pulls with c-lan/);
    expect(events).toMatch(/login changed: this server now pulls without a registry login/);
  });

  it('lets the owner keep a login an administrator attached, but not change it or the image', async () => {
    const { body } = await create(appAs('user', 'user'), {});
    expect((await request(appAs('user', 'user')).patch(`/deployments/${body.id}`).send({ registryCredentialId: 'c-ghcr' })).status).toBe(403);
    expect((await request(appAs('admin', 'admin')).patch(`/deployments/${body.id}`).send({ registryCredentialId: 'c-ghcr' })).status).toBe(200);
    const owner = appAs('user', 'user');
    expect((await request(owner).patch(`/deployments/${body.id}`).send({ name: 'kept' })).status).toBe(200);
    expect((await repo.getDeploymentConfig(body.id))?.registryCredentialId).toBe('c-ghcr');
    expect((await request(owner).patch(`/deployments/${body.id}`).send({ dockerImage: 'ghcr.io/me/other' })).status).toBe(403);
    // Dropping the login is always allowed.
    expect((await request(owner).patch(`/deployments/${body.id}`).send({ registryCredentialId: null })).status).toBe(200);
  });

  it('updates a server with a login by pulling first, then sending server.update with prePulled', async () => {
    const { body } = await create(appAs('admin', 'admin'), { registryCredentialId: 'c-ghcr' });
    await settle();
    await repo.updateDeploymentStatus(body.id, { status: 'running', containerId: 'ct' });
    pulls = [];
    expect((await request(appAs('admin', 'admin')).post(`/deployments/${body.id}/update`)).status).toBe(202);
    await settle();
    expect(pulls).toMatchObject([{ force: true, registryCredentialId: 'c-ghcr' }]);
    const update = published.find((p) => p.key === 'infra.server.update');
    expect(readPayload(update!.envelope.event)).toMatchObject({ prePulled: true, recreate: true });

    published = [];
    pullError = new RegistryPullError('the registry refused');
    await request(appAs('admin', 'admin')).post(`/deployments/${body.id}/update`);
    await settle();
    expect(published.find((p) => p.key === 'infra.server.update')).toBeUndefined();
    expect((await repo.getDeployment(body.id))!.events.map((e) => e.message).join('\n')).toMatch(/image update failed, the server is unchanged: the registry refused/);
  });

  it('asks for a private image\'s status with the login, in the body', async () => {
    const { body } = await create(appAs('admin', 'admin'), { registryCredentialId: 'c-ghcr' });
    await settle();
    expect((await request(appAs('admin', 'admin')).get(`/deployments/${body.id}/image`)).status).toBe(200);
    expect(statusAsks).toEqual([{ auth: { username: 'bot', password: 'fake-token', serveraddress: 'ghcr.io' } }]);
  });
});
