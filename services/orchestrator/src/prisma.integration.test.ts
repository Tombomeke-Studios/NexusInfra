import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { createRequire } from 'module';
import { randomUUID } from 'crypto';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { PrismaClient } from '@prisma/client';
import { PrismaRepository, useWriteAheadLog } from './db.js';
import { PortConflictError } from './portPool.js';
import { ProxyDomainTakenError, ServiceNameTakenError } from './types.js';

// The Prisma repository against a real database (#242). The in-memory repository
// backs every unit test; these are the behaviours only the database can prove —
// the migrations apply from nothing, a unique index refuses a race, a
// conditional update claims a row once, a transaction deletes everything.
//
// Against each database the panel supports (#241): SQLite always, PostgreSQL
// when TEST_POSTGRES_URL names one — which CI's integration job does, with
// REQUIRE_POSTGRES so a lost database fails the job instead of skipping it.

const here = path.dirname(fileURLToPath(import.meta.url));
const serviceDir = path.resolve(here, '..');
const prismaBin = path.join(serviceDir, '..', '..', 'node_modules', '.bin', 'prisma');
const PG_URL = process.env.TEST_POSTGRES_URL;
if (process.env.REQUIRE_POSTGRES && !PG_URL) throw new Error('REQUIRE_POSTGRES is set but TEST_POSTGRES_URL is not');

interface Target {
  name: string;
  /** Migrate a fresh database from nothing, and return a client for it plus how to throw it away. */
  setup(): { client: PrismaClient; teardown(): Promise<void> };
}

const targets: Target[] = [
  {
    name: 'SQLite',
    setup() {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'nexusinfra-prisma-'));
      const url = `file:${path.join(dir, 'test.db')}`;
      // Every migration, in order, from an empty file — what a fresh install does.
      execFileSync(prismaBin, ['migrate', 'deploy'], { cwd: serviceDir, env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
      const client = new PrismaClient({ datasources: { db: { url } } });
      return { client, teardown: async () => { await client.$disconnect(); rmSync(dir, { recursive: true, force: true }); } };
    },
  },
];

