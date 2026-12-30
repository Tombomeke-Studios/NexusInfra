import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { WebSocket, WebSocketServer } from 'ws';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentCas, agentCaFor, agentCas, configureAgentCas, loadAgentCas, parseAgentCa } from './agentCa.js';
import { LinkRegistry } from './agentLink.js';
import { agentFetch, createApiRouter } from './api.js';
import { InMemoryRepository } from './repository.js';

// A CA per node (#608), against a real https server with a certificate of a private CA.

const openssl = (dir: string, ...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });

function makeCa(dir: string, name: string): string {
  openssl(dir, 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.pem`, '-days', '30', '-subj', `/CN=${name}`, '-addext', 'basicConstraints=critical,CA:TRUE');
  return readFileSync(join(dir, `${name}.pem`), 'utf8');
}

describe('a CA per node', () => {
  let dir: string;
  let ca: string;
  let otherCa: string;
  let leaf: string;
  let server: Server;
  let port: number;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'agent-ca-'));
    ca = makeCa(dir, 'ca');
    otherCa = makeCa(dir, 'other');
    openssl(dir, 'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=agent');
    writeFileSync(join(dir, 'leaf.ext'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\n');
    openssl(dir, 'x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '30', '-out', 'leaf.pem', '-extfile', 'leaf.ext');
    leaf = readFileSync(join(dir, 'leaf.pem'), 'utf8');
    server = createServer({ cert: leaf, key: readFileSync(join(dir, 'leaf.key')) }, (_req, res) => res.end('agent'));
    new WebSocketServer({ server });
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    agentCas.delete('node-a');
    configureAgentCas(async () => []);
  });

  describe('agentFetch', () => {
    const use = (nodeUrl: string, pem: string | null) => {
      configureAgentCas(async () => [{ id: 'node-a', agentUrl: nodeUrl }]);
      if (pem) agentCas.set('node-a', parseAgentCa(pem));
      else agentCas.delete('node-a');
    };

    it('reaches an agent whose certificate is of the CA of its node', async () => {
      use(`https://127.0.0.1:${port}`, ca);
      const res = await agentFetch(`https://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) });
      expect(await res.text()).toBe('agent');
    });

    it('refuses it without that CA, and with another one', async () => {
      use(`https://127.0.0.1:${port}`, null);
      await expect(agentFetch(`https://127.0.0.1:${port}/`)).rejects.toThrow();
      use(`https://127.0.0.1:${port}`, otherCa);
      await expect(agentFetch(`https://127.0.0.1:${port}/`)).rejects.toThrow();
    });

    it('refuses a certificate for another address', async () => {
      use(`https://127.0.0.2:${port}`, ca);
      await expect(agentFetch(`https://127.0.0.2:${port}/`)).rejects.toMatchObject({ cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } });
    });

    it('opens the terminal with the same CA', async () => {
      const opened = (options: object) =>
        new Promise<boolean>((resolve) => {
          const ws = new WebSocket(`wss://127.0.0.1:${port}/`, options);
          ws.on('open', () => (ws.close(), resolve(true)));
          ws.on('error', () => resolve(false));
        });
      expect(await opened({ ca: [ca] })).toBe(true);
      expect(await opened({ ca: [otherCa] })).toBe(false);
    });
  });

  it('trusts the CA for that node only', async () => {
    const cas = new AgentCas();
    cas.set('node-a', parseAgentCa(ca));
    const deps = {
      cas,
      fallback: 'http://node-agent:9100',
      listNodes: async () => [
        { id: 'node-a', agentUrl: 'https://10.0.0.1:9101' },
        { id: 'node-b', agentUrl: 'https://10.0.0.2:9101' },
      ],
    };
    expect(await agentCaFor('https://10.0.0.1:9101/disk', deps)).toHaveLength(1);
    expect(await agentCaFor('https://10.0.0.2:9101/disk', deps)).toBeNull();
    expect(await agentCaFor('https://10.0.0.1:9999/disk', deps)).toBeNull();
    expect(await agentCaFor('http://10.0.0.1:9101/disk', deps)).toBeNull();
  });

  it('leaves out a stored CA that cannot be used', () => {
    const cas = new AgentCas();
    expect(loadAgentCas(cas, [{ id: 'good', pem: ca }, { id: 'bad', pem: 'x' }])).toEqual({ loaded: 1, unusable: ['bad'] });
    expect(cas.get('bad')).toBeUndefined();
  });

  it('refuses what is not one valid CA certificate', () => {
    for (const bad of [undefined, 5, '', 'text', leaf, `${ca}${otherCa}`, `${ca}${readFileSync(join(dir, 'ca.key'), 'utf8')}`]) {
      expect(() => parseAgentCa(bad)).toThrow();
    }
    expect(() => parseAgentCa(ca, Date.now() + 90 * 86_400_000)).toThrow('expired');
  });

  describe('the routes', () => {
    let repo: InMemoryRepository;
    let cas: AgentCas;
    const build = (platformRole: 'admin' | 'user') => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as express.Request & { principal?: unknown }).principal = { id: 'someone', platformRole };
        next();
      });
      app.use(createApiRouter({ repo, links: new LinkRegistry(), agentCas: cas, publish: async () => true, checkQuota: async () => ({ allowed: true, limit: Infinity }), getEntitlements: async () => null, getStanding: async () => null }));
      return app;
    };

    beforeEach(async () => {
      repo = new InMemoryRepository();
      cas = new AgentCas();
      await request(build('admin')).post('/nodes').send({ id: 'node-a', agentUrl: 'https://10.0.0.1:9101' });
    });

    it('stores a CA, shows its fingerprint, and answers the one it replaces', async () => {
      const app = build('admin');
      const first = await request(app).put('/nodes/node-a/agent-ca').send({ certificate: ca });
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ agentCa: parseAgentCa(ca).fingerprint, previous: null });
      expect((await request(app).get('/nodes')).body[0].agentCa).toBe(parseAgentCa(ca).fingerprint);
      expect(await repo.listNodeAgentCas()).toHaveLength(1);

      const second = await request(app).put('/nodes/node-a/agent-ca').send({ certificate: otherCa });
      expect(parseAgentCa(second.body.previous).fingerprint).toBe(parseAgentCa(ca).fingerprint);
    });

    it('forgets it on DELETE and with the node', async () => {
      const app = build('admin');
      await request(app).put('/nodes/node-a/agent-ca').send({ certificate: ca });
      expect((await request(app).delete('/nodes/node-a/agent-ca')).status).toBe(204);
      expect(await repo.listNodeAgentCas()).toEqual([]);
      await request(app).put('/nodes/node-a/agent-ca').send({ certificate: ca });
      await request(app).delete('/nodes/node-a');
      expect(cas.size).toBe(0);
      expect(await repo.listNodeAgentCas()).toEqual([]);
    });

    it('answers 400 for a bad certificate, 404 for an unknown node, 403 for someone who may not manage nodes', async () => {
      expect((await request(build('admin')).put('/nodes/node-a/agent-ca').send({ certificate: leaf })).status).toBe(400);
      expect((await request(build('admin')).put('/nodes/nope/agent-ca').send({ certificate: ca })).status).toBe(404);
      expect((await request(build('user')).put('/nodes/node-a/agent-ca').send({ certificate: ca })).status).toBe(403);
    });
  });
});
