import { describe, it, expect } from 'vitest';
import { linkBaseUrl } from './agentLink.js';
import {
  AgentTokenError,
  AgentTokens,
  agentTokenAad,
  agentTokenFor,
  loadAgentTokens,
  mintAgentToken,
  type AgentTokenNode,
} from './agentToken.js';
import { SecretBox } from './secretBox.js';

const SHARED = 'shared-internal-token';
const FALLBACK = 'http://node-agent:9100';

function node(id: string, agentUrl: string | null, connection: 'direct' | 'outbound' = 'direct'): AgentTokenNode {
  return { id, agentUrl, connection };
}

describe('mintAgentToken', () => {
  it('mints a fresh nxa_ token of 256 random bits every time', () => {
    const a = mintAgentToken();
    const b = mintAgentToken();
    expect(a).toMatch(/^nxa_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });
});

describe('agentTokenFor', () => {
  const nodes = [node('node-a', 'http://10.0.0.1:9100'), node('node-b', 'https://10.0.0.2:9101/'), node('node-c', null, 'outbound')];

  it('sends the shared token while no node has a token of its own (nothing changes for existing setups)', async () => {
    const tokens = new AgentTokens();
    expect(await agentTokenFor('http://10.0.0.1:9100/files/x', { tokens, shared: SHARED, fallback: FALLBACK, listNodes: async () => nodes })).toBe(SHARED);
  });

  it('sends a node its own token, matched by the origin of its agent URL', async () => {
    const tokens = new AgentTokens();
    tokens.set('node-b', 'nxa_b');
    const deps = { tokens, shared: SHARED, fallback: FALLBACK, listNodes: async () => nodes };
    expect(await agentTokenFor('https://10.0.0.2:9101/disk', deps)).toBe('nxa_b');
    // Another node without one keeps the shared token.
    expect(await agentTokenFor('http://10.0.0.1:9100/disk', deps)).toBe(SHARED);
  });

  it('sends an outbound node its own token over its agent link', async () => {
    const tokens = new AgentTokens();
    tokens.set('node-c', 'nxa_c');
    const deps = { tokens, shared: SHARED, fallback: FALLBACK, listNodes: async () => nodes };
    expect(await agentTokenFor(`${linkBaseUrl('node-c')}/disk`, deps)).toBe('nxa_c');
  });

  it('matches a node without an agent URL by the single-node fallback', async () => {
    const tokens = new AgentTokens();
    tokens.set('node-local', 'nxa_local');
    const deps = { tokens, shared: SHARED, fallback: FALLBACK, listNodes: async () => [node('node-local', null)] };
    expect(await agentTokenFor('http://node-agent:9100/ports/in-use', deps)).toBe('nxa_local');
  });

  it('never sends the shared token to an address that a node with its own token answers on', async () => {
    const tokens = new AgentTokens();
    tokens.set('node-a', 'nxa_a');
    const twins = [node('node-a', 'http://10.0.0.1:9100'), node('node-twin', 'http://10.0.0.1:9100')];
    const deps = { tokens, shared: SHARED, fallback: FALLBACK, listNodes: async () => twins };
    await expect(agentTokenFor('http://10.0.0.1:9100/disk', deps)).rejects.toThrow(AgentTokenError);
  });

  it('refuses a node whose token this installation cannot open, rather than falling back', async () => {
    const tokens = new AgentTokens();
    tokens.setUnreadable('node-a');
    const deps = { tokens, shared: SHARED, fallback: FALLBACK, listNodes: async () => nodes };
    await expect(agentTokenFor('http://10.0.0.1:9100/disk', deps)).rejects.toThrow(/cannot be opened/);
  });

  it('forgets a token: the node is back on the shared one', async () => {
    const tokens = new AgentTokens();
    tokens.set('node-a', 'nxa_a');
    tokens.delete('node-a');
    expect(tokens.size).toBe(0);
    expect(await agentTokenFor('http://10.0.0.1:9100/disk', { tokens, shared: SHARED, fallback: FALLBACK, listNodes: async () => nodes })).toBe(SHARED);
  });
});

describe('loadAgentTokens', () => {
  const box = new SecretBox(Buffer.alloc(32, 7));

  it('opens every stored token with the node it was sealed for', () => {
    const tokens = new AgentTokens();
    const result = loadAgentTokens(tokens, box, [{ id: 'node-a', sealed: box.seal('nxa_a', agentTokenAad('node-a')) }]);
    expect(result).toEqual({ loaded: 1, unreadable: [], rewrap: [] });
    expect(tokens.get('node-a')).toBe('nxa_a');
  });

  it('marks a token sealed for another node, or with another key, as unreadable — never as no token', () => {
    const tokens = new AgentTokens();
    const result = loadAgentTokens(tokens, box, [{ id: 'node-a', sealed: box.seal('nxa_b', agentTokenAad('node-b')) }]);
    expect(result.unreadable).toEqual(['node-a']);
    expect(tokens.has('node-a')).toBe(true);
    expect(tokens.get('node-a')).toBeNull();
  });

  it('without a secrets key, every stored token is unreadable', () => {
    const tokens = new AgentTokens();
    const result = loadAgentTokens(tokens, null, [{ id: 'node-a', sealed: 'whatever' }]);
    expect(result.unreadable).toEqual(['node-a']);
  });

  it('names the tokens still sealed with the previous key, sealed again with the current one', () => {
    const old = Buffer.alloc(32, 1);
    const rotated = new SecretBox(Buffer.alloc(32, 2), [old]);
    const sealed = new SecretBox(old).seal('nxa_a', agentTokenAad('node-a'));
    const tokens = new AgentTokens();
    const result = loadAgentTokens(tokens, rotated, [{ id: 'node-a', sealed }]);
    expect(result.rewrap).toHaveLength(1);
    expect(result.rewrap[0].id).toBe('node-a');
    expect(rotated.needsRewrap(result.rewrap[0].sealed)).toBe(false);
    expect(rotated.open(result.rewrap[0].sealed, agentTokenAad('node-a'))).toBe('nxa_a');
  });
});
