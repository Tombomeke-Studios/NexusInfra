import { describe, it, expect, vi } from 'vitest';
import { createFleetRunner, fleetRunnerUrl, FleetRunnerError, isFinished } from './fleetRunner.js';

// The wire to NexusFleet's runner (#522), with a fake fetch. The contract is
// NexusFleet's docs/panel-integration.md.

function answer(status: number, body?: unknown): Response {
  return { status, ok: status < 300, json: async () => (body === undefined ? Promise.reject(new Error('no body')) : body) } as Response;
}

function runnerWith(fetchImpl: ReturnType<typeof vi.fn>) {
  return createFleetRunner({ baseUrl: 'http://nexusfleet-runner:9500', token: () => 'internal-secret', fetch: fetchImpl as unknown as typeof fetch });
}

describe('fleetRunnerUrl', () => {
  it('is off when FLEET_RUNNER_URL is unset or blank', () => {
    expect(fleetRunnerUrl({})).toBeNull();
    expect(fleetRunnerUrl({ FLEET_RUNNER_URL: '  ' })).toBeNull();
  });
  it('takes an http(s) URL without its trailing slash', () => {
    expect(fleetRunnerUrl({ FLEET_RUNNER_URL: 'http://nexusfleet-runner:9500/' })).toBe('http://nexusfleet-runner:9500');
    expect(fleetRunnerUrl({ FLEET_RUNNER_URL: 'https://runner.example' })).toBe('https://runner.example');
  });
  it.each(['nexusfleet-runner:9500', 'ftp://runner', 'not a url'])('treats %j as unset', (raw) => {
    expect(fleetRunnerUrl({ FLEET_RUNNER_URL: raw })).toBeNull();
  });
});

describe('the runner client', () => {
  it('sends the internal token as a bearer token on every call', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(answer(200, { publicKey: 'ssh-ed25519 AAAA nexusfleet-runner' }));
    await runnerWith(fetchImpl).sshKey();
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://nexusfleet-runner:9500/ssh-key');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer internal-secret');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('returns the public key', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(answer(200, { publicKey: ' ssh-ed25519 AAAA nexusfleet-runner\n' }));
    expect(await runnerWith(fetchImpl).sshKey()).toEqual({ publicKey: 'ssh-ed25519 AAAA nexusfleet-runner' });
  });

  it('posts a job with its fields and the token, and returns its id', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(answer(202, { id: 'job-1', state: 'queued' }));
    const job = await runnerWith(fetchImpl).startJob({ address: '10.0.0.5', user: 'fleet', port: 22, apiToken: 'nxi_x' });
    expect(job).toEqual({ id: 'job-1', state: 'queued' });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://nexusfleet-runner:9500/jobs');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ address: '10.0.0.5', user: 'fleet', port: 22, apiToken: 'nxi_x' });
  });

  it('carries a refused job’s problems', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(answer(400, { error: 'the host is not valid', problems: ['address: not a host name', 7] }));
    const err = await runnerWith(fetchImpl).startJob({ address: 'x y', user: 'fleet', apiToken: 'nxi_x' }).catch((e) => e);
    expect(err).toBeInstanceOf(FleetRunnerError);
    expect(err).toMatchObject({ status: 400, message: 'the host is not valid', problems: ['address: not a host name'] });
  });

  it('says the internal tokens differ when the runner answers 401', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(answer(401, { error: 'unauthorized' }));
    const err = await runnerWith(fetchImpl).sshKey().catch((e) => e);
    expect(err).toMatchObject({ status: 401 });
    expect(err.message).toMatch(/INTERNAL_API_TOKEN/);
  });

  it('reports a runner it cannot reach with no status', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const err = await runnerWith(fetchImpl).getJob('job-1').catch((e) => e);
    expect(err).toMatchObject({ status: null, message: 'the NexusFleet runner could not be reached' });
  });

  it('says how long it waited when the runner does not answer', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const err = await runnerWith(vi.fn().mockRejectedValue(timeout)).sshKey().catch((e) => e);
    expect(err.message).toMatch(/did not answer within 10 s/);
  });

  it('returns a job as the runner reports it', async () => {
    const job = { id: 'job-1', state: 'running', address: '10.0.0.5', log: ['line'], results: [] };
    const fetchImpl = vi.fn().mockResolvedValue(answer(200, job));
    expect(await runnerWith(fetchImpl).getJob('job-1')).toEqual(job);
    expect(fetchImpl.mock.calls[0][0]).toBe('http://nexusfleet-runner:9500/jobs/job-1');
  });

  it('returns null for a job the runner does not know', async () => {
    expect(await runnerWith(vi.fn().mockResolvedValue(answer(404, { error: 'not found' }))).getJob('gone')).toBeNull();
  });

  it('treats any other answer as an error with its status', async () => {
    const err = await runnerWith(vi.fn().mockResolvedValue(answer(500))).startJob({ address: 'a', user: 'b', apiToken: 'nxi_x' }).catch((e) => e);
    expect(err).toMatchObject({ status: 500 });
  });
});

describe('isFinished', () => {
  it('is true for succeeded and failed only', () => {
    expect(['queued', 'running', 'succeeded', 'failed', undefined].map(isFinished)).toEqual([false, false, true, true, false]);
  });
});
