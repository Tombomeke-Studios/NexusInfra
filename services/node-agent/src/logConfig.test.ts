import { describe, it, expect } from 'vitest';
import type Docker from 'dockerode';
import { logConfigFor } from './logConfig.js';
import { DockerodeRuntime } from './runtime.js';

describe('logConfigFor', () => {
  it('caps a server log at 10 MB × 3 under the default json-file driver', () => {
    expect(logConfigFor('json-file')).toEqual({ Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } });
  });

  it('caps it too when the daemon does not say which driver it uses', () => {
    expect(logConfigFor(undefined)?.Config['max-size']).toBe('10m');
  });

  it('leaves another driver the operator chose alone', () => {
    for (const driver of ['local', 'journald', 'loki', 'syslog']) expect(logConfigFor(driver)).toBeUndefined();
  });
});


describe('a server container', () => {
  function fakeDocker(loggingDriver?: string) {
    const created: { HostConfig?: { LogConfig?: unknown } }[] = [];
    const docker = {
      info: async () => (loggingDriver ? { LoggingDriver: loggingDriver } : {}),
      listImages: async () => [{}],
      listContainers: async () => [],
      createContainer: async (opts: (typeof created)[number]) => (created.push(opts), { id: 'c1', start: async () => undefined }),
    };
    return { docker: docker as unknown as Docker, created };
  }

  it('is created with its log capped', async () => {
    const { docker, created } = fakeDocker('json-file');
    await new DockerodeRuntime(docker).start({ dockerImage: 'img', containerName: 'srv' } as never);
    expect(created[0].HostConfig?.LogConfig).toEqual({ Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } });
  });

  it('keeps the daemon’s own driver when it is not json-file', async () => {
    const { docker, created } = fakeDocker('local');
    await new DockerodeRuntime(docker).start({ dockerImage: 'img', containerName: 'srv' } as never);
    expect(created[0].HostConfig?.LogConfig).toBeUndefined();
  });
});
