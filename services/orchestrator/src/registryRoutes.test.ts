import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { InMemoryRepository } from './repository.js';
import { createRegistryRouter, openCredentialSecret, rewrapCredentials } from './registryRoutes.js';
import { SecretBox } from './secretBox.js';
import type { LoginTestResult, RegistryLogin } from './registryAuth.js';

// Fake keys and fake registry passwords only.
const KEY = Buffer.alloc(32, 7);
const OLD_KEY = Buffer.alloc(32, 9);

describe('/registries', () => {
  let repo: InMemoryRepository;
  let box: SecretBox;
  let tested: RegistryLogin[];
  let answer: LoginTestResult;
  let tagAsks: { image: string; login: RegistryLogin }[];

  beforeEach(async () => {
    repo = new InMemoryRepository();
    box = new SecretBox(KEY);
    tested = [];
    tagAsks = [];
    answer = { result: 'ok', message: 'the registry accepted the login' };
    await repo.createUser({ id: 'admin', email: 'admin@example.com', displayName: 'Admin', passwordHash: '!', platformRole: 'admin' });
  });

  const appAs = (platformRole: string, opts: { box?: SecretBox | null; scopes?: string[] } = {}) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as express.Request & { principal?: unknown }).principal = { id: 'admin', platformRole, ...(opts.scopes ? { scopes: opts.scopes } : {}) };
      next();
    });
    const theBox = opts.box === undefined ? box : opts.box;
    app.use(
      createRegistryRouter({
        repo,
        box: theBox,
        keyProblem: theBox ? null : 'SECRETS_KEY is not set',
        testLogin: async (login) => {
          tested.push(login);
          return answer;
        },
        listTags: async (image, login) => {
          tagAsks.push({ image, login });
          return { reachable: true, unauthorized: false, tags: ['latest', '1.0'] };
        },
      })
    );
    return app;
  };

  const add = (app: express.Express, body: Record<string, unknown> = {}) =>
    request(app).post('/registries').send({ label: 'GHCR', host: 'https://ghcr.io', username: 'bot', secret: 'fake-token', ...body });

  it('adds a login after testing it, stores it sealed and never answers the secret', async () => {
    const res = await add(appAs('admin'));
    expect(res.status).toBe(201);
    expect(res.body.credential).toMatchObject({ label: 'GHCR', host: 'ghcr.io', username: 'bot', hasSecret: true, createdBy: 'Admin', lastTestResult: 'ok' });
    expect(JSON.stringify(res.body)).not.toContain('fake-token');
    expect(tested).toEqual([{ host: 'ghcr.io', username: 'bot', password: 'fake-token' }]);

    const [row] = await repo.listCredentials();
    expect(row.secret).not.toContain('fake-token');
    expect(openCredentialSecret(box, row)).toBe('fake-token');

    const list = await request(appAs('admin')).get('/registries');
    expect(list.body).toMatchObject({ available: true, items: [{ label: 'GHCR', hasSecret: true }] });
    expect(JSON.stringify(list.body)).not.toContain('fake-token');
  });

  it('refuses a login the registry clearly refuses, and saves one it cannot reach with a warning', async () => {
    answer = { result: 'unauthorized', message: 'the registry refused this username and password' };
    const refused = await add(appAs('admin'));
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/Not saved/);
    expect(await repo.listCredentials()).toEqual([]);

    answer = { result: 'unreachable', message: 'could not reach registry.lan: ENOTFOUND' };
    const saved = await add(appAs('admin'), { host: 'registry.lan:5000' });
    expect(saved.status).toBe(201);
    expect(saved.body.test.result).toBe('unreachable');
    expect(saved.body.credential.lastTestResult).toBe('unreachable');
  });

  it('is off without SECRETS_KEY: nothing can be added, and the list says why', async () => {
    const app = appAs('admin', { box: null });
    expect((await add(app)).status).toBe(503);
    expect((await request(app).get('/registries')).body).toMatchObject({ available: false, problem: 'SECRETS_KEY is not set', items: [] });
  });

  it('lets a holder of registries.use list labels and hosts only, and nobody else anything', async () => {
    await add(appAs('admin'));
    // No built-in role holds `use` without `manage`; stand one in through the matrix.
    const { PLATFORM_ROLE_PERMISSIONS } = await import('./platform.js');
    (PLATFORM_ROLE_PERMISSIONS as Record<string, readonly string[]>)['picker'] = ['registries.use'];
    try {
      const res = await request(appAs('picker')).get('/registries');
      expect(res.status).toBe(200);
      expect(Object.keys(res.body.items[0]).sort()).toEqual(['host', 'id', 'label']);
      expect((await add(appAs('picker'))).status).toBe(403);
    } finally {
      delete (PLATFORM_ROLE_PERMISSIONS as Record<string, readonly string[]>)['picker'];
    }
    expect((await request(appAs('user')).get('/registries')).status).toBe(403);
    expect((await request(appAs('observer')).get('/registries')).status).toBe(403);
  });

  it('needs the admin scope on an API token to manage logins', async () => {
    expect((await add(appAs('admin', { scopes: ['read', 'write'] }))).status).toBe(403);
    expect((await add(appAs('admin', { scopes: ['read', 'write', 'admin'] }))).status).toBe(201);
  });

  it('changes a label without asking the registry, and tests again when the username changes', async () => {
    const { body } = await add(appAs('admin'));
    const id = body.credential.id;
    tested = [];
    const renamed = await request(appAs('admin')).patch(`/registries/${id}`).send({ label: 'GitHub', secret: '' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.credential).toMatchObject({ label: 'GitHub', updatedBy: 'Admin' });
    expect(tested).toEqual([]);

    const changed = await request(appAs('admin')).patch(`/registries/${id}`).send({ username: 'robot' });
    expect(changed.status).toBe(200);
    // The stored secret is opened to test the new username, and kept.
    expect(tested).toEqual([{ host: 'ghcr.io', username: 'robot', password: 'fake-token' }]);

    answer = { result: 'unauthorized', message: 'the registry refused this username and password' };
    const refused = await request(appAs('admin')).patch(`/registries/${id}`).send({ secret: 'wrong-fake-token' });
    expect(refused.status).toBe(400);
    expect(openCredentialSecret(box, (await repo.getCredential(id))!)).toBe('fake-token');
  });

  it('tests a stored login on demand and records the answer', async () => {
    const { body } = await add(appAs('admin'));
    answer = { result: 'unreachable', message: 'could not reach ghcr.io: ETIMEDOUT' };
    const res = await request(appAs('admin')).post(`/registries/${body.credential.id}/test`);
    expect(res.status).toBe(200);
    expect(res.body.credential).toMatchObject({ lastTestResult: 'unreachable', lastTestMessage: 'could not reach ghcr.io: ETIMEDOUT' });
  });

  it('says when a login was sealed with another key, instead of using garbage', async () => {
    const { body } = await add(appAs('admin'));
    const other = new SecretBox(Buffer.alloc(32, 3));
    const res = await request(appAs('admin', { box: other })).post(`/registries/${body.credential.id}/test`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/another SECRETS_KEY/);
  });

  it('removes a login after listing who uses it; those servers keep running without it', async () => {
    const { body } = await add(appAs('admin'));
    const id = body.credential.id;
    const config = await repo.createServerConfig({ userId: 'admin', name: 'web', dockerImage: 'ghcr.io/me/app', registryCredentialId: id });
    const d = await repo.createDeployment(config.id, null);
    const list = await request(appAs('admin')).get('/registries');
    expect(list.body.items[0].servers).toEqual([{ deploymentId: d.id, name: 'web' }]);

    expect((await request(appAs('admin')).delete(`/registries/${id}`)).status).toBe(204);
    expect(await repo.listCredentials()).toEqual([]);
    expect((await request(appAs('admin')).delete(`/registries/${id}`)).status).toBe(404);
    expect((await repo.getDeployment(d.id))?.registryCredentialId).toBeNull();
    expect((await repo.getDeployment(d.id))!.events.map((e) => e.message).join('\n')).toMatch(/login changed: GHCR \(ghcr.io\) was removed/);
  });

  it('lists an image\'s tags with a login that fits it, for holders of registries.use', async () => {
    const { body } = await add(appAs('admin'));
    const id = body.credential.id;
    const res = await request(appAs('admin')).get(`/registries/${id}/tags`).query({ image: 'ghcr.io/me/app' });
    expect(res.status).toBe(200);
    expect(res.body.tags).toEqual(['latest', '1.0']);
    expect(tagAsks).toEqual([{ image: 'ghcr.io/me/app', login: { host: 'ghcr.io', username: 'bot', password: 'fake-token' } }]);
    expect((await request(appAs('admin')).get(`/registries/${id}/tags`).query({ image: 'nginx' })).status).toBe(400);
    expect((await request(appAs('user')).get(`/registries/${id}/tags`).query({ image: 'ghcr.io/me/app' })).status).toBe(403);
  });
});

describe('rewrapCredentials', () => {
  it('seals logins under the previous key with the new one', async () => {
    const repo = new InMemoryRepository();
    const old = new SecretBox(OLD_KEY);
    const { credentialAad } = await import('./credentials.js');
    await repo.createCredential({ id: 'c1', label: 'x', kinds: ['registry'], host: 'ghcr.io', username: 'u', secret: old.seal('fake-1', credentialAad('c1', ['registry'])), createdBy: 'a' });
    const rotated = new SecretBox(KEY, [OLD_KEY]);
    expect(await rewrapCredentials(repo, rotated)).toEqual({ moved: 1, unreadable: 0 });
    const row = (await repo.getCredential('c1'))!;
    expect(openCredentialSecret(new SecretBox(KEY), row)).toBe('fake-1');
    expect(await rewrapCredentials(repo, rotated)).toEqual({ moved: 0, unreadable: 0 });
  });
});
