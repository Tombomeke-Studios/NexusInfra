import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { InMemoryRepository } from './repository.js';
import { createApiRouter } from './api.js';
import {
  DEFAULT_LAN_RANGES,
  MAX_LAN_RANGES,
  createProxyRouter,
  createProxySync,
  parseDomain,
  parseLanRanges,
  parseRouteInput,
  proxyStateFor,
} from './proxyRoutes.js';
import type { NodeRecord, ProxyRouteRecord } from './types.js';

describe('parseDomain', () => {
  it.each([
    ['shop.example.com', 'shop.example.com'],
    ['  Shop.Example.COM. ', 'shop.example.com'],
    ['xn--bcher-kva.example', 'xn--bcher-kva.example'],
    ['nas.lan', 'nas.lan'],
  ])('takes %j as %s', (raw, domain) => {
    expect(parseDomain(raw)).toEqual({ domain });
  });

  it.each([
    ['nothing', ''],
    ['not a string', 42],
    ['one label', 'localhost'],
    ['a wildcard', '*.example.com'],
    ['an IPv4 address', '192.168.0.10'],
    ['an IPv6 address', '::1'],
    ['non-ASCII (lookalike names)', 'bücher.example'],
    ['a backtick', 'a`b.example.com'],
    ['an underscore', 'a_b.example.com'],
    ['a space', 'a b.example.com'],
    ['a label over 63 characters', `${'a'.repeat(64)}.com`],
    ['a numeric top label', 'example.123'],
  ])('refuses %s', (_why, raw) => {
    expect(parseDomain(raw)).toHaveProperty('error');
  });
});

describe('parseLanRanges', () => {
  it('takes ranges and single addresses, trimmed and once each', () => {
    expect(parseLanRanges([' 10.0.0.0/8', '10.0.0.0/8', '192.168.1.20', 'fd00::/8'])).toEqual({ ranges: ['10.0.0.0/8', '192.168.1.20', 'fd00::/8'] });
  });
  it('takes null as back to the private ranges', () => {
    expect(parseLanRanges(null)).toEqual({ ranges: null });
  });
  it.each([
    ['an empty list', []],
    ['not a list', '10.0.0.0/8'],
    ['a word', ['lan']],
    ['a bad prefix', ['10.0.0.0/40']],
    ['too many', Array.from({ length: MAX_LAN_RANGES + 1 }, (_, i) => `10.0.${i}.0/24`)],
  ])('refuses %s', (_why, raw) => {
    expect(parseLanRanges(raw)).toHaveProperty('error');
  });
});

describe('parseRouteInput', () => {
  it('is LAN only unless said otherwise', () => {
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 80 })).toEqual({ domain: 'a.example.com', containerPort: 80, lanOnly: true });
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: '8080', lanOnly: false })).toEqual({ domain: 'a.example.com', containerPort: 8080, lanOnly: false });
  });
  it.each([
    [{ domain: 'a.example.com' }],
    [{ domain: 'a.example.com', containerPort: 0 }],
    [{ domain: 'a.example.com', containerPort: 70000 }],
    [{ domain: 'a.example.com', containerPort: '80/udp' }],
    [{ domain: 'a.example.com', containerPort: 80, lanOnly: 'yes' }],
    [{ domain: 'nope', containerPort: 80 }],
  ])('refuses %j', (body) => {
    expect(parseRouteInput(body)).toHaveProperty('error');
  });
});

const node = (over: Partial<NodeRecord> = {}): NodeRecord => ({
  id: 'node-a',
  name: 'node-a',
  location: null,
  ipAddress: null,
  agentUrl: 'http://agent-a:9100',
  lastHeartbeat: new Date().toISOString(),
  cpuPercent: null,
  cpuCores: null,
  ramUsedMb: null,
  ramTotalMb: null,
  diskUsedGb: null,
  diskTotalGb: null,
  maintenance: false,
  portRangeStart: null,
  portRangeEnd: null,
  connection: 'direct',
  proxyEnabled: true,
  proxyLanRanges: null,
  ...over,
});

const routeRecord = (over: Partial<ProxyRouteRecord>): ProxyRouteRecord => ({
  id: 'r1',
  deploymentId: 'dep-1',
  domain: 'a.example.com',
  containerPort: 80,
  lanOnly: true,
  createdBy: 'admin',
  createdAt: new Date().toISOString(),
  ...over,
});

