import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { InMemoryRepository } from './repository.js';
import { createFleetInstallRouter, INSTALL_TOKEN_TTL_MS, installTokenTtlMs, MAX_INSTALL_BATCH, parseInstallInput, RUNNER_JOB_LIMIT_MS } from './fleetInstall.js';
import { FleetRunnerError, type FleetJob, type FleetRunner } from './fleetRunner.js';
import { authenticateApiToken } from './auth.js';

// Installing a node from the panel through NexusFleet (#522): the routes, with a
// fake runner. The runner's own wire is tested in fleetRunner.test.ts.

type Principal = { id: string; platformRole: 'owner' | 'admin' | 'user'; tokenId?: string; scopes?: Array<'write' | 'admin'> };
const ADMIN: Principal = { id: 'user-root', platformRole: 'admin' };
const MEMBER: Principal = { id: 'user-member', platformRole: 'user' };

function fakeRunner() {
  const jobs = new Map<string, FleetJob>();
  const started: Array<Record<string, unknown>> = [];
  const runner: FleetRunner & { jobs: typeof jobs; started: typeof started } = {
    jobs,
    started,
    sshKey: vi.fn(async () => ({ publicKey: 'ssh-ed25519 AAAA nexusfleet-runner' })),
    startJob: vi.fn(async (input) => {
      started.push({ ...input });
      const id = `job-${started.length}`;
      jobs.set(id, { id, state: 'queued', address: input.address, log: [], results: [] });
      return { id, state: 'queued' as const };
    }),
    getJob: vi.fn(async (id: string) => jobs.get(id) ?? null),
  };
  return runner;
}

function appFor(repo: InMemoryRepository, runner: FleetRunner | null, principal: Principal = ADMIN, now?: () => number) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { principal?: unknown; userId?: string }).principal = principal;
    (req as express.Request & { userId?: string }).userId = principal.id;
    next();
  });
  app.use(createFleetInstallRouter({ repo, runner, now }));
  return app;
}

