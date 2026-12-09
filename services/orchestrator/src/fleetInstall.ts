import { Router, type Request, type Response } from 'express';
import { principalOf, requirePlatformPermission } from './auth.js';
import { formatScopes, generateApiToken } from './apiTokens.js';
import { FleetRunnerError, isFinished, type FleetRunner } from './fleetRunner.js';
import type { Repository } from './types.js';

// Installing a node from the panel through NexusFleet (#522).
//
// The panel never runs ssh, Docker or an install step itself: NexusFleet's runner
// does all of that, exactly as `Add-NexusNode` does from a terminal. This router
// starts a job and reads it back for the dashboard. What it adds is the identity:
// each job acts with an API token minted for the administrator who pressed the
// button — `write admin`, 20 minutes — so every change the job makes is theirs in
// the audit trail, the runner holds no standing credential, and the token is
// revoked as soon as the job is over (or by its expiry, if nobody looks).

/** How long a job's token lives. A node install takes minutes; this is its ceiling. */
export const INSTALL_TOKEN_TTL_MS = 20 * 60_000;

export interface InstallInput {
  address: string;
  user: string;
  port?: number;
  name?: string;
  location?: string;
  /**
   * A freshly installed machine (NexusFleet K24): the login password of `user`, and its sudo
   * password when that differs. NexusFleet logs in once with it, puts its key on the machine and
   * sets up sudo; it is never stored. Passed straight to the runner, never logged or echoed.
   */
  password?: string;
  sudoPassword?: string;
}

/** A password is passed on as typed: not trimmed, one line, of a sane length. */
const MAX_PASSWORD = 1024;

// Light checks, so an obvious typo is answered here and nothing that starts with
// a dash ever reaches an ssh command line. The runner checks again with
// NexusFleet's own rules (Import-NexusInventory) and its problems are passed on.
const ADDRESS = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const USER = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;
const NODE_NAME = /^[a-z][a-z0-9-]{0,62}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The install form, checked; or every problem with it at once. */
export function parseInstallInput(body: unknown): { input: InstallInput } | { problems: string[] } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const problems: string[] = [];
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

  const address = text(b.address);
  if (!address) problems.push('address: the machine’s IP address or host name is required');
  else if (!ADDRESS.test(address)) problems.push('address: use an IP address or a host name (letters, digits, dots, dashes, colons)');

  const user = text(b.user);
  if (!user) problems.push('user: the SSH user is required');
  else if (!USER.test(user)) problems.push('user: not a valid Linux user name');

  let port: number | undefined;
  if (b.port !== undefined && b.port !== null && b.port !== '') {
    const n = typeof b.port === 'number' ? b.port : Number(text(b.port));
    if (!Number.isInteger(n) || n < 1 || n > 65535) problems.push('port: a whole number from 1 to 65535');
    else port = n;
  }

  const name = text(b.name);
  if (name && !NODE_NAME.test(name)) problems.push('name: lower-case letters, digits and dashes, starting with a letter, at most 63 characters');

  const location = text(b.location);
  if (location.length > 100 || CONTROL.test(location)) problems.push('location: at most 100 characters of plain text');

  // Never echoed back: a problem names the field, not the value.
  const secret = (key: 'password' | 'sudoPassword'): string | undefined => {
    const v = b[key];
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string' || v.length > MAX_PASSWORD || CONTROL.test(v)) {
      problems.push(`${key}: one line of text, at most ${MAX_PASSWORD} characters`);
      return undefined;
    }
    return v;
  };
  const password = secret('password');
  const sudoPassword = secret('sudoPassword');
  if (sudoPassword && !password) problems.push('sudoPassword: only together with password (the login password of the user)');

  if (problems.length) return { problems };
  return {
    input: {
      address,
      user,
      ...(port !== undefined ? { port } : {}),
      ...(name ? { name } : {}),
      ...(location ? { location } : {}),
      ...(password ? { password } : {}),
      ...(sudoPassword ? { sudoPassword } : {}),
    },
  };
}

interface JobToken {
  tokenId: string;
  startedAt: number;
}

export interface FleetInstallDeps {
  repo: Repository;
  /** Null when FLEET_RUNNER_URL is unset: every route answers 404. */
  runner: FleetRunner | null;
  now?: () => number;
}

