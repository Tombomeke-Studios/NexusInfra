import { describe, it, expect } from 'vitest';
import { parseAuthChallenge, registryBaseUrl, testRegistryLogin, type RegistryFetch } from './registryAuth.js';

// A fake registry: no network. Fake credentials only.
const LOGIN = { host: 'ghcr.io', username: 'bot', password: 'fake-token' };
const GOOD = `Basic ${Buffer.from('bot:fake-token').toString('base64')}`;

function registry(handler: (url: URL, auth: string | null) => Response): { fetch: RegistryFetch; calls: { url: string; auth: string | null }[] } {
  const calls: { url: string; auth: string | null }[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? null;
      calls.push({ url, auth });
      return handler(new URL(url), auth);
    },
  };
}

const bearer = (realm = 'https://ghcr.io/token') => new Response('', { status: 401, headers: { 'www-authenticate': `Bearer realm="${realm}",service="ghcr.io",scope="repository:x:pull"` } });

describe('parseAuthChallenge', () => {
  it('reads Bearer and Basic challenges', () => {
    expect(parseAuthChallenge('Bearer realm="https://auth.docker.io/token",service="registry.docker.io"')).toEqual({ scheme: 'bearer', realm: 'https://auth.docker.io/token', service: 'registry.docker.io', scope: null });
    expect(parseAuthChallenge('Basic realm="Registry"')).toEqual({ scheme: 'basic' });
    expect(parseAuthChallenge('Negotiate')).toBeNull();
    expect(parseAuthChallenge('Bearer service="x"')).toBeNull();
    expect(parseAuthChallenge(null)).toBeNull();
  });
});

describe('registryBaseUrl', () => {
  it('sends Docker Hub to its API host', () => {
    expect(registryBaseUrl('docker.io')).toBe('https://registry-1.docker.io');
    expect(registryBaseUrl('registry.lan:5000')).toBe('https://registry.lan:5000');
  });
});

describe('testRegistryLogin', () => {
  it('is ok when the Bearer realm gives a token for the login', async () => {
    const r = registry((url, auth) => (url.pathname === '/v2/' ? bearer() : auth === GOOD ? Response.json({ token: 't' }) : new Response('', { status: 401 })));
    expect(await testRegistryLogin(LOGIN, { fetch: r.fetch })).toMatchObject({ result: 'ok' });
    expect(r.calls[1].url).toContain('service=ghcr.io');
  });

  it('is unauthorized when the realm refuses it', async () => {
    const r = registry((url) => (url.pathname === '/v2/' ? bearer() : new Response('', { status: 401 })));
    const test = await testRegistryLogin(LOGIN, { fetch: r.fetch });
    expect(test.result).toBe('unauthorized');
    expect(test.message).not.toContain('fake-token');
  });

  it('works with a Basic registry', async () => {
    const r = registry((_url, auth) => (auth === GOOD ? new Response('{}') : new Response('', { status: 401, headers: { 'www-authenticate': 'Basic realm="r"' } })));
    expect((await testRegistryLogin(LOGIN, { fetch: r.fetch })).result).toBe('ok');
    const wrong = registry(() => new Response('', { status: 401, headers: { 'www-authenticate': 'Basic realm="r"' } }));
    expect((await testRegistryLogin(LOGIN, { fetch: wrong.fetch })).result).toBe('unauthorized');
  });

  it('says unreachable when the registry cannot be asked, and never sends the password over plain HTTP', async () => {
    const down: RegistryFetch = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    };
    expect(await testRegistryLogin(LOGIN, { fetch: down })).toEqual({ result: 'unreachable', message: 'could not reach ghcr.io: ENOTFOUND' });

    const plain = registry((url) => (url.pathname === '/v2/' ? bearer('http://ghcr.io/token') : Response.json({ token: 't' })));
    expect((await testRegistryLogin(LOGIN, { fetch: plain.fetch })).result).toBe('unreachable');
    expect(plain.calls).toHaveLength(1);
  });

  it('says so when the address is not a registry, or asks for no login', async () => {
    expect((await testRegistryLogin(LOGIN, { fetch: registry(() => new Response('', { status: 404 })).fetch })).message).toMatch(/is it a container registry/);
    expect((await testRegistryLogin(LOGIN, { fetch: registry(() => new Response('{}')).fetch })).result).toBe('ok');
  });
});
