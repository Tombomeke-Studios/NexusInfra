import { describe, it, expect, vi } from 'vitest';
import type Docker from 'dockerode';
import { createHostAddressWatcher, probeContainerSpec, routeAddress, usableHostAddress } from './hostAddress.js';

describe('usableHostAddress', () => {
  it.each(['192.168.0.229', '10.0.0.5', 'fd00::5'])('keeps %s', (a) => expect(usableHostAddress(a)).toBe(a));
  it.each(['127.0.0.1', '169.254.3.4', '::1', '0.0.0.0', 'box.lan', '', null, undefined])('drops %s', (a) => expect(usableHostAddress(a)).toBeNull());
});

describe('routeAddress', () => {
  it('finds an address, or says it has none, without throwing', async () => {
    const address = await routeAddress();
    expect(address === null || typeof address === 'string').toBe(true);
  });
});

describe('probeContainerSpec', () => {
  const spec = probeContainerSpec('nexusinfra/node-agent:x');

  it('runs the agent\'s own image on the host\'s network, and nothing more', () => {
    expect(spec.Image).toBe('nexusinfra/node-agent:x');
    expect(spec.HostConfig.NetworkMode).toBe('host');
    expect(spec).not.toHaveProperty('HostConfig.Binds');
    expect(spec).not.toHaveProperty('HostConfig.Mounts');
  });

  it('as nobody, with no capabilities, read-only', () => {
    expect(spec.User).toBe('65534:65534');
    expect(spec.HostConfig.CapDrop).toEqual(['ALL']);
    expect(spec.HostConfig.ReadonlyRootfs).toBe(true);
    expect(spec.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
  });

  it('is never counted as one of the servers', () => {
    expect(Object.keys(spec.Labels)).toEqual(['nexusinfra.probe']);
  });
});

describe('createHostAddressWatcher', () => {
  const docker = {} as Docker;

  it('detects on the first ask, then keeps the answer for a while', async () => {
    const detect = vi.fn().mockResolvedValue('192.168.0.229');
    const watcher = createHostAddressWatcher(docker, { detect, maxAgeMs: 60_000 });
    expect(await watcher.current()).toBe('192.168.0.229');
    expect(await watcher.current()).toBe('192.168.0.229');
    expect(detect).toHaveBeenCalledTimes(1);
  });

  it('follows a changed address: a stale answer is given at once and refreshed behind it', async () => {
    const detect = vi.fn().mockResolvedValue('192.168.0.77').mockResolvedValueOnce('192.168.0.229');
    const watcher = createHostAddressWatcher(docker, { detect, maxAgeMs: 0 });
    expect(await watcher.current()).toBe('192.168.0.229');
    expect(await watcher.current()).toBe('192.168.0.229');
    await new Promise((r) => setTimeout(r, 0));
    expect(await watcher.current()).toBe('192.168.0.77');
  });

  it('says it found nothing rather than failing', async () => {
    const watcher = createHostAddressWatcher(docker, { detect: () => Promise.reject(new Error('no docker')) });
    expect(await watcher.current()).toBeNull();
  });

  it('asks once when asked twice at the same time', async () => {
    const detect = vi.fn().mockResolvedValue('10.0.0.5');
    const watcher = createHostAddressWatcher(docker, { detect });
    await Promise.all([watcher.current(), watcher.current()]);
    expect(detect).toHaveBeenCalledTimes(1);
  });
});