const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function createFleetInstallRouter(deps: FleetInstallDeps): Router {
  const { repo, runner } = deps;
  const now = deps.now ?? Date.now;
  const router = Router();
  // jobId → the token it acts with. Memory only: after a restart the panel cannot
  // revoke a running job's token, and its 20-minute expiry ends it instead.
  const tokens = new Map<string, JobToken>();

  async function revoke(jobId: string): Promise<void> {
    const entry = tokens.get(jobId);
    if (!entry) return;
    tokens.delete(jobId);
    try {
      await repo.deleteApiToken(entry.tokenId);
    } catch (err) {
      console.warn(`[orchestrator] could not revoke the token of install job ${jobId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Tokens past their lifetime are dead anyway; drop their rows and entries. */
  async function sweep(): Promise<void> {
    for (const [jobId, entry] of tokens) {
      if (now() - entry.startedAt >= INSTALL_TOKEN_TTL_MS) await revoke(jobId);
    }
  }

  function runnerProblem(res: Response, err: unknown): Response {
    if (err instanceof FleetRunnerError) {
      if (err.status === 400) return res.status(400).json({ error: err.message, problems: err.problems });
      return res.status(502).json({ error: err.message });
    }
    throw err;
  }

  // Off without a runner. Checked per route rather than with `router.use`, so a
  // node that happens to be called "install" keeps its own routes.
  const off = (res: Response) => res.status(404).json({ error: 'installing nodes with NexusFleet is not set up here (FLEET_RUNNER_URL)' });

  // The runner's public key, to add to the new machine's authorized_keys.
  router.get('/nodes/install/ssh-key', requirePlatformPermission('nodes.manage'), async (_req: Request, res: Response) => {
    if (!runner) return off(res);
    res.setHeader('cache-control', 'no-store');
    try {
      return res.json(await runner.sshKey());
    } catch (err) {
      return runnerProblem(res, err);
    }
  });

  router.post('/nodes/install', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    if (!runner) return off(res);
    const principal = principalOf(req);
    // Starting a job mints a token; a token that can mint tokens cannot really be
    // revoked (#228). Only a signed-in person may press this button.
    if (principal.tokenId) {
      return res.status(403).json({ error: 'an API token cannot start a node install; sign in to do this' });
    }
    const parsed = parseInstallInput(req.body);
    if ('problems' in parsed) return res.status(400).json({ error: 'the install form has problems', problems: parsed.problems });

    await sweep();
    const startedAt = now();
    const { secret, hash } = generateApiToken();
    const record = await repo.createApiToken({
      userId: principal.id,
      name: `NexusFleet install ${parsed.input.address}`.slice(0, 100),
      tokenHash: hash,
      scopes: formatScopes(['write', 'admin']),
      expiresAt: new Date(startedAt + INSTALL_TOKEN_TTL_MS).toISOString(),
    });

    let job: { id: string };
    try {
      job = await runner.startJob({ ...parsed.input, apiToken: secret });
    } catch (err) {
      // No job holds it: the token goes at once.
      await repo.deleteApiToken(record.id).catch(() => undefined);
      return runnerProblem(res, err);
    }
    tokens.set(job.id, { tokenId: record.id, startedAt });
    console.log(`[orchestrator] NexusFleet install job ${job.id} started for ${parsed.input.address} by ${principal.id}`);
    res.setHeader('cache-control', 'no-store');
    return res.status(202).json({ jobId: job.id });
  });

  router.get('/nodes/install/:jobId', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    if (!runner) return off(res);
    const { jobId } = req.params;
    if (!JOB_ID.test(jobId)) return res.status(404).json({ error: 'install job not found' });
    res.setHeader('cache-control', 'no-store');
    let job;
    try {
      job = await runner.getJob(jobId);
    } catch (err) {
      return runnerProblem(res, err);
    }
    if (!job) {
      // A restarted runner forgets its jobs; the token has nothing left to do.
      await revoke(jobId);
      return res.status(404).json({ error: 'install job not found — the NexusFleet runner may have restarted' });
    }
    if (isFinished(job.state)) await revoke(jobId);
    // The runner never returns the token; this makes sure of it.
    const shown: Record<string, unknown> = { ...job };
    delete shown.apiToken;
    return res.json(shown);
  });

  return router;
}
