import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type Docker from 'dockerode';
import { EventEmitter } from 'node:events';
import { consoleLineProblem, createConsoleRouter, MAX_CONSOLE_LINE } from './consoleRoutes.js';
import { DockerodeRuntime, type ContainerRuntime } from './runtime.js';

// The console used to run what was typed as `sh -c "<line>"`, so a Minecraft
// command like `op someone` answered "sh: op: not found". It now goes to the
// server process's stdin, the way its own terminal would.

describe('consoleLineProblem', () => {
  it('accepts an ordinary command', () => {
    expect(consoleLineProblem('op realyy')).toBeNull();
    expect(consoleLineProblem('say héllo — ok\tthere')).toBeNull();
  });

  it('refuses nothing, several lines, control characters and a very long line', () => {
    expect(consoleLineProblem('   ')).toMatch(/required/);
    expect(consoleLineProblem(undefined)).toMatch(/required/);
    expect(consoleLineProblem('stop\nop attacker')).toMatch(/one line/);
    expect(consoleLineProblem('a\u001b[2Jb')).toMatch(/one line/);
    expect(consoleLineProblem('x'.repeat(MAX_CONSOLE_LINE + 1))).toMatch(/at most/);
  });
});

describe('console router', () => {
  let sent: { id: string; line: string }[];
  let result: 'sent' | 'no-stdin';
  let app: express.Express;

  beforeEach(() => {
    sent = [];
    result = 'sent';
    const runtime = {
      sendInput: async (id: string, line: string) => (sent.push({ id, line }), result),
    } as unknown as ContainerRuntime;
    app = express();
    app.use(express.json());
    app.use(createConsoleRouter(runtime));
  });

  it('sends the line to the container', async () => {
    const res = await request(app).post('/console/c1').send({ line: 'op realyy' });
    expect(res.status).toBe(200);
    expect(sent).toEqual([{ id: 'c1', line: 'op realyy' }]);
  });

  it('refuses a bad line without touching the container', async () => {
    expect((await request(app).post('/console/c1').send({ line: 'a\nb' })).status).toBe(400);
    expect(sent).toEqual([]);
  });

  it('says how to enable input on a container created without it', async () => {
    result = 'no-stdin';
    const res = await request(app).post('/console/c1').send({ line: 'list' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('no-stdin');
    expect(res.body.error).toMatch(/stop and start/);
  });
});

describe('DockerodeRuntime console input', () => {
  function fakeDocker(openStdin: boolean) {
    const written: string[] = [];
    let ended = false;
    const stream = Object.assign(new EventEmitter(), {
      write: (chunk: string, cb: (err?: Error) => void) => (written.push(chunk), cb()),
      end: () => void (ended = true),
    });
    const container = {
      inspect: async () => ({ Config: { OpenStdin: openStdin } }),
      attach: async (opts: unknown) => (expect(opts).toEqual({ stream: true, stdin: true, hijack: true }), stream),
    };
    const created: Record<string, unknown>[] = [];
    const docker = {
      getContainer: () => container,
      info: async () => ({}),
      listImages: async () => [{}],
      listContainers: async () => [],
      createContainer: async (o: Record<string, unknown>) => (created.push(o), { id: 'c1', start: async () => undefined }),
    };
    return { docker: docker as unknown as Docker, written, ended: () => ended, created };
  }

  it('writes the line and a newline to stdin, then lets go', async () => {
    const f = fakeDocker(true);
    expect(await new DockerodeRuntime(f.docker).sendInput('c1', 'op realyy')).toBe('sent');
    expect(f.written).toEqual(['op realyy\n']);
    expect(f.ended()).toBe(true);
  });

  it('reports a container created without stdin', async () => {
    const f = fakeDocker(false);
    expect(await new DockerodeRuntime(f.docker).sendInput('c1', 'list')).toBe('no-stdin');
    expect(f.written).toEqual([]);
  });

  it('creates server containers with stdin open and no TTY', async () => {
    const f = fakeDocker(true);
    await new DockerodeRuntime(f.docker).start({ dockerImage: 'img', containerName: 'srv' } as never);
    expect(f.created[0]).toMatchObject({ OpenStdin: true, StdinOnce: false, Tty: false });
  });

  it('gives a container its stop timeout, and Docker\'s default without one', async () => {
    const f = fakeDocker(true);
    await new DockerodeRuntime(f.docker).start({ dockerImage: 'img', containerName: 'srv', stopTimeoutSec: 130 } as never);
    await new DockerodeRuntime(f.docker).start({ dockerImage: 'img', containerName: 'srv2' } as never);
    expect(f.created[0]).toMatchObject({ StopTimeout: 130 });
    expect(f.created[1]).not.toHaveProperty('StopTimeout');
  });
});
