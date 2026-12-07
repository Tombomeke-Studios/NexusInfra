import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createGroupRouter, dockerRunConfig, healthFromAction, type GroupRuntime } from './groups.js';

describe('dockerRunConfig', () => {
  it('sets only what was asked, with the healthcheck timings in nanoseconds', () => {
    expect(dockerRunConfig(undefined)).toEqual({});
    expect(dockerRunConfig({})).toEqual({});
    expect(
      dockerRunConfig({
        command: ['serve'],
        entrypoint: ['/init'],
        user: '1000:1000',
        workingDir: '/app',
        healthcheck: { test: ['CMD-SHELL', 'true'], intervalSec: 5, timeoutSec: 2, retries: 3, startPeriodSec: 0 },
      })
    ).toEqual({
      Cmd: ['serve'],
      Entrypoint: ['/init'],
      User: '1000:1000',
      WorkingDir: '/app',
      Healthcheck: { Test: ['CMD-SHELL', 'true'], Interval: 5e9, Timeout: 2e9, Retries: 3, StartPeriod: 0 },
    });
  });
});

describe('healthFromAction', () => {
  it("reads Docker's health_status actions and nothing else", () => {
    expect(healthFromAction('health_status: healthy')).toBe('healthy');
    expect(healthFromAction('health_status: unhealthy')).toBe('unhealthy');
    expect(healthFromAction('health_status: starting')).toBe('starting');
    expect(healthFromAction('die')).toBeNull();
    expect(healthFromAction(undefined)).toBeNull();
  });
});

describe('group routes', () => {
  const CONTAINER = 'abcdef123456';
  function app(runtime: Partial<GroupRuntime> = {}) {
    const calls: string[] = [];
    const fake: GroupRuntime = {
      joinGroup: async (g, c, a) => {
        calls.push(`join:${g}:${c}:${a}`);
        return c === 'aaaaaaaaaaaa' ? 'no-container' : 'joined';
      },
      leaveGroup: async (g, c) => void calls.push(`leave:${g}:${c}`),
      removeGroup: async (g) => void calls.push(`remove:${g}`),
      ...runtime,
    };
    const server = express();
    server.use(express.json());
    server.use(createGroupRouter(fake));
    return { server, calls };
  }

  it('joins a running container under its service name', async () => {
    const { server, calls } = app();
    await request(server).put(`/groups/g-1/members/${CONTAINER}`).send({ alias: 'db' }).expect(204);
    expect(calls).toEqual([`join:g-1:${CONTAINER}:db`]);
  });

  it('refuses an alias that is not a DNS label, or ids that are not ids', async () => {
    const { server, calls } = app();
    await request(server).put(`/groups/g-1/members/${CONTAINER}`).send({ alias: 'My DB' }).expect(400);
    await request(server).put('/groups/g-1/members/not-a-container').send({ alias: 'db' }).expect(400);
    await request(server).delete('/groups/..%2Fx').expect(400);
    expect(calls).toEqual([]);
  });

  it('answers 404 for a container that is gone', async () => {
    const { server } = app();
    await request(server).put('/groups/g-1/members/aaaaaaaaaaaa').send({ alias: 'db' }).expect(404);
  });

  it('takes a member out and removes a group', async () => {
    const { server, calls } = app();
    await request(server).delete(`/groups/g-1/members/${CONTAINER}`).expect(204);
    await request(server).delete('/groups/g-1').expect(204);
    expect(calls).toEqual([`leave:g-1:${CONTAINER}`, 'remove:g-1']);
  });

  it('says what went wrong instead of hanging', async () => {
    const { server } = app({ removeGroup: async () => { throw new Error('daemon down'); } });
    const res = await request(server).delete('/groups/g-1').expect(500);
    expect(res.body.error).toBe('daemon down');
  });
});
