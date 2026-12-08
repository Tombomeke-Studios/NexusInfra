import { describe, it, expect } from 'vitest';
import { defaultRoutes, matchRoute, prefixMatches, streamsRequestBody } from './routes.js';

const routes = defaultRoutes('http://orchestrator:9200');

describe('prefixMatches', () => {
  it('matches the exact prefix or a deeper path', () => {
    expect(prefixMatches('/nodes', '/nodes')).toBe(true);
    expect(prefixMatches('/nodes/abc', '/nodes')).toBe(true);
  });
  it('does not match a different segment with the same start', () => {
    expect(prefixMatches('/nodesX', '/nodes')).toBe(false);
    expect(prefixMatches('/node', '/nodes')).toBe(false);
  });
});

describe('matchRoute', () => {
  it('routes protected API paths to the orchestrator', () => {
    expect(matchRoute('/deployments', routes)).toEqual({ target: 'http://orchestrator:9200', public: false, prefix: '/deployments' });
    expect(matchRoute('/deployments/d1/logs', routes)).toEqual({ target: 'http://orchestrator:9200', public: false, prefix: '/deployments' });
  });

  it('marks login and config as public', () => {
    expect(matchRoute('/auth/login', routes)?.public).toBe(true);
    expect(matchRoute('/config', routes)?.public).toBe(true);
    // The agent link carries its own credential, checked by the orchestrator (#416).
    expect(matchRoute('/registries/r1/test', routes)).toEqual({ target: 'http://orchestrator:9200', public: false, prefix: '/registries' });
    expect(matchRoute('/groups/g1/start', routes)).toEqual({ target: 'http://orchestrator:9200', public: false, prefix: '/groups' });
    expect(matchRoute('/agent-link', routes)).toEqual({ target: 'http://orchestrator:9200', public: true, prefix: '/agent-link' });
  });

  it('marks billing/monitoring as protected', () => {
    expect(matchRoute('/billing/wallet', routes)?.public).toBe(false);
    expect(matchRoute('/monitoring', routes)?.public).toBe(false);
    expect(matchRoute('/proxy', routes)).toEqual({ target: 'http://orchestrator:9200', public: false, prefix: '/proxy' });
    expect(matchRoute('/roles/support', routes)).toEqual({ target: 'http://orchestrator:9200', public: false, prefix: '/roles' });
  });

  it('returns null for an unknown path', () => {
    expect(matchRoute('/nope', routes)).toBeNull();
  });

  it('prefers the longest matching prefix', () => {
    const custom = [
      { prefix: '/a', target: 'x' },
      { prefix: '/a/b', target: 'y' },
    ];
    expect(matchRoute('/a/b/c', custom)?.target).toBe('y');
  });
});

describe('streamsRequestBody', () => {
  it('streams a folder upload only', () => {
    expect(streamsRequestBody('/deployments/abc/files/archive')).toBe(true);
    expect(streamsRequestBody('/deployments/abc/files/binary')).toBe(false);
    expect(streamsRequestBody('/deployments/abc/files/archive/x')).toBe(false);
    expect(streamsRequestBody('/deployments/a/b/files/archive')).toBe(false);
  });
});