describe('proxyStateFor', () => {
  const deployments = [
    { id: 'dep-1', nodeId: 'node-a' },
    { id: 'dep-2', nodeId: 'node-b' },
  ];
  const routes = [routeRecord({}), routeRecord({ id: 'r2', deploymentId: 'dep-2', domain: 'b.example.com' })];

  it('hands a node only the routes of servers placed on it', () => {
    const state = proxyStateFor(node(), routes, deployments);
    expect(state.routes).toEqual([{ domain: 'a.example.com', deploymentId: 'dep-1', containerPort: 80, lanOnly: true }]);
  });

  it('uses the private ranges unless the node has its own', () => {
    expect(proxyStateFor(node(), routes, deployments).lanRanges).toEqual(DEFAULT_LAN_RANGES);
    expect(proxyStateFor(node({ proxyLanRanges: ['10.1.0.0/16'] }), routes, deployments).lanRanges).toEqual(['10.1.0.0/16']);
  });

  it('hands a node whose proxy is off no routes', () => {
    expect(proxyStateFor(node({ proxyEnabled: false }), routes, deployments)).toMatchObject({ enabled: false, routes: [] });
  });

  it('never sends the route id, who made it or when', () => {
    expect(Object.keys(proxyStateFor(node(), routes, deployments).routes[0]).sort()).toEqual(['containerPort', 'deploymentId', 'domain', 'lanOnly']);
  });
});

// ── The routes, against the real deployment router and an in-memory repository ──

const ADMIN = { id: 'user-admin', email: 'admin@example.com', platformRole: 'admin' as const };
const OWNER = { id: 'user-owner', email: 'owner@example.com', platformRole: 'user' as const };
const OUTSIDER = { id: 'user-outsider', email: 'outsider@example.com', platformRole: 'user' as const };

interface AgentCall {
  url: string;
  method: string;
  body: unknown;
}