if (PG_URL) {
  targets.push({
    name: 'PostgreSQL',
    setup() {
      // A schema of its own per run, so runs never see each other's rows.
      const schema = `it_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const url = `${PG_URL}${PG_URL.includes('?') ? '&' : '?'}schema=${schema}`;
      execFileSync(prismaBin, ['migrate', 'deploy', '--schema', 'prisma/postgres/schema.prisma'], { cwd: serviceDir, env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
      const { PrismaClient: PgClient } = createRequire(import.meta.url)('../generated/postgres/index.js') as { PrismaClient: new (o: unknown) => PrismaClient };
      const client = new PgClient({ datasources: { db: { url } } });
      return {
        client,
        teardown: async () => {
          await client.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
          await client.$disconnect();
        },
      };
    },
  });
}

describe.each(targets)('PrismaRepository against $name (#242, #241)', (target) => {
  let client: PrismaClient;
  let teardown: () => Promise<void>;
  let repo: PrismaRepository;

  beforeAll(() => {
    ({ client, teardown } = target.setup());
    repo = new PrismaRepository(client);
  }, 60_000);

  afterAll(async () => {
    await teardown?.();
  });

  async function server(name: string, extra: Record<string, unknown> = {}) {
    await repo.upsertNode({ id: 'node-a', lastHeartbeat: new Date().toISOString() });
    const config = await repo.createServerConfig({ userId: 'u1', name, dockerImage: 'nginx', ...extra });
    return (await repo.createDeployment(config.id, 'node-a')).id;
  }

  it('round-trips a server with everything added since the first migration', async () => {
    const id = await server('full', { persistPaths: ['/srv', '/etc/app'], ports: { '8080': '80' } });
    await repo.updateDeploymentConfig(id, { backupRetention: { keepLast: 3, keepDays: 7 } });
    const detail = await repo.getDeployment(id);
    expect(detail).toMatchObject({ name: 'full', persistPaths: ['/srv', '/etc/app'], backupRetention: { keepLast: 3, keepDays: 7 }, ports: { '8080': '80' } });
  });

  it('refuses a host port another server holds, with the unique index — the race the unit tests cannot stage', async () => {
    const a = await server('a');
    const b = await server('b');
    await repo.replacePortAllocations(a, 'node-a', [25565]);
    // Both at once, as two concurrent requests would.
    const results = await Promise.allSettled([repo.replacePortAllocations(b, 'node-a', [25565]), repo.replacePortAllocations(b, 'node-a', [25565])]);
    expect(results.every((r) => r.status === 'rejected' && r.reason instanceof PortConflictError)).toBe(true);
    expect((await repo.listPortAllocations({ nodeId: 'node-a' })).filter((p) => p.port === 25565).map((p) => p.deploymentId)).toEqual([a]);
  });

  it('keeps the primary port across a change', async () => {
    const id = await server('primary');
    await repo.replacePortAllocations(id, 'node-a', [30001, 30002]);
    await repo.setPrimaryPort(id, 30002);
    await repo.replacePortAllocations(id, 'node-a', [30002, 30003]);
    expect((await repo.listPortAllocations({ deploymentId: id })).find((p) => p.primary)?.port).toBe(30002);
  });

  it('renames a team and lists only the servers shared with it', async () => {
    const team = await repo.createTeam({ id: randomUUID(), name: 'Before', ownerId: 'u1' });
    const shared = await server('in-team');
    await server('not-in-team');
    const config = await repo.getDeploymentConfig(shared);
    await repo.setServerTeam(config!.id, team.id);

    expect(await repo.renameTeam(team.id, 'After')).toMatchObject({ id: team.id, name: 'After' });
    expect(await repo.renameTeam('no-such-team', 'x')).toBeNull();
    expect(await repo.listTeamServers(team.id)).toEqual([{ id: shared, name: 'in-team', status: expect.any(String), ownerId: 'u1' }]);
  });

  it('lists servers shared with a team for its owner, who holds no membership row', async () => {
    const owner = { id: `owner-${randomUUID()}`, email: `${randomUUID()}@example.com` };
    const team = await repo.createTeam({ id: randomUUID(), name: 'Owned', ownerId: owner.id });
    const shared = await server('owner-sees-this');
    await repo.setServerTeam((await repo.getDeploymentConfig(shared))!.id, team.id);
    await server('owner-does-not-see-this');

    expect((await repo.listDeploymentsForUser(owner)).map((d) => d.id)).toEqual([shared]);
  });

  it('lets exactly one of several drains claim a notification', async () => {
    const channel = await repo.createNotificationChannel({ userId: 'u1', kind: 'webhook', target: 'https://x.test', format: 'json', events: ['server.crashed'], secret: 's', allowPrivate: false, enabled: true });
    const [delivery] = await repo.enqueueDeliveries([{ channelId: channel.id, event: 'server.crashed', payload: '{}' }]);
    const claims = await Promise.all(Array.from({ length: 5 }, () => repo.claimDelivery(delivery.id, 0)));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('keeps a schedule\'s time zone, and reads older ones as UTC', async () => {
    const id = await server('tz');
    const old = await repo.createSchedule({ deploymentId: id, name: 'old', cron: '0 4 * * *', action: 'backup' });
    expect(old.timezone).toBe('UTC');
    const local = await repo.createSchedule({ deploymentId: id, name: 'local', cron: '0 4 * * *', action: 'backup', timezone: 'Europe/Brussels' });
    expect((await repo.getSchedule(local.id))?.timezone).toBe('Europe/Brussels');
    expect((await repo.updateSchedule(local.id, { timezone: 'Asia/Tokyo' }))?.timezone).toBe('Asia/Tokyo');
  });

  it('stores resource history per minute, replaces a minute reported twice, and sweeps by age', async () => {
    const id = await server('charted');
    const at = '2026-12-01T12:00:00.000Z';
    const later = '2026-12-01T12:01:00.000Z';
    const row = { deploymentId: id, cpuPercent: 50, cpuCores: 2, memUsedMb: 1000, memLimitMb: 4000, rxKb: 600, txKb: 60 };
    await repo.addServerSamples([{ ...row, at }, { ...row, at: later }]);
    await repo.addServerSamples([{ ...row, at, cpuPercent: 75 }]);
    const rows = await repo.listServerSamples(id, at);
    expect(rows.map((r) => [r.at, r.cpuPercent])).toEqual([[at, 75], [later, 50]]);

    const node = { nodeId: 'node-a', cpuPercent: 10, cpuCores: 4, ramUsedMb: 1, ramTotalMb: 8, diskUsedGb: null, diskTotalGb: null, gpuPercent: null, gpuMemUsedMb: null, gpuMemTotalMb: null };
    await repo.addNodeSamples([{ ...node, at }, { ...node, at: later }]);
    expect(await repo.deleteSamplesBefore(later)).toBe(2);
    expect((await repo.listNodeSamples('node-a', at)).map((r) => r.at)).toEqual([later]);
    const gpuAt = '2026-12-01T12:02:00.000Z';
    await repo.addNodeSamples([{ ...node, at: gpuAt, gpuPercent: 12.5, gpuMemUsedMb: 379, gpuMemTotalMb: 2048 }]);
    expect((await repo.listNodeSamples('node-a', gpuAt))[0]).toMatchObject({ gpuPercent: 12.5, gpuMemUsedMb: 379, gpuMemTotalMb: 2048 });

    await repo.deleteDeployment(id);
    expect(await repo.listServerSamples(id, at)).toEqual([]);
  });

  it('routes one domain on each entry port once, even when two requests race, and keeps a refused change whole', async () => {
    const a = await server('route-a');
    const b = await server('route-b');
    const base = { domain: 'race.example.com', containerPort: 80, lanOnly: true, createdBy: 'u' };
    const first = await repo.createProxyRoute({ ...base, deploymentId: a, entryPort: 80, protocol: 'http' });
    expect(first).toMatchObject({ entryPort: 80, protocol: 'http' });
    await repo.createProxyRoute({ ...base, deploymentId: a, entryPort: 443, protocol: 'https' });
    // The same domain on another port is another route; on a port it has, it is refused — both at once, as two administrators would.
    expect(await repo.createProxyRoute({ ...base, deploymentId: b, entryPort: 9000, protocol: 'https' })).toMatchObject({ entryPort: 9000, protocol: 'https' });
    const racing = await Promise.allSettled([
      repo.createProxyRoute({ ...base, deploymentId: b, entryPort: 9001, protocol: 'http' }),
      repo.createProxyRoute({ ...base, deploymentId: b, entryPort: 9001, protocol: 'http' }),
    ]);
    expect(racing.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = await repo.createProxyRoute({ ...base, deploymentId: b, entryPort: 443, protocol: 'https' }).catch((err: Error) => err);
    expect(refused).toBeInstanceOf(ProxyDomainTakenError);
    expect((refused as Error).message).toBe('race.example.com is already routed on port 443');
    // Moving onto a port another route has changes nothing at all: not the port, not the rest.
    await expect(repo.updateProxyRoute(first.id, { containerPort: 8080, entryPort: 9000, protocol: 'https' })).rejects.toBeInstanceOf(ProxyDomainTakenError);
    expect((await repo.listProxyRoutes(a)).find((r) => r.id === first.id)).toMatchObject({ containerPort: 80, entryPort: 80 });
    expect(await repo.updateProxyRoute(first.id, { entryPort: 8443, protocol: 'https' })).toMatchObject({ entryPort: 8443, protocol: 'https' });
    // Its domain is free again on the port it left.
    expect(await repo.createProxyRoute({ ...base, deploymentId: b, entryPort: 80, protocol: 'http' })).toMatchObject({ entryPort: 80 });
    // TCP and UDP on one number are two routes.
    await repo.createProxyRoute({ ...base, deploymentId: b, entryPort: 7777, protocol: 'tcp' });
    expect(await repo.createProxyRoute({ ...base, deploymentId: b, entryPort: 7777, protocol: 'udp' })).toMatchObject({ protocol: 'udp' });
  });

  it('keeps a hostname to one member per group, and ungroups the members when the group goes (container groups)', async () => {
    const group = await repo.createGroup({ name: 'stack', userId: 'u1', nodeId: 'node-a' });
    const web = await server('web', { groupId: group.id, serviceName: 'web', startAfter: [{ service: 'db', condition: 'healthy' }], run: { command: ['serve'], healthcheck: { test: ['CMD', 'true'] } } });
    const db = await server('db', { groupId: group.id, serviceName: 'db' });
    const other = await repo.createGroup({ name: 'other', userId: 'u1', nodeId: 'node-a' });
    // The same name in another group is another hostname.
    await server('db-elsewhere', { groupId: other.id, serviceName: 'db' });

    expect(await repo.getDeployment(web)).toMatchObject({ groupId: group.id, serviceName: 'web', startAfter: [{ service: 'db', condition: 'healthy' }], run: { command: ['serve'], healthcheck: { test: ['CMD', 'true'] } } });
    await expect(repo.updateDeploymentConfig(web, { serviceName: 'db' })).rejects.toBeInstanceOf(ServiceNameTakenError);
    await expect(server('db-again', { groupId: group.id, serviceName: 'db' })).rejects.toBeInstanceOf(ServiceNameTakenError);

    await repo.updateDeploymentStatus(db, { health: 'healthy' });
    expect((await repo.getDeployment(db))?.health).toBe('healthy');
    expect((await repo.listDeployments()).find((d) => d.id === db)).toMatchObject({ groupId: group.id, serviceName: 'db', health: 'healthy' });

    await repo.deleteGroup(group.id);
    expect(await repo.getGroup(group.id)).toBeNull();
    expect(await repo.getDeployment(web)).toMatchObject({ groupId: null, serviceName: null, startAfter: [] });
    expect(await repo.getDeployment(db)).toMatchObject({ groupId: null, serviceName: null });
    expect((await repo.listGroups()).map((g) => g.id)).toContain(other.id);
  });

  it("keeps a group's shared variables, backups and schedules, and hands its backups to the servers when it goes (group extras)", async () => {
    const group = await repo.createGroup({ name: 'extras', userId: 'u1', nodeId: 'node-a' });
    const web = await server('extras-web', { groupId: group.id, serviceName: 'web', env: { PORT: '8080' } });
    expect(await repo.setGroupEnv(group.id, { PORT: '80', TZ: 'UTC' }, ['TZ'])).toMatchObject({ env: { PORT: '80', TZ: 'UTC' }, secretEnvKeys: ['TZ'] });
    expect((await repo.getDeploymentConfig(web))?.groupEnv).toEqual({ PORT: '80', TZ: 'UTC' });

    const gb = await repo.createGroupBackup({ groupId: group.id, createdBy: 'u1' });
    expect(gb).toMatchObject({ status: 'running', note: null });
    const part = await repo.createBackup({ deploymentId: web, name: 'p', path: '/data', ref: 'bk_g', sizeBytes: 1, groupBackupId: gb.id });
    expect(part.groupBackupId).toBe(gb.id);
    expect(await repo.updateGroupBackup(gb.id, { status: 'failed', note: 'db: not running' })).toMatchObject({ status: 'failed', note: 'db: not running' });
    expect((await repo.listGroupBackupParts(gb.id)).map((b) => b.id)).toEqual([part.id]);
    expect((await repo.listGroupBackups(group.id)).map((b) => b.id)).toEqual([gb.id]);

    const sched = await repo.createGroupSchedule({ groupId: group.id, name: 'nightly', cron: '0 4 * * *', action: 'restart' });
    expect(await repo.updateGroupSchedule(sched.id, { enabled: false, lastRunAt: new Date(0).toISOString() })).toMatchObject({ enabled: false, lastRunAt: new Date(0).toISOString() });
    expect((await repo.listAllGroupSchedules()).map((s) => s.id)).toContain(sched.id);

    await repo.deleteGroup(group.id);
    expect(await repo.getGroupBackup(gb.id)).toBeNull();
    expect(await repo.getGroupSchedule(sched.id)).toBeNull();
    expect(await repo.getBackup(part.id)).toMatchObject({ groupBackupId: null, deploymentId: web });
    expect((await repo.getDeploymentConfig(web))?.groupEnv).toBeUndefined();
  });

  it('deletes a server and every child row in one go', async () => {
    const id = await server('doomed');
    await repo.appendDeploymentEvent(id, 'created', 'x');
    await repo.createBackup({ deploymentId: id, name: 'b', path: '/data', ref: 'bk_1', sizeBytes: 1 });
    await repo.createSchedule({ deploymentId: id, name: 's', cron: '* * * * *', action: 'backup' });
    await repo.replacePortAllocations(id, 'node-a', [40000]);
    await repo.createProxyRoute({ deploymentId: id, domain: 'doomed.example.com', containerPort: 80, lanOnly: true, entryPort: 80, protocol: 'http', createdBy: 'u' });
    await repo.deleteDeployment(id);
    expect(await client.proxyRoute.count({ where: { domain: 'doomed.example.com' } })).toBe(0);
    expect(await repo.getDeployment(id)).toBeNull();
    expect(await repo.listPortAllocations({ deploymentId: id })).toEqual([]);
    expect(await repo.listBackups(id)).toEqual([]);
  });

  it('clears a stopped server\'s container id (#321) and keeps a node\'s pool through heartbeats (#233)', async () => {
    const id = await server('status');
    await repo.updateDeploymentStatus(id, { status: 'running', containerId: 'c1' });
    await repo.updateDeploymentStatus(id, { status: 'stopped', containerId: null });
    expect((await repo.getDeployment(id))?.containerId).toBeNull();

    await repo.registerNode({ id: 'node-a', portRange: { start: 30000, end: 30100 } });
    await repo.upsertNode({ id: 'node-a', lastHeartbeat: new Date().toISOString(), cpuPercent: 10 });
    const node = (await repo.listNodes()).find((n) => n.id === 'node-a');
    expect([node?.portRangeStart, node?.portRangeEnd]).toEqual([30000, 30100]);
  });
  it('moves an account to another address with its shares, invitations and email channels', async () => {
    const user = await repo.createUser({ id: 'u-move', email: 'move@old.example', displayName: 'm', passwordHash: '!', platformRole: 'user' });
    const a = await server('moving-a');
    const b = await server('moving-b');
    await repo.createSubuser({ deploymentId: a, email: 'move@old.example', role: 'operator', userId: user.id, status: 'active' });
    await repo.createSubuser({ deploymentId: a, email: 'move@new.example', role: 'viewer' });
    await repo.createSubuser({ deploymentId: b, email: 'move@new.example', role: 'viewer' });
    await repo.createNotificationChannel({ userId: user.id, kind: 'email', target: 'move@old.example', format: 'json', events: [], secret: null, allowPrivate: true, enabled: true });

    const moved = await repo.changeUserEmail(user.id, 'move@new.example');
    expect(moved).toMatchObject({ email: 'move@new.example' });
    expect(moved?.emailVerifiedAt).toBeTruthy();
    expect(await repo.getSubuserFor(a, 'move@new.example')).toMatchObject({ userId: user.id, role: 'operator' });
    expect(await repo.getSubuserFor(b, 'move@new.example')).toMatchObject({ userId: user.id, status: 'active' });
    expect((await repo.listNotificationChannels([user.id]))[0].target).toBe('move@new.example');

    await repo.restrictUserWebhooks(user.id);
    expect((await repo.listNotificationChannels([user.id]))[0].allowPrivate).toBe(false);
  });

  it('keeps a stored login, its test result and use, and forgets it on delete', async () => {
    const row = await repo.createCredential({ id: 'cred-1', label: 'GHCR', kinds: ['registry', 'git'], host: 'ghcr.io', username: 'bot', secret: 'sealed-fake', createdBy: 'u1' });
    expect(row).toMatchObject({ kinds: ['registry', 'git'], updatedBy: null, lastTestResult: null, lastUsedAt: null });
    const at = new Date().toISOString();
    const tested = await repo.updateCredential('cred-1', { lastTest: { at, result: 'unauthorized', message: 'refused' } });
    expect(tested).toMatchObject({ lastTestedAt: at, lastTestResult: 'unauthorized', lastTestMessage: 'refused', updatedAt: row.updatedAt });
    const changed = await repo.updateCredential('cred-1', { label: 'GitHub', updatedBy: 'u2' });
    expect(changed).toMatchObject({ label: 'GitHub', updatedBy: 'u2', host: 'ghcr.io' });
    await repo.touchCredential('cred-1', at);
    expect((await repo.getCredential('cred-1'))?.lastUsedAt).toBe(at);
    expect((await repo.listCredentials()).map((c) => c.id)).toContain('cred-1');
    expect(await repo.updateCredential('nope', { label: 'x' })).toBeNull();
    await repo.deleteCredential('cred-1');
    expect(await repo.getCredential('cred-1')).toBeNull();
  });

  it('attaches a login to a server, lists who uses it, and detaches it with the login', async () => {
    await repo.createCredential({ id: 'cred-2', label: 'LAN', kinds: ['registry'], host: 'registry.lan:5000', username: 'u', secret: 'sealed-fake', createdBy: 'u1' });
    const id = await server('private', { dockerImage: 'registry.lan:5000/app:1', registryCredentialId: 'cred-2' });
    expect((await repo.getDeployment(id))?.registryCredentialId).toBe('cred-2');
    expect(await repo.listServersUsingCredential('cred-2')).toEqual([{ deploymentId: id, name: 'private' }]);
    expect(await repo.deleteCredential('cred-2')).toEqual([id]);
    expect((await repo.getDeploymentConfig(id))?.registryCredentialId).toBeNull();
    await repo.updateDeploymentConfig(id, { registryCredentialId: 'cred-x' });
    expect((await repo.getDeploymentConfig(id))?.registryCredentialId).toBe('cred-x');
    await repo.updateDeploymentConfig(id, { name: 'renamed' });
    expect((await repo.getDeploymentConfig(id))?.registryCredentialId).toBe('cred-x');
  });

  it('disables an account and enables it again', async () => {
    await repo.createUser({ id: 'u-off', email: 'off@example.com', displayName: 'off', passwordHash: '!', platformRole: 'user' });
    const at = new Date().toISOString();
    expect((await repo.updateUser('u-off', { disabledAt: at }))?.disabledAt).toBe(at);
    expect((await repo.getUser('u-off'))?.disabledAt).toBe(at);
    expect((await repo.updateUser('u-off', { disabledAt: null }))?.disabledAt).toBeNull();
  });

  it('stores the Servers page box order on the account', async () => {
    await repo.createUser({ id: 'u-ord', email: 'ord@example.com', displayName: 'o', passwordHash: '!', platformRole: 'user' });
    expect((await repo.getUser('u-ord'))?.groupOrder).toBeNull();
    await repo.updateUser('u-ord', { groupOrder: ['g1', 'unassigned'] });
    expect((await repo.getUser('u-ord'))?.groupOrder).toEqual(['g1', 'unassigned']);
  });

  it('deletes an account in one go, handing its servers and teams to an heir', async () => {
    await repo.createUser({ id: 'u-gone', email: 'gone@example.com', displayName: 'g', passwordHash: '!', platformRole: 'user' });
    await repo.createUser({ id: 'u-heir', email: 'heir@example.com', displayName: 'h', passwordHash: '!', platformRole: 'user' });
    const config = await repo.createServerConfig({ userId: 'u-gone', name: 'inherited', dockerImage: 'nginx' });
    const id = (await repo.createDeployment(config.id, 'node-a')).id;
    await repo.createSubuser({ deploymentId: id, email: 'heir@example.com', role: 'viewer', userId: 'u-heir', status: 'active' });
    await repo.createTeam({ id: 't-gone', name: 'crew', ownerId: 'u-gone' });
    await repo.addTeamMember({ teamId: 't-gone', userId: 'u-heir', role: 'viewer' });
    await repo.createSession({ userId: 'u-gone' });
    const channel = await repo.createNotificationChannel({ userId: 'u-gone', kind: 'email', target: 'gone@example.com', format: 'json', events: [], secret: null, allowPrivate: false, enabled: true });
    await repo.enqueueDeliveries([{ channelId: channel.id, event: 'server.crashed', payload: '{}' }]);

    await expect(repo.deleteUser('u-gone', null)).rejects.toThrow(/heir/);
    expect(await repo.getUser('u-gone')).not.toBeNull();

    expect(await repo.deleteUser('u-gone', 'u-heir')).toEqual({ serverIds: [id], teamIds: ['t-gone'] });
    expect(await repo.getUser('u-gone')).toBeNull();
    expect((await repo.getDeploymentConfig(id))?.userId).toBe('u-heir');
    expect(await repo.getSubuserFor(id, 'heir@example.com')).toBeNull();
    expect((await repo.getTeam('t-gone'))?.ownerId).toBe('u-heir');
    expect(await repo.listTeamMembers('t-gone')).toEqual([]);
    expect(await client.notificationDelivery.count({ where: { channelId: channel.id } })).toBe(0);
    expect(await repo.listSessions('u-gone')).toEqual([]);
  });

  it('seeds the built-in roles and deletes a role in one go, moving its accounts', async () => {
    const seeded = await repo.listPlatformRoles();
    expect(seeded.map((r) => r.slug).sort()).toEqual(['admin', 'observer', 'owner', 'user']);
    // 20261207160000 gave every role holding nodes.view the two permissions split off it.
    expect(seeded.find((r) => r.slug === 'observer')?.permissions).toEqual(['servers.all.view', 'nodes.view', 'nodes.stats', 'nodes.network', 'accounts.view', 'system.view', 'notify.nodeEvents']);
    expect(seeded.find((r) => r.slug === 'user')?.permissions).toEqual(['servers.create']);
    expect(seeded.find((r) => r.slug === 'admin')?.permissions).toContain('roles.manage');

    await repo.createPlatformRole({ slug: 'helpdesk', name: 'Helpdesk', permissions: ['accounts.view', 'accounts.manage'] });
    await expect(repo.createPlatformRole({ slug: 'helpdesk', name: 'Twice', permissions: [] })).rejects.toThrow();
    expect(await repo.updatePlatformRole('helpdesk', { name: 'Help desk', permissions: ['accounts.view'] })).toMatchObject({ slug: 'helpdesk', name: 'Help desk', permissions: ['accounts.view'] });
    await repo.createUser({ id: 'u-help', email: 'help@example.com', displayName: 'h', passwordHash: '!', platformRole: 'helpdesk' });

    expect(await repo.deletePlatformRole('helpdesk', 'user')).toEqual({ accountIds: ['u-help'] });
    expect((await repo.getUser('u-help'))?.platformRole).toBe('user');
    expect((await repo.listPlatformRoles()).map((r) => r.slug)).not.toContain('helpdesk');
    expect(await repo.deletePlatformRole('helpdesk', 'user')).toBeNull();
  });

  it('keeps exactly one default role for new accounts, even when two changes race, and never deletes it', async () => {
    const defaults = async () => (await repo.listPlatformRoles()).filter((r) => r.isDefault).map((r) => r.slug);
    expect(await defaults()).toEqual(['user']);
    await repo.createPlatformRole({ slug: 'member', name: 'Member', permissions: ['servers.create'] });
    await repo.createPlatformRole({ slug: 'guest', name: 'Guest', permissions: [] });

    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => repo.setDefaultPlatformRole(i % 2 ? 'member' : 'guest')));
    expect(results).toEqual([true, true, true, true, true, true]);
    expect(await defaults()).toHaveLength(1);
    expect(await repo.setDefaultPlatformRole('nope')).toBe(false);

    expect(await repo.setDefaultPlatformRole('member')).toBe(true);
    expect(await defaults()).toEqual(['member']);
    expect((await repo.updatePlatformRole('member', { name: 'Members' }))?.isDefault).toBe(true);
    await repo.createUser({ id: 'u-member', email: 'member@example.com', displayName: 'm', passwordHash: '!', platformRole: 'member' });
    expect(await repo.deletePlatformRole('member', 'user')).toBe('is-default');
    expect((await repo.getUser('u-member'))?.platformRole).toBe('member');
    expect((await repo.listPlatformRoles()).map((r) => r.slug)).toContain('member');

    // Once another role is the default, it goes like any other.
    expect(await repo.setDefaultPlatformRole('user')).toBe(true);
    expect(await repo.deletePlatformRole('member', 'user')).toEqual({ accountIds: ['u-member'] });
    expect(await defaults()).toEqual(['user']);
  });

  // #344: a reset link is single-use even when it is submitted twice at once,
  // and a newer link supersedes the older one.
  it('spends a password reset exactly once, and only the newest works', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const now = new Date().toISOString();
    await repo.createPasswordReset({ userId: 'u-reset', tokenHash: 'old-hash', expiresAt: future });
    await repo.createPasswordReset({ userId: 'u-reset', tokenHash: 'new-hash', expiresAt: future });
    expect(await repo.consumePasswordReset('old-hash', now)).toBeNull();

    const claims = await Promise.all([1, 2, 3, 4].map(() => repo.consumePasswordReset('new-hash', now)));
    expect(claims.filter((c) => c === 'u-reset')).toHaveLength(1);

    await repo.createPasswordReset({ userId: 'u-reset', tokenHash: 'expired-hash', expiresAt: now });
    expect(await repo.consumePasswordReset('expired-hash', new Date(Date.now() + 1000).toISOString())).toBeNull();
  });
});

// Fewer disk writes: SQLite's rollback journal writes each page twice per commit.
describe('SQLite journal mode', () => {
  it('switches a fresh database to WAL, and the mode stays with the file', async () => {
    const { client, teardown } = targets[0].setup();
    try {
      expect(await useWriteAheadLog(client, 'file:/irrelevant.db')).toBe('wal');
      const [row] = await client.$queryRawUnsafe<{ journal_mode: string }[]>('PRAGMA journal_mode');
      expect(row.journal_mode).toBe('wal');
      // Asked again at the next start: harmless.
      expect(await useWriteAheadLog(client, 'file:/irrelevant.db')).toBe('wal');
    } finally {
      await teardown();
    }
  });
});
