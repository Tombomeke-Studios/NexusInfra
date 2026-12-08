import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createPullRouter, parsePullRequest, PULL_JOB_TTL_MS, safePullError } from './pullRoutes.js';
import type { ImageFacts } from './images.js';
import type { RegistryAuth } from './runtime.js';

// Fake registry logins only.
const AUTH = { username: 'bot', password: 'fake-token', serveraddress: 'ghcr.io' };

function fakeRuntime(opts: { local?: string[]; fail?: string } = {}) {
  const pulls: { image: string; auth: RegistryAuth | undefined }[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  return {
    pulls,
    release,
    runtime: {
      async pullImage(image: string, auth?: RegistryAuth) {
        pulls.push({ image, auth });
        await gate;
        if (opts.fail) throw new Error(opts.fail);
        return { imageId: 'img-1', digest: 'sha256:abc' };
      },
      async imageFacts(image: string): Promise<ImageFacts> {
        const here = opts.local?.includes(image);
        return { image, remoteDigest: null, localRepoDigests: here ? [`${image}@sha256:here`] : [], localImageId: here ? 'img-0' : null, containerImageId: null };
      },
    },
  };
}

const appWith = (runtime: Parameters<typeof createPullRouter>[0], now?: () => number) => express().use(express.json()).use(createPullRouter(runtime, { now }));

describe('parsePullRequest', () => {
  it('takes an image and an optional whole login', () => {
    expect(parsePullRequest({ image: 'ghcr.io/me/app:1', auth: AUTH, ifMissing: true })).toEqual({ ok: true, image: 'ghcr.io/me/app:1', auth: AUTH, ifMissing: true });
    expect(parsePullRequest({ image: 'nginx' })).toEqual({ ok: true, image: 'nginx', auth: null, ifMissing: false });
    expect(parsePullRequest({ image: 'nginx', auth: { username: 'bot' } })).toMatchObject({ ok: false });
    expect(parsePullRequest({ image: 'two words' })).toMatchObject({ ok: false });
    expect(parsePullRequest({})).toMatchObject({ ok: false });
  });
});

describe('safePullError', () => {
  it('never repeats the password, plain or base64', () => {
    const b64 = Buffer.from('bot:fake-token').toString('base64');
    expect(safePullError(new Error(`denied fake-token ${b64}`), AUTH)).toBe('denied *** ***');
  });
});

describe('POST /images/pull', () => {
  it('pulls with the login in the background and reports the job until it is done', async () => {
    const fake = fakeRuntime();
    const app = appWith(fake.runtime);
    const started = await request(app).post('/images/pull').send({ image: 'ghcr.io/me/app:1', auth: AUTH });
    expect(started.status).toBe(202);
    expect(JSON.stringify(started.body)).not.toContain('fake-token');
    expect(fake.pulls).toEqual([{ image: 'ghcr.io/me/app:1', auth: AUTH }]);
    expect((await request(app).get(`/images/pull/${started.body.id}`)).body.status).toBe('pulling');
    fake.release();
    await new Promise((r) => setTimeout(r, 0));
    const done = await request(app).get(`/images/pull/${started.body.id}`);
    expect(done.body).toMatchObject({ status: 'done', pulled: true, digest: 'sha256:abc', error: null });
    expect(JSON.stringify(done.body)).not.toContain('fake-token');
  });

  it('answers at once when asked only if missing and the image is here', async () => {
    const fake = fakeRuntime({ local: ['ghcr.io/me/app:1'] });
    const res = await request(appWith(fake.runtime)).post('/images/pull').send({ image: 'ghcr.io/me/app:1', auth: AUTH, ifMissing: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'done', pulled: false, digest: 'sha256:here' });
    expect(fake.pulls).toEqual([]);
  });

  it('reports a failed pull with the registry’s reason', async () => {
    const fake = fakeRuntime({ fail: 'unauthorized: authentication required' });
    const app = appWith(fake.runtime);
    const { body } = await request(app).post('/images/pull').send({ image: 'ghcr.io/me/app:1', auth: AUTH });
    fake.release();
    await new Promise((r) => setTimeout(r, 0));
    expect((await request(app).get(`/images/pull/${body.id}`)).body).toMatchObject({ status: 'failed', error: 'unauthorized: authentication required' });
  });

  it('forgets a finished job after a while, and refuses a bad request', async () => {
    let clock = 0;
    const fake = fakeRuntime();
    const app = appWith(fake.runtime, () => clock);
    const { body } = await request(app).post('/images/pull').send({ image: 'nginx' });
    fake.release();
    await new Promise((r) => setTimeout(r, 0));
    clock = PULL_JOB_TTL_MS + 1;
    expect((await request(app).get(`/images/pull/${body.id}`)).status).toBe(404);
    expect((await request(app).post('/images/pull').send({ image: '' })).status).toBe(400);
  });
});