describe('proxy routes', () => {
  let repo: InMemoryRepository;
  let calls: AgentCall[];
  let agentAnswer: { status: number; body: unknown };
  let deploymentId: string;

  const fakeAgentFetch = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(agentAnswer.body), { status: agentAnswer.status, headers: { 'content-type': 'application/json' } });
  };

  const appFor = (principal: { id: string; platformRole: 'owner' | 'admin' | 'user' }) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as express.Request & { principal?: unknown }).principal = principal;
      (req as express.Request & { userId?: string }).userId = principal.id;
      next();
    });
    const sync = createProxySync({ repo, agentUrlFor: async (id) => `http://agent-${id}:9100`, agentFetch: fakeAgentFetch });
    app.use(
      createApiRouter({
        repo,
        checkQuota: async () => ({ allowed: true, limit: Infinity }),
        getEntitlements: async () => null,
        publish: async () => true,
        purgeDeploymentData: async () => undefined,
        onServerDeleted: (nodeId) => void sync.syncNode(nodeId),
      })
    );
    app.use(createProxyRouter({ repo, sync }));
    return app;
  };

  beforeEach(async () => {
    repo = new InMemoryRepository();
    calls = [];
    agentAnswer = { status: 200, body: { running: true, ports: { http: 80, https: 443 }, routes: 1 } };
    for (const u of [ADMIN, OWNER, OUTSIDER]) {
      await repo.createUser({ id: u.id, email: u.email, displayName: u.id, passwordHash: '!', platformRole: u.platformRole });
    }
    await repo.upsertNode({ id: 'node-a', name: 'node-a', lastHeartbeat: new Date().toISOString(), cpuPercent: 5, ramUsedMb: 500, ramTotalMb: 8000 });
    deploymentId = (await request(appFor(OWNER)).post('/deployments').send({ name: 'site', dockerImage: 'nginx' })).body.id;
    await repo.updateDeploymentStatus(deploymentId, { status: 'running', containerId: 'c1', nodeId: 'node-a' });
    calls = [];
  });

  const addRoute = (body: Record<string, unknown> = { domain: 'shop.example.com', containerPort: 80 }) =>
    request(appFor(ADMIN)).post(`/deployments/${deploymentId}/routes`).send(body);
  const proxyCalls = () => calls.filter((c) => c.method === 'PUT');

  describe('who may', () => {
    it('lets the server\'s own owner see none of it — domains are administrators\' for now', async () => {
      expect((await request(appFor(OWNER)).get(`/deployments/${deploymentId}/routes`)).status).toBe(403);
      expect((await request(appFor(OWNER)).post(`/deployments/${deploymentId}/routes`).send({ domain: 'x.example.com', containerPort: 80 })).status).toBe(403);
      expect((await request(appFor(OWNER)).get('/nodes/node-a/proxy')).status).toBe(403);
      expect((await request(appFor(OWNER)).patch('/nodes/node-a/proxy').send({ enabled: true })).status).toBe(403);
    });

    it('answers 404 to someone without access to the server, as every server route does', async () => {
      expect((await request(appFor(OUTSIDER)).get(`/deployments/${deploymentId}/routes`)).status).toBe(404);
    });
  });

  describe('node settings', () => {
    it('switches the proxy on and hands the node its picture', async () => {
      const res = await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ enabled: true });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ enabled: true, lanRangesAreDefault: true, sync: { ok: true } });
      expect(proxyCalls()).toEqual([{ url: 'http://agent-node-a:9100/proxy', method: 'PUT', body: { enabled: true, lanRanges: DEFAULT_LAN_RANGES, routes: [] } }]);
    });

    it('tells the node when it is switched off, so its Traefik goes', async () => {
      await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ enabled: true });
      await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ enabled: false });
      expect(proxyCalls().at(-1)?.body).toMatchObject({ enabled: false, routes: [] });
    });

    it('leaves a node whose proxy was never on alone', async () => {
      await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ lanRanges: ['10.0.0.0/8'] });
      expect(proxyCalls()).toHaveLength(0);
    });

    it('stores the node\'s own LAN ranges and resets them with null', async () => {
      const set = await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ enabled: true, lanRanges: ['10.0.0.0/8'] });
      expect(set.body).toMatchObject({ lanRanges: ['10.0.0.0/8'], lanRangesAreDefault: false });
      expect(proxyCalls().at(-1)?.body).toMatchObject({ lanRanges: ['10.0.0.0/8'] });
      const reset = await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ lanRanges: null });
      expect(reset.body).toMatchObject({ lanRanges: DEFAULT_LAN_RANGES, lanRangesAreDefault: true });
    });

    it('refuses bad settings and changes nothing', async () => {
      expect((await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ enabled: 'yes' })).status).toBe(400);
      expect((await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ lanRanges: ['everyone'] })).status).toBe(400);
      expect((await repo.listNodes())[0]).toMatchObject({ proxyEnabled: false, proxyLanRanges: null });
    });

    it('says what the node answered when it cannot comply, and keeps the setting', async () => {
      agentAnswer = { status: 409, body: { error: 'another program on this machine holds one of the proxy\'s ports' } };
      const res = await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ enabled: true });
      expect(res.body.sync).toEqual({ ok: false, error: 'another program on this machine holds one of the proxy\'s ports' });
      expect(res.body.enabled).toBe(true);
    });

    it('names an agent too old to have a proxy', async () => {
      agentAnswer = { status: 404, body: {} };
      const res = await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ enabled: true });
      expect(res.body.sync.error).toMatch(/too old/);
    });

    it('shows the settings, the routes on the node with their server, and the agent\'s view', async () => {
      await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ enabled: true });
      await addRoute();
      const res = await request(appFor(ADMIN)).get('/nodes/node-a/proxy');
      expect(res.body).toMatchObject({ enabled: true, routes: [{ domain: 'shop.example.com', serverName: 'site' }], agent: { reachable: true } });
    });

    it('answers 404 for a node that does not exist', async () => {
      expect((await request(appFor(ADMIN)).get('/nodes/nope/proxy')).status).toBe(404);
      expect((await request(appFor(ADMIN)).patch('/nodes/nope/proxy').send({ enabled: true })).status).toBe(404);
    });
  });

  describe('a server\'s routes', () => {
    beforeEach(async () => {
      await request(appFor(ADMIN)).patch('/nodes/node-a/proxy').send({ enabled: true });
      calls = [];
    });

    it('adds a route, records who made it, and hands the node its routes', async () => {
      const res = await addRoute({ domain: 'Shop.Example.com', containerPort: 80, lanOnly: false });
      expect(res.status).toBe(201);
      expect(res.body.route).toMatchObject({ domain: 'shop.example.com', containerPort: 80, lanOnly: false, createdBy: ADMIN.id });
      expect(res.body.sync).toMatchObject({ ok: true });
      expect(proxyCalls().at(-1)?.body).toMatchObject({ routes: [{ domain: 'shop.example.com', deploymentId, containerPort: 80, lanOnly: false }] });
      const events = (await repo.getDeployment(deploymentId))!.events;
      expect(events.some((e) => e.message.includes('shop.example.com'))).toBe(true);
    });

    it('lists a server\'s routes with its node', async () => {
      await addRoute();
      const res = await request(appFor(ADMIN)).get(`/deployments/${deploymentId}/routes`);
      expect(res.body).toMatchObject({ routes: [{ domain: 'shop.example.com', lanOnly: true }], node: { id: 'node-a', proxyEnabled: true } });
    });

    it('refuses a domain already routed anywhere, whatever its case', async () => {
      await addRoute();
      const res = await addRoute({ domain: 'SHOP.example.com', containerPort: 8080 });
      expect(res.status).toBe(409);
      expect(await repo.listProxyRoutes()).toHaveLength(1);
    });

    it('refuses a bad route without storing it', async () => {
      expect((await addRoute({ domain: 'shop.example.com`) || Host(`evil.com', containerPort: 80 })).status).toBe(400);
      expect(await repo.listProxyRoutes()).toHaveLength(0);
    });

    it('stores a route even when the node cannot be told, and says so', async () => {
      agentAnswer = { status: 502, body: { error: 'daemon gone' } };
      const res = await addRoute();
      expect(res.status).toBe(201);
      expect(res.body.sync).toEqual({ ok: false, error: 'daemon gone' });
    });

    it('removes a route and hands the node what is left', async () => {
      const id = (await addRoute()).body.route.id;
      const res = await request(appFor(ADMIN)).delete(`/deployments/${deploymentId}/routes/${id}`);
      expect(res.status).toBe(200);
      expect(await repo.listProxyRoutes()).toHaveLength(0);
      expect(proxyCalls().at(-1)?.body).toMatchObject({ routes: [] });
    });

    it('will not remove another server\'s route through this one', async () => {
      const id = (await addRoute()).body.route.id;
      const other = (await request(appFor(ADMIN)).post('/deployments').send({ name: 'other', dockerImage: 'nginx' })).body.id;
      expect((await request(appFor(ADMIN)).delete(`/deployments/${other}/routes/${id}`)).status).toBe(404);
      expect(await repo.listProxyRoutes()).toHaveLength(1);
    });

    it('drops a deleted server\'s routes and tells its node', async () => {
      await addRoute();
      calls = [];
      expect((await request(appFor(OWNER)).delete(`/deployments/${deploymentId}`)).status).toBe(204);
      expect(await repo.listProxyRoutes()).toHaveLength(0);
      await new Promise((r) => setTimeout(r, 0));
      expect(proxyCalls().at(-1)?.body).toMatchObject({ routes: [] });
    });

    it('keeps a route for a server that is not placed yet, and tells no node', async () => {
      await repo.updateDeploymentStatus(deploymentId, { status: 'pending', containerId: null, nodeId: null });
      const res = await addRoute();
      expect(res.status).toBe(201);
      expect(res.body.sync).toEqual({ ok: true, skipped: true });
    });
  });

  describe('syncAll', () => {
    it('hands every node with its proxy on its picture, and only those', async () => {
      await repo.upsertNode({ id: 'node-b', name: 'node-b', lastHeartbeat: new Date().toISOString(), cpuPercent: 5, ramUsedMb: 500, ramTotalMb: 8000 });
      await repo.registerNode({ id: 'node-a', proxyEnabled: true });
      const sync = createProxySync({ repo, agentUrlFor: async (id) => `http://agent-${id}:9100`, agentFetch: fakeAgentFetch });
      await sync.syncAll();
      expect(proxyCalls().map((c) => c.url)).toEqual(['http://agent-node-a:9100/proxy']);
    });
  });
});