describe('parseInstallInput', () => {
  it('takes the fields, trimmed, and leaves out what was not given', () => {
    expect(parseInstallInput({ address: ' 10.0.0.5 ', user: 'fleet', port: '2222', name: 'node-a', location: ' rack 1 ' })).toEqual({
      input: { address: '10.0.0.5', user: 'fleet', port: 2222, name: 'node-a', location: 'rack 1' },
    });
    expect(parseInstallInput({ address: 'host.example', user: 'root', port: '' })).toEqual({ input: { address: 'host.example', user: 'root' } });
  });

  it('reports every problem at once', () => {
    const result = parseInstallInput({ address: '-oProxyCommand=x', user: '-x', port: 70000, name: 'Node A', location: 'a\nb' });
    expect('problems' in result && result.problems.map((p) => p.split(':')[0])).toEqual(['address', 'user', 'port', 'name', 'location']);
  });

  it('requires an address and a user', () => {
    const result = parseInstallInput({});
    expect('problems' in result && result.problems).toHaveLength(2);
  });

  it('passes the passwords of a fresh machine on as typed, untrimmed (NexusFleet K24)', () => {
    expect(parseInstallInput({ address: '10.0.0.5', user: 'tom', password: ' pass word ', sudoPassword: 'sudo-pass' })).toEqual({
      input: { address: '10.0.0.5', user: 'tom', password: ' pass word ', sudoPassword: 'sudo-pass' },
    });
    expect(parseInstallInput({ address: '10.0.0.5', user: 'tom', password: '' })).toEqual({ input: { address: '10.0.0.5', user: 'tom' } });
  });

  it('refuses a password that is not one line, without echoing it', () => {
    const result = parseInstallInput({ address: '10.0.0.5', user: 'tom', password: 'secret\nline', sudoPassword: 7 });
    expect('problems' in result && result.problems.map((p) => p.split(':')[0])).toEqual(['password', 'sudoPassword']);
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('refuses a sudo password without the login password', () => {
    const result = parseInstallInput({ address: '10.0.0.5', user: 'tom', sudoPassword: 'sudo-pass' });
    expect('problems' in result && result.problems).toEqual(['sudoPassword: only together with password (the login password of the user)']);
  });
});

describe('the NexusFleet install routes', () => {
  let repo: InMemoryRepository;
  let runner: ReturnType<typeof fakeRunner>;

  beforeEach(async () => {
    repo = new InMemoryRepository();
    await repo.createUser({ id: ADMIN.id, email: 'root@example.com', displayName: 'root', passwordHash: '!', platformRole: 'admin' });
    runner = fakeRunner();
  });

  it('answers 404 on every route when no runner is configured', async () => {
    const app = appFor(repo, null);
    expect((await request(app).get('/nodes/install/ssh-key')).status).toBe(404);
    expect((await request(app).post('/nodes/install').send({ address: '10.0.0.5', user: 'fleet' })).status).toBe(404);
    expect((await request(app).get('/nodes/install/job-1')).status).toBe(404);
  });

  it('is for platform administrators only', async () => {
    const app = appFor(repo, runner, MEMBER);
    expect((await request(app).get('/nodes/install/ssh-key')).status).toBe(403);
    expect((await request(app).post('/nodes/install').send({ address: '10.0.0.5', user: 'fleet' })).status).toBe(403);
    expect((await request(app).get('/nodes/install/job-1')).status).toBe(403);
    expect(runner.startJob).not.toHaveBeenCalled();
  });

  it('passes the runner’s public key on, never cached', async () => {
    const res = await request(appFor(repo, runner)).get('/nodes/install/ssh-key');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ publicKey: 'ssh-ed25519 AAAA nexusfleet-runner' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('starts a job with a 20-minute write+admin token for the caller, and never returns it', async () => {
    // The real clock: the token is checked for real below, expiry included.
    const now = Date.now();
    const res = await request(appFor(repo, runner, ADMIN, () => now)).post('/nodes/install').send({ address: '10.0.0.5', user: 'fleet', port: 22, name: 'node-a', location: 'rack 1' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ jobId: 'job-1' });
    expect(JSON.stringify(res.body)).not.toContain('nxi_');

    const sent = runner.started[0];
    expect(sent).toMatchObject({ address: '10.0.0.5', user: 'fleet', port: 22, name: 'node-a', location: 'rack 1' });
    expect(String(sent.apiToken)).toMatch(/^nxi_/);

    const [token] = await repo.listApiTokens(ADMIN.id);
    expect(token.scopes).toBe('write admin');
    expect(token.expiresAt).toBe(new Date(now + INSTALL_TOKEN_TTL_MS).toISOString());
    // The token the runner got is a working one, for this administrator.
    expect(await authenticateApiToken(repo, String(sent.apiToken))).toMatchObject({ id: ADMIN.id, scopes: ['write', 'admin'] });
  });

  it('hands the passwords of a fresh machine to the runner, and never answers with them', async () => {
    const res = await request(appFor(repo, runner)).post('/nodes/install').send({ address: '10.0.0.5', user: 'tom', password: 'login-fake', sudoPassword: 'sudo-fake' });
    expect(res.status).toBe(202);
    expect(JSON.stringify(res.body)).not.toMatch(/login-fake|sudo-fake/);
    expect(runner.started[0]).toMatchObject({ address: '10.0.0.5', user: 'tom', password: 'login-fake', sudoPassword: 'sudo-fake' });
  });

  it('refuses an API token as the caller: it would mint a token', async () => {
    const res = await request(appFor(repo, runner, { ...ADMIN, tokenId: 't1', scopes: ['write', 'admin'] })).post('/nodes/install').send({ address: '10.0.0.5', user: 'fleet' });
    expect(res.status).toBe(403);
    expect(runner.startJob).not.toHaveBeenCalled();
  });

  it('answers 400 with the problems of a bad form, before minting anything', async () => {
    const res = await request(appFor(repo, runner)).post('/nodes/install').send({ address: '', user: 'fleet' });
    expect(res.status).toBe(400);
    expect(res.body.problems).toHaveLength(1);
    expect(await repo.listApiTokens(ADMIN.id)).toEqual([]);
  });

  it('passes the runner’s field problems on as a 400, and drops the token', async () => {
    runner.startJob = vi.fn(async () => {
      throw new FleetRunnerError('the host is not valid', 400, ['address: not reachable as written']);
    });
    const res = await request(appFor(repo, runner)).post('/nodes/install').send({ address: '10.0.0.5', user: 'fleet' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'the host is not valid', problems: ['address: not reachable as written'] });
    expect(await repo.listApiTokens(ADMIN.id)).toEqual([]);
  });

  it('answers 502 when the runner cannot be reached, and drops the token', async () => {
    runner.startJob = vi.fn(async () => {
      throw new FleetRunnerError('the NexusFleet runner could not be reached', null);
    });
    const res = await request(appFor(repo, runner)).post('/nodes/install').send({ address: '10.0.0.5', user: 'fleet' });
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('the NexusFleet runner could not be reached');
    expect(await repo.listApiTokens(ADMIN.id)).toEqual([]);
  });

  it('passes a running job through and keeps its token', async () => {
    const app = appFor(repo, runner);
    await request(app).post('/nodes/install').send({ address: '10.0.0.5', user: 'fleet' });
    runner.jobs.set('job-1', { id: 'job-1', state: 'running', address: '10.0.0.5', log: ['preflight ok'], results: [] });

    const res = await request(app).get('/nodes/install/job-1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'job-1', state: 'running', log: ['preflight ok'] });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(await repo.listApiTokens(ADMIN.id)).toHaveLength(1);
  });

  it.each(['succeeded', 'failed'] as const)('revokes the token once the job has %s', async (state) => {
    const app = appFor(repo, runner);
    await request(app).post('/nodes/install').send({ address: '10.0.0.5', user: 'fleet' });
    runner.jobs.set('job-1', { id: 'job-1', state, address: '10.0.0.5', error: state === 'failed' ? 'SSH refused. Fix: add the key' : null });
    const deleteSpy = vi.spyOn(repo, 'deleteApiToken');

    const first = await request(app).get('/nodes/install/job-1');
    expect(first.body.state).toBe(state);
    expect(await repo.listApiTokens(ADMIN.id)).toEqual([]);
    // Once: a second look does not revoke again.
    await request(app).get('/nodes/install/job-1');
    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });

  it('never shows a token even if the runner sent one back', async () => {
    const app = appFor(repo, runner);
    runner.jobs.set('job-9', { id: 'job-9', state: 'running', apiToken: 'nxi_leak' });
    const res = await request(app).get('/nodes/install/job-9');
    expect(res.body).not.toHaveProperty('apiToken');
  });

  it('answers 404 for a job the runner forgot, and revokes its token', async () => {
    const app = appFor(repo, runner);
    await request(app).post('/nodes/install').send({ address: '10.0.0.5', user: 'fleet' });
    runner.jobs.clear();
    const res = await request(app).get('/nodes/install/job-1');
    expect(res.status).toBe(404);
    expect(await repo.listApiTokens(ADMIN.id)).toEqual([]);
  });

  it('refuses a job id that is not one before asking the runner', async () => {
    const res = await request(appFor(repo, runner)).get('/nodes/install/a.b');
    expect(res.status).toBe(404);
    expect(runner.getJob).not.toHaveBeenCalled();
  });

  it('answers 502 when the runner fails while reporting', async () => {
    runner.getJob = vi.fn(async () => {
      throw new FleetRunnerError('the NexusFleet runner refused the panel: INTERNAL_API_TOKEN must be the same for both', 401);
    });
    const res = await request(appFor(repo, runner)).get('/nodes/install/job-1');
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/INTERNAL_API_TOKEN/);
  });

  it('drops the tokens of jobs nobody followed once they have expired', async () => {
    let now = Date.parse('2026-12-05T12:00:00Z');
    const app = appFor(repo, runner, ADMIN, () => now);
    await request(app).post('/nodes/install').send({ address: '10.0.0.5', user: 'fleet' });
    now += INSTALL_TOKEN_TTL_MS;
    await request(app).post('/nodes/install').send({ address: '10.0.0.6', user: 'fleet' });
    const tokens = await repo.listApiTokens(ADMIN.id);
    expect(tokens.map((t) => t.name)).toEqual(['NexusFleet install 10.0.0.6']);
  });
});

// Several machines at once, and tokens that outlive the runner's queue (#579).
describe('installing several machines', () => {
  let repo: InMemoryRepository;
  let runner: ReturnType<typeof fakeRunner>;

  beforeEach(async () => {
    repo = new InMemoryRepository();
    await repo.createUser({ id: ADMIN.id, email: 'root@example.com', displayName: 'root', passwordHash: '!', platformRole: 'admin' });
    runner = fakeRunner();
  });

  it('gives a job queued behind others a token that lasts their wait too', async () => {
    expect(installTokenTtlMs(0)).toBe(INSTALL_TOKEN_TTL_MS);
    expect(installTokenTtlMs(2)).toBe(INSTALL_TOKEN_TTL_MS + 2 * RUNNER_JOB_LIMIT_MS);
    // Never unbounded, whatever the panel thinks is ahead.
    expect(installTokenTtlMs(500)).toBe(INSTALL_TOKEN_TTL_MS + MAX_INSTALL_BATCH * RUNNER_JOB_LIMIT_MS);
  });

  it('starts one job per machine, in order, with the shared fields and a token each', async () => {
    const now = Date.now();
    const res = await request(appFor(repo, runner, ADMIN, () => now))
      .post('/nodes/install/batch')
      .send({ machines: [{ address: '10.0.0.5' }, { address: '10.0.0.6', user: 'pi', name: 'node-b' }], user: 'tom', port: 22, location: 'lab', password: 'fresh-fake' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ jobs: [{ address: '10.0.0.5', jobId: 'job-1' }, { address: '10.0.0.6', jobId: 'job-2' }] });
    expect(JSON.stringify(res.body)).not.toContain('fresh-fake');
    expect(runner.started.map(({ apiToken: _t, ...rest }) => rest)).toEqual([
      { address: '10.0.0.5', user: 'tom', port: 22, location: 'lab', password: 'fresh-fake' },
      { address: '10.0.0.6', user: 'pi', port: 22, name: 'node-b', location: 'lab', password: 'fresh-fake' },
    ]);
    const tokens = await repo.listApiTokens(ADMIN.id);
    expect(tokens.map((t) => t.expiresAt).sort()).toEqual([
      new Date(now + installTokenTtlMs(0)).toISOString(),
      new Date(now + installTokenTtlMs(1)).toISOString(),
    ]);
  });

  it('checks the whole list before starting anything, naming the machine of each problem', async () => {
    const res = await request(appFor(repo, runner))
      .post('/nodes/install/batch')
      .send({ machines: [{ address: '10.0.0.5', name: 'node-a' }, { address: '-oProxy' }, { address: '10.0.0.5' }, { address: '10.0.0.7', name: 'node-a' }], user: 'tom' });
    expect(res.status).toBe(400);
    expect(res.body.problems).toEqual([
      expect.stringMatching(/^machine 2 \(-oProxy\): address/),
      'machine 3 (10.0.0.5): this address is in the list twice',
      'machine 4 (10.0.0.7): another machine already has the name node-a',
    ]);
    expect(runner.startJob).not.toHaveBeenCalled();
    expect(await repo.listApiTokens(ADMIN.id)).toEqual([]);
  });

  it('refuses an empty list and one longer than the limit', async () => {
    const app = appFor(repo, runner);
    expect((await request(app).post('/nodes/install/batch').send({ machines: [], user: 'tom' })).status).toBe(400);
    const many = Array.from({ length: MAX_INSTALL_BATCH + 1 }, (_, i) => ({ address: `10.0.1.${i + 1}` }));
    const res = await request(app).post('/nodes/install/batch').send({ machines: many, user: 'tom' });
    expect(res.body.problems).toEqual([`machines: at most ${MAX_INSTALL_BATCH} at once`]);
  });

  it('reports a machine the runner refuses on its own line, and still starts the rest', async () => {
    runner.startJob = vi.fn(async (input) => {
      if (input.address === '10.0.0.6') throw new FleetRunnerError('the host is refused', 400, ['address: not in the inventory']);
      runner.started.push({ ...input });
      return { id: `job-${runner.started.length}`, state: 'queued' as const };
    });
    const res = await request(appFor(repo, runner))
      .post('/nodes/install/batch')
      .send({ machines: [{ address: '10.0.0.5' }, { address: '10.0.0.6' }, { address: '10.0.0.7' }], user: 'tom' });
    expect(res.status).toBe(202);
    expect(res.body.jobs).toEqual([
      { address: '10.0.0.5', jobId: 'job-1' },
      { address: '10.0.0.6', error: 'the host is refused', problems: ['address: not in the inventory'] },
      { address: '10.0.0.7', jobId: 'job-2' },
    ]);
    // The refused machine's token went with it.
    expect(await repo.listApiTokens(ADMIN.id)).toHaveLength(2);
  });

  it('stops at an unreachable runner and answers 502 when nothing started', async () => {
    runner.startJob = vi.fn(async () => {
      throw new FleetRunnerError('the NexusFleet runner could not be reached', null);
    });
    const res = await request(appFor(repo, runner))
      .post('/nodes/install/batch')
      .send({ machines: [{ address: '10.0.0.5' }, { address: '10.0.0.6' }], user: 'tom' });
    expect(res.status).toBe(502);
    expect(res.body.jobs).toEqual([{ address: '10.0.0.5', error: 'the NexusFleet runner could not be reached' }]);
    expect(runner.startJob).toHaveBeenCalledTimes(1);
    expect(await repo.listApiTokens(ADMIN.id)).toEqual([]);
  });

  it('is for signed-in platform administrators only, like one machine', async () => {
    expect((await request(appFor(repo, runner, MEMBER)).post('/nodes/install/batch').send({ machines: [{ address: '10.0.0.5' }], user: 'tom' })).status).toBe(403);
    const viaToken = appFor(repo, runner, { ...ADMIN, tokenId: 'tok-1', scopes: ['write', 'admin'] });
    expect((await request(viaToken).post('/nodes/install/batch').send({ machines: [{ address: '10.0.0.5' }], user: 'tom' })).status).toBe(403);
    expect((await request(appFor(repo, null)).post('/nodes/install/batch').send({ machines: [{ address: '10.0.0.5' }], user: 'tom' })).status).toBe(404);
    expect(runner.startJob).not.toHaveBeenCalled();
  });
});
