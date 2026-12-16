import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { readPayload, type EventEnvelope } from 'shared';
import { InMemoryRepository } from './repository.js';
import { createApiRouter } from './api.js';
import type { GroupNetwork } from './groupRoutes.js';

// Container groups through the real API router, with the in-memory repository
// and a captured publisher standing in for the node agent: a start command
// makes the server run (and healthy when it has a healthcheck) unless a test
// says otherwise, a stop command stops it.

type Who = { id: string; email: string; platformRole: 'owner' | 'admin' | 'observer' | 'user' };
const OWNER: Who = { id: 'u-owner', email: 'owner@example.com', platformRole: 'user' };
const OTHER: Who = { id: 'u-other', email: 'other@example.com', platformRole: 'user' };
const OPERATOR: Who = { id: 'u-op', email: 'op@example.com', platformRole: 'user' };
const ADMIN: Who = { id: 'u-admin', email: 'admin@example.com', platformRole: 'admin' };
const OBSERVER: Who = { id: 'u-obs', email: 'obs@example.com', platformRole: 'observer' };

let repo: InMemoryRepository;
let published: Array<{ key: string; payload: Record<string, unknown> }>;
let network: string[];
let jobs: Promise<void>[];
/** Per deployment id: what the fake agent does with a start. */
let behaviour: Map<string, 'crash' | 'never-healthy' | 'stuck'>;
/** What the fake agent did with backups, in order: `snap <container>`, `restore <container> <ref>`, `remove <ref>`. */
let agentBackups: string[];
/** Containers whose snapshot fails. */
let snapshotFails: Set<string>;

function app(who: Who = OWNER) {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    (req as express.Request & { principal?: unknown }).principal = who;
    next();
  });
  const groupNetwork: GroupNetwork = {
    join: async (_url, groupId, containerId, alias) => void network.push(`join ${groupId} ${containerId} ${alias}`),
    leave: async (_url, groupId, containerId) => void network.push(`leave ${groupId} ${containerId}`),
    remove: async (_url, groupId) => void network.push(`remove ${groupId}`),
  };
  server.use(
    createApiRouter({
      repo,
      checkQuota: async () => ({ allowed: true, limit: Infinity }),
      getEntitlements: async () => null,
      getStanding: async () => null,
      hostPortsInUse: async () => new Map(),
      purgeDeploymentData: async () => undefined,
      groupNetwork,
      snapshotBackup: async ({ containerId, path }) => {
        agentBackups.push(`snap ${containerId}`);
        if (snapshotFails.has(containerId)) throw new Error('disk full');
        return { ref: `bk-${containerId}-${agentBackups.length}`, sizeBytes: 10, path: path ?? '/data' };
      },
      restoreBackup: async ({ containerId, ref }) => void agentBackups.push(`restore ${containerId} ${ref}`),
      removeBackup: async (_url, ref) => void agentBackups.push(`remove ${ref}`),
      groupStepTimeoutMs: 200,
      groupPollMs: 1,
      runGroupJob: (run) => void jobs.push(run()),
      publish: async (key, envelope: EventEnvelope) => {
        const payload = readPayload(envelope.event) as Record<string, unknown>;
        published.push({ key, payload });
        const id = String(payload.deploymentId);
        if (key === 'infra.server.start') {
          const what = behaviour.get(id);
          if (what === 'stuck') return true;
          if (what === 'crash') {
            await repo.updateDeploymentStatus(id, { status: 'crashed' });
            return true;
          }
          const healthy = Boolean((payload.run as { healthcheck?: unknown } | undefined)?.healthcheck) && what !== 'never-healthy';
          await repo.updateDeploymentStatus(id, { status: 'running', containerId: `c-${id}`, health: healthy ? 'healthy' : null });
        }
        if (key === 'infra.server.stop') await repo.updateDeploymentStatus(id, { status: 'stopped', containerId: null, health: null });
        return true;
      },
    })
  );
  return server;
}

