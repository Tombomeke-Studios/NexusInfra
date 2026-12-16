import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createSystemRouter, featureChecklist, networkFeature, privateNetworkCounts, probeHealth, proxyFeature, systemReport, versionProblem, type ComponentReport, type SystemDeps } from './systemReport.js';
import { InMemoryRepository } from './repository.js';
import type { NodeRecord } from './types.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const row = (over: Partial<ComponentReport>): ComponentReport => ({ service: 's', label: 'S', reachable: true, version: '0.5.0', edition: 'hosted', ...over });
const byId = (items: ReturnType<typeof featureChecklist>) => Object.fromEntries(items.map((i) => [i.id, i]));

describe('featureChecklist (#447)', () => {
  it('warns about insecure defaults on a bare installation', () => {
    const f = byId(featureChecklist({}, false));
    expect(f['jwt-secret'].state).toBe('warning');
    expect(f['internal-token'].state).toBe('warning');
    expect(f.mail.state).toBe('off');
    expect(f['password-reset'].summary).toContain('SMTP_URL and PANEL_URL');
    // Community has no billing rows.
    expect(f['qr-topup']).toBeUndefined();
  });

  it('says which half is missing for a feature that needs two settings', () => {
    expect(byId(featureChecklist({ SMTP_URL: 'smtp://mail' }, false))['password-reset'].summary).toMatch(/needs PANEL_URL\./);
  });

  it('turns rows on as their variables are set', () => {
    const f = byId(
      featureChecklist({ JWT_SECRET: 'x'.repeat(40), INTERNAL_API_TOKEN: 'y'.repeat(40), SMTP_URL: 'smtp://m', PANEL_URL: 'https://p', SFTP_PORT: '2022', SFTP_PUBLIC_PORT: '22', METRICS_TOKEN: 't' }, false),
    );
    for (const id of ['jwt-secret', 'internal-token', 'mail', 'password-reset', 'sftp', 'metrics-token']) expect(f[id].state).toBe('on');
    expect(f.sftp.summary).toContain('port 22');
  });

  it('says how long a device may skip the two-factor code, or that it never does', () => {
    expect(byId(featureChecklist({}, false))['remember-device']).toMatchObject({ state: 'on', variables: ['TOTP_REMEMBER_DAYS'] });
    expect(byId(featureChecklist({}, false))['remember-device'].summary).toContain('7 days');
    expect(byId(featureChecklist({ TOTP_REMEMBER_DAYS: '1' }, false))['remember-device'].summary).toContain('1 day ');
    expect(byId(featureChecklist({ TOTP_REMEMBER_DAYS: '0' }, false))['remember-device'].state).toBe('off');
    expect(byId(featureChecklist({ TOTP_REMEMBER_DAYS: '30' }, false))['remember-device'].state).toBe('warning');
  });

  it('adds the hosted rows: QR needs a valid payee, test tools are a warning', () => {
    const f = byId(featureChecklist({ FINVAULT_MERCHANT_NAME: 'NexusInfra', FINVAULT_MERCHANT_IBAN: 'not an iban', BILLING_TEST_TOOLS: 'true' }, true));
    expect(f['qr-topup'].state).toBe('off');
    expect(f['finvault-key'].state).toBe('warning');
    expect(f['billing-test-tools'].state).toBe('warning');
    expect(byId(featureChecklist({ FINVAULT_MERCHANT_NAME: 'NexusInfra', FINVAULT_MERCHANT_IBAN: 'BE89 3770 0771 9941' }, true))['qr-topup'].state).toBe('on');
  });

  it('says whether nodes can be installed through NexusFleet (#522)', () => {
    expect(byId(featureChecklist({}, false))['fleet-install'].state).toBe('off');
    const on = byId(featureChecklist({ FLEET_RUNNER_URL: 'http://nexusfleet-runner:9500' }, false))['fleet-install'];
    expect(on.state).toBe('on');
    expect(on.variables).toEqual(['FLEET_RUNNER_URL']);
  });

  it('says whether nodes can be given agent tokens of their own, in both editions (#582)', () => {
    const key = 'ab'.repeat(32);
    expect(byId(featureChecklist({}, false))['agent-tokens']).toMatchObject({ state: 'off', variables: ['SECRETS_KEY'] });
    expect(byId(featureChecklist({ SECRETS_KEY: key }, false))['agent-tokens'].state).toBe('on');
    expect(byId(featureChecklist({ SECRETS_KEY: key }, true))['agent-tokens'].state).toBe('on');
  });

  it('says whether registry logins can be stored, in community only', () => {
    const key = 'ab'.repeat(32);
    expect(byId(featureChecklist({}, false)).registries).toMatchObject({ state: 'warning', variables: ['SECRETS_KEY', 'SECRETS_KEY_PREVIOUS'] });
    expect(byId(featureChecklist({}, false)).registries.summary).toMatch(/SECRETS_KEY is not set/);
    expect(byId(featureChecklist({ SECRETS_KEY: 'short' }, false)).registries.summary).toMatch(/not a 32-byte key/);
    expect(byId(featureChecklist({ SECRETS_KEY: key }, false)).registries.state).toBe('on');
    expect(byId(featureChecklist({ SECRETS_KEY: key, SECRETS_KEY_PREVIOUS: 'cd'.repeat(32) }, false)).registries).toMatchObject({ state: 'warning', summary: expect.stringMatching(/mid-rotation/) });
    expect(byId(featureChecklist({ SECRETS_KEY: key }, true)).registries).toBeUndefined();
    expect(JSON.stringify(featureChecklist({ SECRETS_KEY: key }, false))).not.toContain(key);
  });

  it('names variables, never their values', () => {
    const secret = 'super-secret-value-123';
    const text = JSON.stringify(featureChecklist({ JWT_SECRET: secret, INTERNAL_API_TOKEN: secret, SMTP_URL: `smtp://u:${secret}@m`, METRICS_TOKEN: secret, FINVAULT_MESSAGE_KEY: secret }, true));
    expect(text).not.toContain(secret);
  });
});

