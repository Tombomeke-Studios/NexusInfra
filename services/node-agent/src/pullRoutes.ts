import { randomUUID } from 'crypto';
import { Router, type Request, type Response } from 'express';
import type { ContainerRuntime, RegistryAuth } from './runtime.js';
import { digestOf } from './images.js';

// Pulling an image with a registry login (private registries), node side.
//
// The orchestrator holds the panel's registry logins; it opens one only to send
// it here, over the internal HTTP channel (token-guarded, #169), for one pull.
// The login is handed to Docker in memory and dropped with the request: it is
// never written to disk, never logged, never kept in the job below, and it
// never rides in a RabbitMQ command — those are stored by the broker.
//
// A large image outlasts a proxy's patience, so `POST /images/pull` answers 202
// with a job id at once and the orchestrator asks `GET /images/pull/:id` until
// it is done. `ifMissing` makes it a no-op when the image is already here —
// what a start wants; an update pulls whatever is here.

export type PullStatus = 'pulling' | 'done' | 'failed';

export interface PullJob {
  id: string;
  image: string;
  status: PullStatus;
  /** False when `ifMissing` found the image already here. */
  pulled: boolean;
  digest: string | null;
  error: string | null;
  finishedAt: number | null;
}

/** How long a finished job can still be asked about. */
export const PULL_JOB_TTL_MS = 10 * 60 * 1000;
const MAX_IMAGE = 512;
const MAX_FIELD = 8192;

/** A pull request's body, checked. The login is optional (a public image needs none). */
export function parsePullRequest(body: unknown): { ok: true; image: string; auth: RegistryAuth | null; ifMissing: boolean } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const image = typeof b.image === 'string' ? b.image.trim() : '';
  if (!image || image.length > MAX_IMAGE || /\s/.test(image)) return { ok: false, error: 'image is required' };
  let auth: RegistryAuth | null = null;
  if (b.auth !== undefined && b.auth !== null) {
    const a = b.auth as Record<string, unknown>;
    const field = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= MAX_FIELD;
    if (typeof a !== 'object' || !field(a.username) || !field(a.password) || !field(a.serveraddress)) {
      return { ok: false, error: 'auth needs username, password and serveraddress' };
    }
    auth = { username: a.username as string, password: a.password as string, serveraddress: a.serveraddress as string };
  }
  return { ok: true, image, auth, ifMissing: b.ifMissing === true };
}

/** Docker's error, without anything of the login in it (a daemon should not echo it, but this is checked). */
export function safePullError(err: unknown, auth: RegistryAuth | null): string {
  let text = err instanceof Error ? err.message : String(err);
  if (auth) for (const secret of [auth.password, Buffer.from(`${auth.username}:${auth.password}`).toString('base64')]) text = text.split(secret).join('***');
  return text.slice(0, 500);
}

export function createPullRouter(runtime: Pick<ContainerRuntime, 'pullImage' | 'imageFacts'>, opts: { now?: () => number } = {}): Router {
  const now = opts.now ?? Date.now;
  const jobs = new Map<string, PullJob>();
  const router = Router();

  const sweep = () => {
    for (const [id, job] of jobs) if (job.finishedAt !== null && now() - job.finishedAt > PULL_JOB_TTL_MS) jobs.delete(id);
  };

  router.post('/images/pull', async (req: Request, res: Response) => {
    sweep();
    const parsed = parsePullRequest(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const { image, ifMissing } = parsed;
    let auth = parsed.auth;

    if (ifMissing) {
      const facts = await runtime.imageFacts(image).catch(() => null);
      if (facts?.localImageId) {
        const digest = facts.localRepoDigests.map(digestOf).find(Boolean) ?? null;
        return res.json({ id: null, image, status: 'done', pulled: false, digest, error: null });
      }
    }

    const job: PullJob = { id: randomUUID(), image, status: 'pulling', pulled: true, digest: null, error: null, finishedAt: null };
    jobs.set(job.id, job);
    void runtime.pullImage(image, auth ?? undefined).then(
      (result) => Object.assign(job, { status: 'done', digest: result.digest, finishedAt: now() }),
      (err: unknown) => Object.assign(job, { status: 'failed', pulled: false, error: safePullError(err, auth), finishedAt: now() })
    ).finally(() => {
      // The login is dropped with this closure; nothing above kept it.
      auth = null;
    });
    return res.status(202).json(job);
  });

  router.get('/images/pull/:id', (req: Request, res: Response) => {
    sweep();
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'no such pull (finished more than 10 minutes ago, or the agent restarted)' });
    return res.json(job);
  });

  return router;
}