const settle = async () => {
  await Promise.all(jobs);
  jobs = [];
};
const starts = () => published.filter((p) => p.key === 'infra.server.start').map((p) => (p.payload.group as { alias: string }).alias);
const stops = async () => {
  const names = new Map((await repo.listDeployments()).map((d) => [d.id, d.serviceName]));
  return published.filter((p) => p.key === 'infra.server.stop').map((p) => names.get(String(p.payload.deploymentId)));
};
const HEALTHCHECK = { healthcheck: { test: ['CMD', 'true'] } };

async function seed() {
  for (const who of [OWNER, OTHER, OPERATOR, ADMIN, OBSERVER]) {
    await repo.createUser({ id: who.id, email: who.email, displayName: who.id, passwordHash: '!', platformRole: who.platformRole });
  }
  for (const id of ['node-a', 'node-b']) {
    await repo.upsertNode({ id, name: id, lastHeartbeat: new Date().toISOString(), cpuPercent: 1, ramUsedMb: 100, ramTotalMb: 8000 });
  }
}

async function makeGroup(nodeId = 'node-a') {
  const res = await request(app()).post('/groups').send({ name: 'stack', nodeId }).expect(201);
  return res.body.id as string;
}

async function addMember(groupId: string, serviceName: string, extra: Record<string, unknown> = {}) {
  const res = await request(app()).post('/deployments').send({ name: serviceName, dockerImage: 'img', groupId, serviceName, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

beforeEach(async () => {
  repo = new InMemoryRepository();
  published = [];
  network = [];
  jobs = [];
  behaviour = new Map();
  agentBackups = [];
  snapshotFails = new Set();
  await seed();
});

describe('creating a group and its members', () => {
  it('needs servers.create and a known node', async () => {
    await request(app(OBSERVER)).post('/groups').send({ name: 'x', nodeId: 'node-a' }).expect(403);
    await request(app()).post('/groups').send({ name: 'x', nodeId: 'nowhere' }).expect(400);
    await request(app()).post('/groups').send({ name: '', nodeId: 'node-a' }).expect(400);
    const res = await request(app()).post('/groups').send({ name: 'stack', nodeId: 'node-a' }).expect(201);
    expect(res.body).toMatchObject({ name: 'stack', userId: OWNER.id, nodeId: 'node-a', status: 'empty', members: [] });
  });

  it("places a new member on the group's node and starts it on the group's network under its name", async () => {
    const groupId = await makeGroup('node-b');
    const id = await addMember(groupId, 'db', { run: HEALTHCHECK });
    const detail = await repo.getDeployment(id);
    expect(detail).toMatchObject({ nodeId: 'node-b', groupId, serviceName: 'db', run: HEALTHCHECK });
    expect(published.find((p) => p.key === 'infra.server.start')?.payload).toMatchObject({ nodeId: 'node-b', group: { id: groupId, alias: 'db' }, run: HEALTHCHECK });

    const pinnedElsewhere = await request(app()).post('/deployments').send({ name: 'x', dockerImage: 'img', groupId, serviceName: 'x', nodeId: 'node-a' });
    expect(pinnedElsewhere.status).toBe(400);
  });

  it('refuses a taken service name, a bad start order and a stranger', async () => {
    const groupId = await makeGroup();
    await addMember(groupId, 'db');
    expect((await request(app()).post('/deployments').send({ name: 'x', dockerImage: 'img', groupId, serviceName: 'db' })).status).toBe(409);
    expect((await request(app()).post('/deployments').send({ name: 'x', dockerImage: 'img', groupId, serviceName: 'web', startAfter: ['api'] })).status).toBe(400);
    expect((await request(app()).post('/deployments').send({ name: 'x', dockerImage: 'img', groupId, serviceName: 'web', startAfter: [{ service: 'db', condition: 'healthy' }] })).body.error).toMatch(/no healthcheck/);
    expect((await request(app()).post('/deployments').send({ name: 'x', dockerImage: 'img', groupId, serviceName: 'Web' })).status).toBe(400);
    // Not theirs to see: as if it did not exist.
    expect((await request(app(OTHER)).post('/deployments').send({ name: 'x', dockerImage: 'img', groupId, serviceName: 'web' })).status).toBe(404);
    // An administrator sees it, but a group's servers all belong to its owner.
    expect((await request(app(ADMIN)).post('/deployments').send({ name: 'x', dockerImage: 'img', groupId, serviceName: 'web' })).status).toBe(403);
  });

  it('refuses run options Docker would not take', async () => {
    const res = await request(app()).post('/deployments').send({ name: 'x', dockerImage: 'img', run: { user: 'root; reboot' } });
    expect(res.status).toBe(400);
  });
});

describe('who sees and acts on a group', () => {
  it('shows a group to whoever sees every member, and to nobody else', async () => {
    const groupId = await makeGroup();
    const db = await addMember(groupId, 'db');
    const web = await addMember(groupId, 'web');
    expect((await request(app()).get('/groups')).body.map((g: { id: string }) => g.id)).toEqual([groupId]);
    expect((await request(app(OTHER)).get('/groups')).body).toEqual([]);
    await request(app(OTHER)).get(`/groups/${groupId}`).expect(404);

    // Shared one of two: the group stays out of sight.
    await repo.createSubuser({ deploymentId: db, email: OPERATOR.email, role: 'operator', userId: OPERATOR.id, status: 'active' });
    expect((await request(app(OPERATOR)).get('/groups')).body).toEqual([]);
    await repo.createSubuser({ deploymentId: web, email: OPERATOR.email, role: 'operator', userId: OPERATOR.id, status: 'active' });
    expect((await request(app(OPERATOR)).get('/groups')).body).toHaveLength(1);
    expect((await request(app(OBSERVER)).get('/groups')).body).toHaveLength(1);
  });

  it('lets an operator on every member start and stop it, but not delete or rename it', async () => {
    const groupId = await makeGroup();
    for (const id of [await addMember(groupId, 'db'), await addMember(groupId, 'web')]) {
      await repo.createSubuser({ deploymentId: id, email: OPERATOR.email, role: 'operator', userId: OPERATOR.id, status: 'active' });
    }
    await request(app(OPERATOR)).post(`/groups/${groupId}/stop`).expect(202);
    await settle();
    await request(app(OPERATOR)).patch(`/groups/${groupId}`).send({ name: 'mine' }).expect(403);
    await request(app(OPERATOR)).delete(`/groups/${groupId}`).expect(403);
    await request(app(OBSERVER)).post(`/groups/${groupId}/start`).expect(403);
    expect((await request(app(OPERATOR)).get(`/groups/${groupId}`)).body.allowed).toMatchObject({ start: true, stop: true, restart: true, edit: false, delete: false });
    expect((await request(app()).get(`/groups/${groupId}`)).body.allowed).toMatchObject({ start: true, stop: true, restart: true, edit: true, delete: true, backups: true });
    expect((await request(app()).patch(`/groups/${groupId}`).send({ name: 'renamed' }).expect(200)).body.name).toBe('renamed');
  });
});

describe('joining and leaving', () => {
  async function standalone(owner: Who = OWNER, nodeId = 'node-a') {
    const config = await repo.createServerConfig({ userId: owner.id, name: 'loose', dockerImage: 'img' });
    const d = await repo.createDeployment(config.id, nodeId);
    await repo.updateDeploymentStatus(d.id, { status: 'running', containerId: 'c-loose' });
    return d.id;
  }

  it('takes an existing server of the same owner on the same node, live', async () => {
    const groupId = await makeGroup();
    const id = await standalone();
    const res = await request(app()).post(`/groups/${groupId}/members`).send({ deploymentId: id, serviceName: 'cache' }).expect(201);
    expect(res.body.members.map((m: { serviceName: string }) => m.serviceName)).toEqual(['cache']);
    expect(network).toEqual([`join ${groupId} c-loose cache`]);
    await request(app()).post(`/groups/${groupId}/members`).send({ deploymentId: id, serviceName: 'cache' }).expect(409);
  });

  it("refuses another owner's server or one on another node", async () => {
    const groupId = await makeGroup();
    await request(app(ADMIN)).post(`/groups/${groupId}/members`).send({ deploymentId: await standalone(OTHER), serviceName: 'x' }).expect(409);
    await request(app()).post(`/groups/${groupId}/members`).send({ deploymentId: await standalone(OWNER, 'node-b'), serviceName: 'x' }).expect(409);
  });

  it('renames a member live, but not while another waits for it by name', async () => {
    const groupId = await makeGroup();
    const db = await addMember(groupId, 'db');
    await request(app()).patch(`/groups/${groupId}/members/${db}`).send({ serviceName: 'postgres' }).expect(200);
    expect(network).toEqual([`join ${groupId} c-${db} postgres`]);
    await addMember(groupId, 'web', { startAfter: ['postgres'] });
    expect((await request(app()).patch(`/groups/${groupId}/members/${db}`).send({ serviceName: 'db' })).status).toBe(409);
    // A start order that closes a circle.
    expect((await request(app()).patch(`/groups/${groupId}/members/${db}`).send({ startAfter: ['web'] })).body.error).toMatch(/cycle/);
  });

  it('keeps the healthcheck of a member another waits on to be healthy', async () => {
    const groupId = await makeGroup();
    const db = await addMember(groupId, 'db', { run: HEALTHCHECK });
    await addMember(groupId, 'web', { startAfter: [{ service: 'db', condition: 'healthy' }] });
    expect((await request(app()).patch(`/deployments/${db}`).send({ run: { command: ['x'] } })).status).toBe(409);
    expect((await request(app()).patch(`/deployments/${db}`).send({ run: { ...HEALTHCHECK, user: '999' } })).status).toBe(200);
  });

  it('lets a member leave: standalone again, off the network', async () => {
    const groupId = await makeGroup();
    const db = await addMember(groupId, 'db');
    await request(app()).delete(`/groups/${groupId}/members/${db}`).expect(200);
    expect(await repo.getDeployment(db)).toMatchObject({ groupId: null, serviceName: null });
    expect(network).toEqual([`leave ${groupId} c-${db}`]);
  });
});

describe('starting and stopping a group', () => {
  async function stack() {
    const groupId = await makeGroup();
    const ids = {
      db: await addMember(groupId, 'db', { run: HEALTHCHECK }),
      api: await addMember(groupId, 'api', { startAfter: [{ service: 'db', condition: 'healthy' }] }),
      web: await addMember(groupId, 'web', { startAfter: ['api'] }),
    };
    await request(app()).post(`/groups/${groupId}/stop`).expect(202);
    await settle();
    published = [];
    return { groupId, ids };
  }

  it('starts in order, each after what it waits for', async () => {
    const { groupId } = await stack();
    await request(app()).post(`/groups/${groupId}/start`).expect(202);
    await settle();
    expect(starts()).toEqual(['db', 'api', 'web']);
    const group = (await request(app()).get(`/groups/${groupId}`)).body;
    expect(group).toMatchObject({ status: 'running', run: { action: 'start', state: 'done', error: null } });
  });

  it('stops in reverse, and restarts as a stop then a start', async () => {
    const { groupId } = await stack();
    await request(app()).post(`/groups/${groupId}/start`).expect(202);
    await settle();
    published = [];
    await request(app()).post(`/groups/${groupId}/restart`).expect(202);
    await settle();
    expect(await stops()).toEqual(['web', 'api', 'db']);
    expect(starts()).toEqual(['db', 'api', 'web']);
  });

  it('stops the sequence where a member fails, leaves the rest running, and says so on that member', async () => {
    const { groupId, ids } = await stack();
    behaviour.set(ids.api, 'crash');
    await request(app()).post(`/groups/${groupId}/start`).expect(202);
    await settle();
    expect(starts()).toEqual(['db', 'api']);
    const group = (await request(app()).get(`/groups/${groupId}`)).body;
    expect(group).toMatchObject({ status: 'partial', run: { state: 'failed', step: 'api', error: 'api crashed while starting' } });
    expect((await repo.getDeployment(ids.db))?.status).toBe('running');
    expect((await repo.getDeployment(ids.api))?.events.at(-1)?.message).toMatch(/the group's start stopped here/);
  });

  it('gives up on a member that is not healthy in time', async () => {
    const { groupId, ids } = await stack();
    behaviour.set(ids.db, 'never-healthy');
    await request(app()).post(`/groups/${groupId}/start`).expect(202);
    await settle();
    expect(starts()).toEqual(['db']);
    expect((await request(app()).get(`/groups/${groupId}`)).body.run.error).toBe('db was not healthy within 0 s');
  });

  it('runs one sequence at a time', async () => {
    const { groupId, ids } = await stack();
    behaviour.set(ids.db, 'stuck');
    await request(app()).post(`/groups/${groupId}/start`).expect(202);
    await request(app()).post(`/groups/${groupId}/stop`).expect(409);
    await request(app()).delete(`/groups/${groupId}`).expect(409);
    await settle();
  });

  it('leaves a member\'s own controls alone: stopping one member stops only it', async () => {
    const { groupId, ids } = await stack();
    await request(app()).post(`/groups/${groupId}/start`).expect(202);
    await settle();
    published = [];
    await request(app()).post(`/deployments/${ids.db}/stop`).expect(202);
    expect(await stops()).toEqual(['db']);
  });
});

describe('deleting a group', () => {
  it('deletes its servers with it, then its network', async () => {
    const groupId = await makeGroup();
    const db = await addMember(groupId, 'db');
    await request(app()).delete(`/groups/${groupId}`).expect(204);
    expect(await repo.getDeployment(db)).toBeNull();
    expect(await repo.getGroup(groupId)).toBeNull();
    expect(network).toEqual([`remove ${groupId}`]);
  });

  it('or ungroups them, which only needs server.edit', async () => {
    const groupId = await makeGroup();
    const db = await addMember(groupId, 'db');
    await repo.createSubuser({ deploymentId: db, email: OPERATOR.email, role: 'admin', userId: OPERATOR.id, status: 'active' });
    await request(app(OPERATOR)).delete(`/groups/${groupId}`).expect(403);
    await request(app(OPERATOR)).delete(`/groups/${groupId}?servers=ungroup`).expect(204);
    expect(await repo.getDeployment(db)).toMatchObject({ groupId: null, serviceName: null, status: 'running' });
    expect(network).toEqual([`leave ${groupId} c-${db}`, `remove ${groupId}`]);
    await request(app()).delete(`/groups/${groupId}?servers=sometimes`).expect(404);
  });
});

describe("a group's shared variables (group extras)", () => {
  it('starts every member with them, its own winning a clash, and shows values only to editors', async () => {
    const groupId = await makeGroup();
    const db = await addMember(groupId, 'db', { env: { PORT: '5432' } });
    await repo.createSubuser({ deploymentId: db, email: OPERATOR.email, role: 'operator', userId: OPERATOR.id, status: 'active' });
    await request(app(OPERATOR)).put(`/groups/${groupId}/env`).send({ env: { TZ: 'UTC' } }).expect(403);
    await request(app()).put(`/groups/${groupId}/env`).send({ env: { '1bad': 'x' } }).expect(400);
    const saved = await request(app()).put(`/groups/${groupId}/env`).send({ env: { TZ: 'Europe/Brussels', PORT: '80', TOKEN: 's3cret' }, secretEnvKeys: ['TOKEN', 'GONE'] }).expect(200);
    expect(saved.body).toMatchObject({ env: { TZ: 'Europe/Brussels', PORT: '80', TOKEN: 's3cret' }, secretEnvKeys: ['TOKEN'] });

    const seen = (await request(app(OPERATOR)).get(`/groups/${groupId}`)).body;
    expect(seen.env).toBeUndefined();
    expect(seen.envKeys).toEqual(['TZ', 'PORT', 'TOKEN']);
    expect((await repo.getDeployment(db))?.events.some((e) => e.message.includes('added TZ, PORT, TOKEN'))).toBe(true);

    published = [];
    await request(app()).post(`/groups/${groupId}/restart`).expect(202);
    await settle();
    const start = published.find((p) => p.key === 'infra.server.start');
    expect(start?.payload.env).toEqual({ TZ: 'Europe/Brussels', PORT: '5432', TOKEN: 's3cret' });
  });
});

describe("a whole group's backups (group extras)", () => {
  async function running() {
    const groupId = await makeGroup();
    const ids = { db: await addMember(groupId, 'db'), web: await addMember(groupId, 'web', { startAfter: ['db'] }) };
    return { groupId, ids };
  }

  it('takes one per member, kept by the group and not by member retention', async () => {
    const { groupId, ids } = await running();
    await repo.updateDeploymentConfig(ids.db, { backupRetention: { keepLast: 1 } });
    const res = await request(app()).post(`/groups/${groupId}/backups`).expect(201);
    expect(res.body).toMatchObject({ status: 'ready', note: null, sizeBytes: 20 });
    expect(res.body.parts.map((p: { deploymentId: string }) => p.deploymentId).sort()).toEqual([ids.db, ids.web].sort());
    // The server's own backup does not push the group's part out.
    await request(app()).post(`/deployments/${ids.db}/backups`).expect(201);
    await request(app()).post(`/deployments/${ids.db}/backups`).expect(201);
    expect((await repo.listBackups(ids.db)).filter((b) => b.groupBackupId)).toHaveLength(1);
    expect((await request(app()).get(`/groups/${groupId}/backups`)).body).toHaveLength(1);
  });

  it('marks it failed when one member fails, keeping the parts taken', async () => {
    const { groupId, ids } = await running();
    snapshotFails.add(`c-${ids.web}`);
    const res = await request(app()).post(`/groups/${groupId}/backups`).expect(201);
    expect(res.body.status).toBe('failed');
    expect(res.body.note).toContain('web: disk full');
    expect(res.body.parts).toHaveLength(1);
  });

  it('keeps the newest five, deleting the files of older ones', async () => {
    const { groupId } = await running();
    for (let i = 0; i < 6; i++) await request(app()).post(`/groups/${groupId}/backups`).expect(201);
    expect((await request(app()).get(`/groups/${groupId}/backups`)).body).toHaveLength(5);
    expect(agentBackups.filter((a) => a.startsWith('remove'))).toHaveLength(2);
  });

  it('restores every member, then restarts the group in order', async () => {
    const { groupId, ids } = await running();
    const backup = (await request(app()).post(`/groups/${groupId}/backups`).expect(201)).body;
    agentBackups = [];
    published = [];
    await request(app()).post(`/groups/${groupId}/backups/${backup.id}/restore`).expect(202);
    await settle();
    expect(agentBackups.map((a) => a.split(' ').slice(0, 2).join(' '))).toEqual([`restore c-${ids.web}`, `restore c-${ids.db}`]);
    expect(await stops()).toEqual(['web', 'db']);
    expect(starts()).toEqual(['db', 'web']);
    expect((await request(app()).get(`/groups/${groupId}`)).body.run).toMatchObject({ action: 'restore', state: 'done' });
  });

  it('needs backup.manage on every member, and deletes a backup with its parts', async () => {
    const { groupId, ids } = await running();
    await repo.createSubuser({ deploymentId: ids.db, email: OPERATOR.email, role: 'operator', userId: OPERATOR.id, status: 'active' });
    await repo.createSubuser({ deploymentId: ids.web, email: OPERATOR.email, role: 'operator', userId: OPERATOR.id, status: 'active' });
    await request(app(OPERATOR)).post(`/groups/${groupId}/backups`).expect(403);
    const backup = (await request(app()).post(`/groups/${groupId}/backups`).expect(201)).body;
    await request(app()).delete(`/groups/${groupId}/backups/${backup.id}`).expect(204);
    expect(await repo.listBackups(ids.db)).toEqual([]);
    expect(agentBackups.filter((a) => a.startsWith('remove'))).toHaveLength(2);
  });
});

describe("a whole group's schedules (group extras)", () => {
  it('creates, changes, runs now and deletes one, with schedule.manage on every member', async () => {
    const groupId = await makeGroup();
    const db = await addMember(groupId, 'db');
    await repo.createSubuser({ deploymentId: db, email: OPERATOR.email, role: 'operator', userId: OPERATOR.id, status: 'active' });
    await request(app(OPERATOR)).post(`/groups/${groupId}/schedules`).send({ name: 'n', cron: '0 4 * * *', action: 'restart' }).expect(403);
    await request(app()).post(`/groups/${groupId}/schedules`).send({ name: 'n', cron: 'nope', action: 'restart' }).expect(400);
    await request(app()).post(`/groups/${groupId}/schedules`).send({ name: 'n', cron: '0 4 * * *', action: 'update' }).expect(400);
    const made = (await request(app()).post(`/groups/${groupId}/schedules`).send({ name: 'Nightly', cron: '0 4 * * *', action: 'stop', timezone: 'Europe/Brussels' }).expect(201)).body;
    expect(made).toMatchObject({ groupId, action: 'stop', enabled: true, timezone: 'Europe/Brussels' });
    expect((await request(app(OPERATOR)).get(`/groups/${groupId}/schedules`)).body).toHaveLength(1);

    expect((await request(app()).patch(`/groups/${groupId}/schedules/${made.id}`).send({ enabled: false }).expect(200)).body.enabled).toBe(false);
    await request(app()).post(`/groups/${groupId}/schedules/${made.id}/run`).expect(200);
    await settle();
    expect((await repo.getDeployment(db))?.status).toBe('stopped');
    expect((await repo.getGroupSchedule(made.id))?.lastRunAt).toBeTruthy();

    await request(app()).delete(`/groups/${groupId}/schedules/${made.id}`).expect(204);
    expect(await repo.listGroupSchedules(groupId)).toEqual([]);
  });

  it('takes a group backup on a backup schedule', async () => {
    const groupId = await makeGroup();
    await addMember(groupId, 'db');
    const made = (await request(app()).post(`/groups/${groupId}/schedules`).send({ name: 'b', cron: '0 4 * * *', action: 'backup' }).expect(201)).body;
    await request(app()).post(`/groups/${groupId}/schedules/${made.id}/run`).expect(200);
    expect(await repo.listGroupBackups(groupId)).toMatchObject([{ status: 'ready', createdBy: 'schedule' }]);
  });
});

describe("a whole group's history (group extras)", () => {
  it('answers each member and the sum, with server.stats on every member', async () => {
    const groupId = await makeGroup();
    const db = await addMember(groupId, 'db');
    const web = await addMember(groupId, 'web');
    const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 120_000).toISOString();
    await repo.addServerSamples([
      { deploymentId: db, at: minute, cpuPercent: 10, cpuCores: 1, memUsedMb: 100, memLimitMb: 512, rxKb: 60, txKb: 60 },
      { deploymentId: web, at: minute, cpuPercent: 30, cpuCores: 1, memUsedMb: 50, memLimitMb: 512, rxKb: 0, txKb: 0 },
    ]);
    const res = await request(app()).get(`/groups/${groupId}/history?range=1h`).expect(200);
    expect(res.body.total).toMatchObject([{ cpuPercent: 40, memUsedMb: 150 }]);
    expect(res.body.members.map((m: { name: string }) => m.name).sort()).toEqual(['db', 'web']);
    await request(app()).get(`/groups/${groupId}/history?range=2y`).expect(400);
    await request(app(OTHER)).get(`/groups/${groupId}/history`).expect(404);
  });
});