describe('versionProblem', () => {
  it('is quiet when every part that answered agrees, or is a dev build', () => {
    expect(versionProblem([row({}), row({ label: 'B' }), row({ label: 'C', reachable: false, version: null }), row({ label: 'D', version: '0.0.0-dev' })])).toBeNull();
  });

  it('names who runs what when they disagree', () => {
    const problem = versionProblem([row({ label: 'Orchestrator' }), row({ label: 'Node agent · one', version: '0.4.1' })]);
    expect(problem).toContain('Orchestrator on 0.5.0');
    expect(problem).toContain('Node agent · one on 0.4.1');
  });
});

describe('probeHealth', () => {
  const base = { service: 'control-room', label: 'Control Room' };
  it('reads version and edition', async () => {
    expect(await probeHealth(base, async () => json({ version: '0.5.0', edition: 'hosted' }))).toMatchObject({ reachable: true, version: '0.5.0', edition: 'hosted' });
  });
  it('turns an error status, a refusal and a silence into a row', async () => {
    expect(await probeHealth(base, async () => json({}, 401))).toMatchObject({ reachable: false, problem: 'answered 401' });
    expect(await probeHealth(base, async () => { throw new Error('ECONNREFUSED'); })).toMatchObject({ reachable: false, problem: 'could not be reached' });
    const silent = (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    expect(await probeHealth(base, silent, 20)).toMatchObject({ reachable: false, problem: expect.stringContaining('no answer') });
  });
});

const node = (id: string, name: string) => ({ id, name }) as NodeRecord;

function deps(over: Partial<SystemDeps> = {}): SystemDeps {
  return {
    self: { version: '0.5.0', edition: 'hosted' },
    env: {},
    hosted: true,
    listNodes: async () => [node('n1', 'alpha'), node('n2', 'beta')],
    agentUrlFor: async (id) => `http://agent-${id}`,
    agentFetch: async (url) => (url.includes('n2') ? json({ version: '0.4.1', edition: 'hosted' }) : json({ version: '0.5.0', edition: 'hosted' })),
    bridgeFetch: async () => json({ version: '0.5.0', edition: 'hosted' }),
    controlRoomUrl: 'http://control-room',
    fetch: (async () => { throw new Error('down'); }) as unknown as typeof fetch,
    ...over,
  };
}

describe('systemReport', () => {
  it('reports every part, a dead one included, and the version split', async () => {
    const report = await systemReport(deps());
    expect(report.components.map((c) => [c.label, c.reachable])).toEqual([
      ['Orchestrator', true],
      ['Control Room', false],
      ['Billing Bridge', true],
      ['Node agent · alpha', true],
      ['Node agent · beta', true],
    ]);
    expect(report.versionProblem).toContain('Node agent · beta on 0.4.1');
  });

  it('does not ask for a billing bridge in the community edition', async () => {
    const report = await systemReport(deps({ hosted: false }));
    expect(report.components.some((c) => c.service === 'billing-bridge')).toBe(false);
  });
});

describe('GET /admin/system', () => {
  const appAs = (platformRole: 'user' | 'admin') =>
    express()
      .use((req, _res, next) => {
        (req as express.Request & { principal?: unknown }).principal = { id: 'u1', platformRole };
        next();
      })
      .use(createSystemRouter(deps()));

  it('is for platform administrators only', async () => {
    expect((await request(appAs('user')).get('/admin/system')).status).toBe(403);
    const res = await request(appAs('admin')).get('/admin/system');
    expect(res.status).toBe(200);
    expect(res.body.features.length).toBeGreaterThan(5);
  });
});

describe('proxyFeature', () => {
  it('names the entry nodes and the internal ones', () => {
    const row = proxyFeature([{ name: 'box', proxyRole: 'entry' }, { name: 'gpu', proxyRole: 'internal' }, { name: 'nas', proxyRole: 'off' }]);
    expect(row).toMatchObject({ id: 'reverse-proxy', state: 'on' });
    expect(row.summary).toMatch(/through box, and reach servers on gpu too\./);
    expect(row.variables).toContain('PROXY_FORWARD_PORT');
  });
  it('is off, and says why, when no node is an entry node', () => {
    expect(proxyFeature([{ name: 'gpu', proxyRole: 'internal' }])).toMatchObject({ state: 'off', summary: expect.stringMatching(/no node is an entry node/) });
  });
  it('is off, and says where to switch it on, when no node runs one', () => {
    const row = proxyFeature([{ name: 'box', proxyRole: 'off' }]);
    expect(row.state).toBe('off');
    expect(row.summary).toMatch(/entry node on the Proxy tab/);
  });
});

describe('private networks (container groups)', () => {
  it("counts a node's groups, servers with databases and servers with domains", async () => {
    const repo = new InMemoryRepository();
    await repo.upsertNode({ id: 'n1', name: 'box', lastHeartbeat: new Date().toISOString() });
    await repo.upsertNode({ id: 'n2', name: 'nas', lastHeartbeat: new Date().toISOString() });
    await repo.createGroup({ name: 'g', userId: 'u', nodeId: 'n1' });
    const config = await repo.createServerConfig({ userId: 'u', name: 's', dockerImage: 'img' });
    const d = await repo.createDeployment(config.id, 'n1');
    await repo.createDatabase({ deploymentId: d.id, engine: 'mysql', name: 'db', username: 'u', password: 'p', host: 'db', port: 3306, lanHost: null, lanPort: null, containerId: 'c' });
    await repo.createProxyRoute({ deploymentId: d.id, domain: 'a.example.com', containerPort: 80, lanOnly: true, entryPort: 80, protocol: 'http', createdBy: 'u' });
    expect(await privateNetworkCounts(repo)).toEqual([
      { node: 'box', networks: 3 },
      { node: 'nas', networks: 0 },
    ]);
  });

  it("warns once a node nears Docker's default address pools", () => {
    expect(networkFeature([{ node: 'box', networks: 3 }])).toMatchObject({ state: 'on', summary: expect.stringContaining('3 (box)') });
    const row = networkFeature([{ node: 'box', networks: 21 }, { node: 'nas', networks: 2 }]);
    expect(row.state).toBe('warning');
    expect(row.summary).toMatch(/^box has 21 — Docker's default address pools/);
    expect(networkFeature([]).state).toBe('on');
  });
});
