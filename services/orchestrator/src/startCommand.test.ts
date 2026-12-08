import { describe, it, expect } from 'vitest';
import { parsePersistPaths, persistPathsFor, startCommandFor } from './startCommand.js';
import type { ServerConfigRecord } from './types.js';

const base: ServerConfigRecord = {
  id: 'cfg',
  userId: 'u',
  teamId: null,
  name: 'My Server',
  dockerImage: 'nginx',
  ports: { '8080': '80' },
  env: { A: '1' },
  resourceLimits: { cpuPercent: 50 },
  autoRestart: false,
  dataPath: null,
  persistPaths: [],
  type: 'app',
  createdAt: '',
  run: {},
  groupId: null,
  serviceName: null,
  startAfter: [],
};

describe('persistPathsFor (#324)', () => {
  it("keeps an egg server's data directory", () => {
    expect(persistPathsFor({ ...base, type: 'minecraft-java' })).toEqual(['/data']);
  });

  it('adds the directories a plain application asked for', () => {
    expect(persistPathsFor({ ...base, persistPaths: ['/usr/share/nginx/html', '/etc/nginx'] })).toEqual(['/usr/share/nginx/html', '/etc/nginx']);
  });

  it('does not volume a directory that an imported host path already mounts (#268)', () => {
    expect(persistPathsFor({ ...base, type: 'minecraft-java', dataPath: '/srv/import/world' })).toEqual([]);
  });

  it('lists each directory once', () => {
    expect(persistPathsFor({ ...base, type: 'minecraft-java', persistPaths: ['/data', '/plugins'] })).toEqual(['/data', '/plugins']);
  });
});

describe('startCommandFor', () => {
  it('runs the image as it is, outside any group, unless the server says otherwise (container groups)', () => {
    const plain = startCommandFor(base, 'dep-1', 'node-1');
    expect(plain.run).toBeUndefined();
    expect(plain.group).toBeUndefined();
    const member = startCommandFor(
      { ...base, run: { command: ['serve'], healthcheck: { test: ['CMD', 'true'] } }, groupId: 'g-1', serviceName: 'web', startAfter: [{ service: 'db', condition: 'healthy' }] },
      'dep-1',
      'node-1'
    );
    expect(member.run).toEqual({ command: ['serve'], healthcheck: { test: ['CMD', 'true'] } });
    expect(member.group).toEqual({ id: 'g-1', alias: 'web' });
  });

  it("starts a member with its group's shared variables, its own winning a clash (group extras)", () => {
    const cmd = startCommandFor({ ...base, env: { A: '1', PORT: '8080' }, groupEnv: { PORT: '80', TZ: 'Europe/Brussels' } }, 'dep-1', 'node-1');
    expect(cmd.env).toEqual({ PORT: '8080', TZ: 'Europe/Brussels', A: '1' });
    expect(startCommandFor(base, 'dep-1', 'node-1').env).toEqual({ A: '1' });
  });

  it('carries everything the agent needs, including what to persist', () => {
    const cmd = startCommandFor({ ...base, type: 'valheim' }, 'dep-1', 'node-a');
    expect(cmd).toEqual({
      deploymentId: 'dep-1',
      nodeId: 'node-a',
      dockerImage: 'nginx',
      containerName: expect.stringContaining('my-server'),
      env: { A: '1' },
      ports: { '8080': '80' },
      resourceLimits: { cpuPercent: 50 },
      persistPaths: ['/config'],
    });
  });

  it('carries the stop timeout when the server has one, and nothing for Docker\'s default', () => {
    expect(startCommandFor({ ...base, stopTimeoutSec: 130 }, 'dep-1', 'node-a').stopTimeoutSec).toBe(130);
    expect(startCommandFor({ ...base, stopTimeoutSec: null }, 'dep-1', 'node-a')).not.toHaveProperty('stopTimeoutSec');
  });

  it("keeps an imported server's mount — reconciliation used to drop it", () => {
    const cmd = startCommandFor({ ...base, type: 'minecraft-java', dataPath: '/srv/import/world' }, 'dep-1', 'node-a');
    expect(cmd.dataMount).toEqual({ hostPath: '/srv/import/world', containerPath: '/data' });
    expect(cmd.persistPaths).toEqual([]);
  });
});

describe('parsePersistPaths', () => {
  it('accepts absolute directories and normalises them', () => {
    expect(parsePersistPaths(['/data/', '/etc//nginx', '/data'])).toEqual({ ok: true, paths: ['/data', '/etc/nginx'] });
    expect(parsePersistPaths([])).toEqual({ ok: true, paths: [] });
  });

  it('refuses anything that is not a list of absolute paths', () => {
    for (const bad of ['/data', [1], ['data'], ['/'], ['/a/../etc'], ['/a:b'], [''], null]) {
      expect(parsePersistPaths(bad).ok).toBe(false);
    }
  });

  it('bounds how many a server can have', () => {
    expect(parsePersistPaths(Array.from({ length: 11 }, (_, i) => `/p${i}`)).ok).toBe(false);
  });
});
