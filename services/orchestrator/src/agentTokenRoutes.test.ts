import { beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { InMemoryRepository } from './repository.js';
import { createApiRouter } from './api.js';
import { LinkRegistry } from './agentLink.js';
import { AgentTokens, agentTokenAad } from './agentToken.js';
import { SecretBox } from './secretBox.js';
import type { Principal } from './auth.js';

// A token per node for the orchestrator's calls to its agent (#582): minted once,
// stored sealed, forgotten with the node, and never shown again.

const ADMIN = { id: 'user-root', platformRole: 'admin' as const };
const USER = { id: 'user-plain', platformRole: 'user' as const };

function buildApp(repo: InMemoryRepository, tokens: AgentTokens, box: SecretBox | null, principal: Principal = ADMIN) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { principal?: unknown }).principal = principal;
    next();
  });
  app.use(
    createApiRouter({
      repo,
      links: new LinkRegistry(),
      agentTokens: tokens,
      agentTokenBox: box,
      publish: async () => true,
      checkQuota: async () => ({ allowed: true, limit: Infinity }),
      getEntitlements: async () => null,
      getStanding: async () => null,
    })
  );
  return app;
}

describe('node agent tokens', () => {
  let repo: InMemoryRepository;
  let tokens: AgentTokens;
  let box: SecretBox;
  let app: express.Express;

  beforeEach(async () => {
    repo = new InMemoryRepository();
    tokens = new AgentTokens();
    box = new SecretBox(Buffer.alloc(32, 9));
    app = buildApp(repo, tokens, box);
    await request(app).post('/nodes').send({ id: 'node-a', agentUrl: 'https://10.0.0.1:9101' });
  });

  it('mints a token once, stores it only sealed for that node, and starts sending it at once', async () => {
    const res = await request(app).post('/nodes/node-a/agent-token');
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.token).toMatch(/^nxa_/);

    const stored = await repo.listNodeAgentTokens();
    expect(stored).toHaveLength(1);
    expect(stored[0].sealed).not.toContain(res.body.token);
    expect(box.open(stored[0].sealed, agentTokenAad('node-a'))).toBe(res.body.token);
    expect(tokens.get('node-a')).toBe(res.body.token);
  });

  it('rotates: minting again replaces the token', async () => {
    const first = (await request(app).post('/nodes/node-a/agent-token')).body.token;
    const second = (await request(app).post('/nodes/node-a/agent-token')).body.token;
    expect(second).not.toBe(first);
    expect(tokens.get('node-a')).toBe(second);
    expect(await repo.listNodeAgentTokens()).toHaveLength(1);
  });

  it('says in the node list whether a node has its own token, to those who see how nodes are reached', async () => {
    let nodes = (await request(app).get('/nodes')).body;
    expect(nodes[0].agentToken).toBe(false);
    await request(app).post('/nodes/node-a/agent-token');
    nodes = (await request(app).get('/nodes')).body;
    expect(nodes[0].agentToken).toBe(true);
    expect(JSON.stringify(nodes)).not.toContain('nxa_');

    const member = (await request(buildApp(repo, tokens, box, USER)).get('/nodes')).body;
    expect(member[0]).not.toHaveProperty('agentToken');
  });

  it('forgets a token on request: the node is back on the shared token', async () => {
    await request(app).post('/nodes/node-a/agent-token');
    const res = await request(app).delete('/nodes/node-a/agent-token');
    expect(res.status).toBe(204);
    expect(tokens.has('node-a')).toBe(false);
    expect(await repo.listNodeAgentTokens()).toEqual([]);
  });

  it('forgets the token with the node, so a node registered again under that id has none', async () => {
    await request(app).post('/nodes/node-a/agent-token');
    expect((await request(app).delete('/nodes/node-a')).status).toBe(204);
    expect(tokens.has('node-a')).toBe(false);
    expect(await repo.listNodeAgentTokens()).toEqual([]);
  });

  it('answers 404 for a node that does not exist', async () => {
    expect((await request(app).post('/nodes/nope/agent-token')).status).toBe(404);
    expect((await request(app).delete('/nodes/nope/agent-token')).status).toBe(404);
  });

  it('answers 503 without SECRETS_KEY: a token it cannot keep is never handed out', async () => {
    const off = buildApp(repo, tokens, null);
    const res = await request(off).post('/nodes/node-a/agent-token');
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/SECRETS_KEY/);
    expect(tokens.has('node-a')).toBe(false);
  });

  it('is for those who manage nodes only', async () => {
    const plain = buildApp(repo, tokens, box, USER);
    expect((await request(plain).post('/nodes/node-a/agent-token')).status).toBe(403);
    expect((await request(plain).delete('/nodes/node-a/agent-token')).status).toBe(403);
  });
});

describe('agentFetch with node agent tokens', () => {
  it('sends a node its own token on the wire, and the shared token to a node without one', async () => {
    const { createServer } = await import('node:http');
    const { INTERNAL_TOKEN_HEADER, getInternalToken } = await import('shared');
    const { agentFetch } = await import('./api.js');
    const { agentTokens, configureAgentTokens } = await import('./agentToken.js');
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(String(req.headers[INTERNAL_TOKEN_HEADER]));
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      configureAgentTokens(async () => [
        { id: 'own', agentUrl: `http://127.0.0.1:${port}`, connection: 'direct' },
        { id: 'plain', agentUrl: `http://localhost:${port}`, connection: 'direct' },
      ]);
      agentTokens.set('own', 'nxa_own-token');
      await agentFetch(`http://127.0.0.1:${port}/disk`);
      await agentFetch(`http://localhost:${port}/disk`);
      expect(seen).toEqual(['nxa_own-token', getInternalToken()]);
    } finally {
      agentTokens.delete('own');
      configureAgentTokens(async () => []);
      server.close();
    }
  });
});
