import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createDatabaseRouter, type DatabaseRouterOptions } from './dbRoutes.js';
import type { ContainerRuntime } from './runtime.js';
import type { DatabaseSpec } from './databases.js';

// A fake runtime capturing database starts and removals, so the router is tested without Docker.
class FakeRuntime implements Partial<ContainerRuntime> {
  specs: DatabaseSpec[] = [];
  removed: string[] = [];
  failWith: string[] = [];
  databases = new Set(['db-container-1']);
  async startDatabase(spec: DatabaseSpec): Promise<string> {
    this.specs.push(spec);
    const failure = this.failWith.shift();
    if (failure) throw new Error(failure);
    return 'db-container-1';
  }
  async removeDatabase(id: string): Promise<'removed' | 'not-a-database'> {
    if (!this.databases.has(id)) return 'not-a-database';
    this.removed.push(id);
    return 'removed';
  }
}

const body = { engine: 'postgres', name: 'app_db1', username: 'u', password: 'p', deploymentId: 'dep-1' };

describe('database router', () => {
  let runtime: FakeRuntime;
  let ports: number[];

  const appWith = (options: Partial<DatabaseRouterOptions> = {}) => {
    const app = express();
    app.use(express.json());
    app.use(createDatabaseRouter(runtime as unknown as ContainerRuntime, { exposeAddress: null, pickPort: () => ports.shift() ?? 39999, ...options }));
    return app;
  };

  beforeEach(() => {
    runtime = new FakeRuntime();
    ports = [33333, 34444, 35555];
  });

  it('provisions a database the server reaches by name, with no host port', async () => {
    const res = await request(appWith()).post('/databases').send(body);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ containerId: 'db-container-1', host: 'app_db1', port: 5432, lan: null });
    expect(runtime.specs[0].network).toBe('nexusinfra-srv-dep-1');
    expect(runtime.specs[0].expose).toBeNull();
  });

  it('exposes on the node LAN address only when asked', async () => {
    const res = await request(appWith({ exposeAddress: '192.168.0.229' })).post('/databases').send({ ...body, expose: true });
    expect(res.status).toBe(201);
    expect(res.body.lan).toEqual({ host: '192.168.0.229', port: 33333 });
    expect(runtime.specs[0].expose).toEqual({ address: '192.168.0.229', hostPort: 33333 });
  });

  it('does not expose on a node that names no address', async () => {
    const res = await request(appWith()).post('/databases').send({ ...body, expose: true });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/DATABASE_EXPOSE_ADDRESS/);
    expect(runtime.specs).toEqual([]);
  });

  it('tries another port when the picked one is taken', async () => {
    runtime.failWith = ['Bind for 192.168.0.229:33333 failed: port is already allocated'];
    const res = await request(appWith({ exposeAddress: '192.168.0.229' })).post('/databases').send({ ...body, expose: true });
    expect(res.status).toBe(201);
    expect(res.body.lan.port).toBe(34444);
  });

  it('does not retry a failure a new port cannot fix', async () => {
    runtime.failWith = ['image pull failed'];
    const res = await request(appWith({ exposeAddress: '192.168.0.229' })).post('/databases').send({ ...body, expose: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('image pull failed');
    expect(runtime.specs).toHaveLength(1);
  });

  it('rejects an unknown engine, a missing server id or a name that is not a generated one', async () => {
    const app = appWith();
    expect((await request(app).post('/databases').send({ ...body, engine: 'mongo' })).status).toBe(400);
    expect((await request(app).post('/databases').send({ ...body, deploymentId: undefined })).status).toBe(400);
    expect((await request(app).post('/databases').send({ ...body, deploymentId: 'a b' })).status).toBe(400);
    expect((await request(app).post('/databases').send({ ...body, name: 'x;rm' })).status).toBe(400);
    expect(runtime.specs).toEqual([]);
  });

  it('removes a database container', async () => {
    const res = await request(appWith()).delete('/databases/db-container-1');
    expect(res.status).toBe(204);
    expect(runtime.removed).toEqual(['db-container-1']);
  });

  it('refuses to remove a container that is not a database', async () => {
    const res = await request(appWith()).delete('/databases/some-game-server');
    expect(res.status).toBe(404);
    expect(runtime.removed).toEqual([]);
  });
});
