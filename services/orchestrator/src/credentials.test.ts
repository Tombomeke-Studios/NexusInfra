import { describe, it, expect } from 'vitest';
import { credentialAad, credentialFits, normalizeRegistryHost, parseCredentialInput, pickableCredential, publicCredential, registryHostOf, registryRepoOf } from './credentials.js';
import type { CredentialRecord } from './types.js';

const row = (over: Partial<CredentialRecord> = {}): CredentialRecord => ({
  id: 'c1',
  label: 'GHCR',
  kinds: ['registry'],
  host: 'ghcr.io',
  username: 'bot',
  secret: 'sealed-fake-secret',
  createdBy: 'u1',
  updatedBy: null,
  createdAt: '2026-12-08T10:00:00.000Z',
  updatedAt: '2026-12-08T10:00:00.000Z',
  lastTestedAt: null,
  lastTestResult: null,
  lastTestMessage: null,
  lastUsedAt: null,
  ...over,
});

describe('normalizeRegistryHost', () => {
  it('keeps a host and port, lower case, without scheme or path', () => {
    expect(normalizeRegistryHost('GHCR.io')).toBe('ghcr.io');
    expect(normalizeRegistryHost('https://registry.example.com:5000/v2/')).toBe('registry.example.com:5000');
    expect(normalizeRegistryHost('192.168.0.10:5000')).toBe('192.168.0.10:5000');
    expect(normalizeRegistryHost('localhost:5000')).toBe('localhost:5000');
  });

  it('calls every name of Docker Hub docker.io', () => {
    for (const alias of ['docker.io', 'index.docker.io', 'registry-1.docker.io', 'https://registry.hub.docker.com', 'hub.docker.com']) {
      expect(normalizeRegistryHost(alias)).toBe('docker.io');
    }
  });

  it('refuses what is not a host', () => {
    for (const bad of ['', 'not a host', 'ghcr.io:99999', '-bad.example', 'a_b.example', 42, null]) expect(normalizeRegistryHost(bad)).toBeNull();
  });
});

describe('parseCredentialInput', () => {
  it('needs a host, a username and a secret to add; the label defaults to the host', () => {
    const ok = parseCredentialInput({ host: 'ghcr.io', username: ' bot ', secret: ' fake-token ' }, false);
    expect(ok).toEqual({ ok: true, input: { label: 'ghcr.io', kinds: ['registry'], host: 'ghcr.io', username: 'bot', secret: 'fake-token' } });
    expect(parseCredentialInput({ host: 'ghcr.io', username: 'bot' }, false)).toMatchObject({ ok: false, error: expect.stringMatching(/secret/) });
    expect(parseCredentialInput({ host: 'ghcr.io', secret: 'x' }, false)).toMatchObject({ ok: false, error: expect.stringMatching(/username/) });
    expect(parseCredentialInput({ username: 'bot', secret: 'x' }, false)).toMatchObject({ ok: false, error: expect.stringMatching(/host/) });
  });

  it('takes only registry as a kind for now', () => {
    expect(parseCredentialInput({ host: 'ghcr.io', username: 'b', secret: 'x', kinds: ['git'] }, false)).toMatchObject({ ok: false });
    expect(parseCredentialInput({ host: 'ghcr.io', username: 'b', secret: 'x', kinds: ['registry', 'registry'] }, false)).toMatchObject({ ok: true, input: { kinds: ['registry'] } });
  });

  it('on a change checks only what is given, and a blank secret keeps the stored one', () => {
    expect(parseCredentialInput({ label: 'New name' }, true)).toEqual({ ok: true, input: { label: 'New name' } });
    expect(parseCredentialInput({ secret: '' }, true)).toEqual({ ok: true, input: {} });
    expect(parseCredentialInput({ label: '' }, true)).toMatchObject({ ok: false });
  });

  it('refuses a secret with a line break and a label with control characters', () => {
    expect(parseCredentialInput({ secret: 'a\nb' }, true)).toMatchObject({ ok: false });
    expect(parseCredentialInput({ label: 'a\u0007b' }, true)).toMatchObject({ ok: false });
  });
});

describe('publicCredential', () => {
  it('never carries the secret, and names who added and changed the login', () => {
    const shown = publicCredential(row({ updatedBy: 'u2' }), (id) => (id === 'u1' ? 'Liam' : null));
    expect(JSON.stringify(shown)).not.toContain('sealed-fake-secret');
    expect(shown).toMatchObject({ hasSecret: true, createdBy: 'Liam', updatedBy: 'a deleted account' });
    expect(JSON.stringify(pickableCredential(row()))).toBe('{"id":"c1","label":"GHCR","host":"ghcr.io"}');
  });
});

describe('credentialAad', () => {
  it('binds a secret to its row and its kinds, in any order', () => {
    expect(credentialAad('c1', ['registry', 'git'])).toBe(credentialAad('c1', ['git', 'registry']));
    expect(credentialAad('c1', ['registry'])).not.toBe(credentialAad('c2', ['registry']));
  });
});

describe('registryHostOf', () => {
  it('follows Docker: a first part with a dot, a port or localhost is a registry, else Docker Hub', () => {
    expect(registryHostOf('nginx')).toBe('docker.io');
    expect(registryHostOf('grafana/grafana:11')).toBe('docker.io');
    expect(registryHostOf('ghcr.io/me/app:1')).toBe('ghcr.io');
    expect(registryHostOf('registry.lan:5000/app')).toBe('registry.lan:5000');
    expect(registryHostOf('localhost/app')).toBe('localhost');
    expect(registryHostOf('index.docker.io/library/nginx')).toBe('docker.io');
    expect(registryHostOf('GHCR.io/Me/App@sha256:abc')).toBe('ghcr.io');
  });
});

describe('registryRepoOf', () => {
  it('is the path on the registry, without tag or digest', () => {
    expect(registryRepoOf('nginx:1.27')).toBe('library/nginx');
    expect(registryRepoOf('grafana/grafana')).toBe('grafana/grafana');
    expect(registryRepoOf('ghcr.io/me/app:1')).toBe('me/app');
    expect(registryRepoOf('registry.lan:5000/team/app:v2')).toBe('team/app');
    expect(registryRepoOf('ghcr.io/me/app@sha256:abc')).toBe('me/app');
    expect(registryRepoOf('not an image')).toBeNull();
    expect(registryRepoOf('')).toBeNull();
  });
});

describe('credentialFits', () => {
  it('fits a registry login to images on its own host only', () => {
    const ghcr = { kinds: ['registry' as const], host: 'ghcr.io' };
    expect(credentialFits(ghcr, 'ghcr.io/me/app:1')).toBe(true);
    expect(credentialFits(ghcr, 'me/app')).toBe(false);
    expect(credentialFits({ kinds: ['registry' as const], host: 'docker.io' }, 'me/app')).toBe(true);
    expect(credentialFits({ kinds: ['git' as const], host: 'ghcr.io' }, 'ghcr.io/me/app')).toBe(false);
  });
});
