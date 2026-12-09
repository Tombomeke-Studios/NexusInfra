import { describe, it, expect } from 'vitest';
import { imageWithoutTag, loginsFor, registryHostOf } from './registryLogins';

describe('registryHostOf (mirror of the orchestrator)', () => {
  it('reads the registry the way Docker does', () => {
    expect(registryHostOf('nginx')).toBe('docker.io');
    expect(registryHostOf('grafana/grafana:11')).toBe('docker.io');
    expect(registryHostOf('ghcr.io/me/app:1')).toBe('ghcr.io');
    expect(registryHostOf('registry.lan:5000/app')).toBe('registry.lan:5000');
    expect(registryHostOf('localhost/app')).toBe('localhost');
    expect(registryHostOf('index.docker.io/library/nginx')).toBe('docker.io');
  });
});

describe('imageWithoutTag', () => {
  it('drops the tag and digest, but not a registry port', () => {
    expect(imageWithoutTag('ghcr.io/me/app:1')).toBe('ghcr.io/me/app');
    expect(imageWithoutTag('registry.lan:5000/app')).toBe('registry.lan:5000/app');
    expect(imageWithoutTag('nginx@sha256:abc')).toBe('nginx');
  });
});

describe('loginsFor', () => {
  it('offers only the logins for the image\'s registry', () => {
    const logins = [
      { id: 'a', label: 'GHCR', host: 'ghcr.io' },
      { id: 'b', label: 'Hub', host: 'docker.io' },
      { id: 'c', label: 'GHCR 2', host: 'ghcr.io' },
    ];
    expect(loginsFor(logins, 'ghcr.io/me/app').map((l) => l.id)).toEqual(['a', 'c']);
    expect(loginsFor(logins, 'me/app').map((l) => l.id)).toEqual(['b']);
    expect(loginsFor(logins, '')).toEqual([]);
  });
});
