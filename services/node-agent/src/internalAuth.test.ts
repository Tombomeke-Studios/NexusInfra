import { describe, it, expect } from 'vitest';
import type { IncomingMessage } from 'http';
import express from 'express';
import request from 'supertest';
import { INTERNAL_TOKEN_HEADER } from 'shared';
import { agentAcceptedTokens, agentTokenProblem, requireInternalToken, upgradeAuthorized } from './internalAuth.js';

const TOKEN = 'a-real-secret';

// Mirrors index.ts: /health is mounted before the guard, everything else after.
function app() {
  const a = express();
  a.get('/health', (_req, res) => res.json({ status: 'healthy' }));
  a.use(requireInternalToken(TOKEN));
  a.post('/exec/:id', (_req, res) => res.json({ ok: true }));
  return a;
}

describe('requireInternalToken', () => {
  it('rejects a request with no token', async () => {
    const res = await request(app()).post('/exec/abc');
    expect(res.status).toBe(401);
  });

  it('rejects a request with the wrong token', async () => {
    const res = await request(app()).post('/exec/abc').set(INTERNAL_TOKEN_HEADER, 'guess');
    expect(res.status).toBe(401);
  });

  it('allows a request with the correct token', async () => {
    const res = await request(app()).post('/exec/abc').set(INTERNAL_TOKEN_HEADER, TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('leaves /health open so probes still work', async () => {
    const res = await request(app()).get('/health');
    expect(res.status).toBe(200);
  });
});

describe('upgradeAuthorized (WebSocket handshake)', () => {
  const reqWith = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;

  it('rejects an upgrade without the token', () => {
    expect(upgradeAuthorized(reqWith({}), TOKEN)).toBe(false);
  });

  it('rejects an upgrade with the wrong token', () => {
    expect(upgradeAuthorized(reqWith({ [INTERNAL_TOKEN_HEADER]: 'guess' }), TOKEN)).toBe(false);
  });

  it('accepts an upgrade carrying the correct token', () => {
    expect(upgradeAuthorized(reqWith({ [INTERNAL_TOKEN_HEADER]: TOKEN }), TOKEN)).toBe(true);
  });
});

describe('during a token rotation', () => {
  function rotating() {
    const a = express();
    a.use(requireInternalToken(['new-secret', 'old-secret']));
    a.post('/exec/:id', (_req, res) => res.json({ ok: true }));
    return a;
  }

  it('accepts both the new and the previous token', async () => {
    for (const token of ['new-secret', 'old-secret']) {
      const res = await request(rotating()).post('/exec/abc').set(INTERNAL_TOKEN_HEADER, token);
      expect(res.status).toBe(200);
    }
  });

  it('still rejects anything else', async () => {
    const res = await request(rotating()).post('/exec/abc').set(INTERNAL_TOKEN_HEADER, 'older-secret');
    expect(res.status).toBe(401);
  });

  it('applies to a WebSocket upgrade too', () => {
    const req = (token: string) => ({ headers: { [INTERNAL_TOKEN_HEADER]: token } }) as unknown as IncomingMessage;
    expect(upgradeAuthorized(req('old-secret'), ['new-secret', 'old-secret'])).toBe(true);
    expect(upgradeAuthorized(req('older-secret'), ['new-secret', 'old-secret'])).toBe(false);
  });
});

describe('agentAcceptedTokens (#582)', () => {
  const env = (vars: Record<string, string>) => ({ INTERNAL_API_TOKEN: 'shared-token', ...vars });

  it('accepts the shared token (and a previous one mid-rotation) when the node has no token of its own', () => {
    expect(agentAcceptedTokens(env({}))).toEqual(['shared-token']);
    expect(agentAcceptedTokens(env({ INTERNAL_API_TOKEN_PREVIOUS: 'old-shared' }))).toEqual(['shared-token', 'old-shared']);
  });

  it('accepts only its own token once AGENT_TOKEN is set — the shared one no longer opens this agent', () => {
    const own = `nxa_${'x'.repeat(43)}`;
    expect(agentAcceptedTokens(env({ AGENT_TOKEN: own, INTERNAL_API_TOKEN_PREVIOUS: 'old-shared' }))).toEqual([own]);
    const a = express();
    a.use(requireInternalToken(agentAcceptedTokens(env({ AGENT_TOKEN: own }))));
    a.get('/disk', (_req, res) => res.json({ ok: true }));
    return Promise.all([
      request(a).get('/disk').set(INTERNAL_TOKEN_HEADER, 'shared-token').expect(401),
      request(a).get('/disk').set(INTERNAL_TOKEN_HEADER, own).expect(200),
    ]);
  });

  it('refuses a short AGENT_TOKEN, and says nothing about an unset or well-formed one', () => {
    expect(agentTokenProblem(env({ AGENT_TOKEN: 'zq9' }))).toMatch(/AGENT_TOKEN/);
    expect(agentTokenProblem(env({ AGENT_TOKEN: 'zq9' }))).not.toContain('zq9');
    expect(agentTokenProblem(env({}))).toBeNull();
    expect(agentTokenProblem(env({ AGENT_TOKEN: `nxa_${'x'.repeat(43)}` }))).toBeNull();
  });
});
