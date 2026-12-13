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

/**
 * The runner runs one job at a time and stops one after 15 minutes (NexusFleet's
 * docs/panel-integration.md). A job queued behind others waits up to that long per
 * job before it even starts, so its token lives that much longer (#579): a token
 * that expired in the queue failed the job at Connect-NexusInfra with a 401.
 */
export const RUNNER_JOB_LIMIT_MS = 15 * 60_000;

/** At most this many machines in one request; also the most jobs counted ahead of a new one. */
export const MAX_INSTALL_BATCH = 10;

/** A job's token lifetime when `ahead` jobs of this panel are still queued or running before it. */
export function installTokenTtlMs(ahead: number): number {
  return INSTALL_TOKEN_TTL_MS + Math.min(Math.max(0, ahead), MAX_INSTALL_BATCH) * RUNNER_JOB_LIMIT_MS;
}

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

/**
 * Several machines (#579): `machines` is a list of { address, user?, name? }; the
 * other fields (user, port, location, passwords) are shared by all of them. Each
 * machine is checked with `parseInstallInput`; a problem names its line.
 */
export function parseInstallBatch(body: unknown): { inputs: InstallInput[] } | { problems: string[] } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const machines = Array.isArray(b.machines) ? b.machines : [];
  if (machines.length === 0) return { problems: ['machines: give at least one machine'] };
  if (machines.length > MAX_INSTALL_BATCH) return { problems: [`machines: at most ${MAX_INSTALL_BATCH} at once`] };
  const shared = { user: b.user, port: b.port, location: b.location, password: b.password, sudoPassword: b.sudoPassword };
  const problems: string[] = [];
  const inputs: InstallInput[] = [];
  const addresses = new Set<string>();
  const names = new Set<string>();
  machines.forEach((m, i) => {
    const own = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>;
    const ownAddress = typeof own.address === 'string' ? own.address.trim() : '';
    const label = `machine ${i + 1}${ownAddress ? ` (${ownAddress})` : ''}`;
    const result = parseInstallInput({ ...shared, address: own.address, ...(own.user ? { user: own.user } : {}), name: own.name });
    if ('problems' in result) {
      for (const problem of result.problems) problems.push(`${label}: ${problem}`);
      return;
    }
    const address = result.input.address.toLowerCase();
    if (addresses.has(address)) problems.push(`${label}: this address is in the list twice`);
    addresses.add(address);
    if (result.input.name) {
      if (names.has(result.input.name)) problems.push(`${label}: another machine already has the name ${result.input.name}`);
      names.add(result.input.name);
    }
    inputs.push(result.input);
  });
  return problems.length ? { problems } : { inputs };
}

interface JobToken {
  tokenId: string;
  expiresAt: number;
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
      if (now() >= entry.expiresAt) await revoke(jobId);
    }
  }

  /**
   * Mints a job's token and starts the job. The jobs this panel still follows are
   * the ones ahead of it in the runner's queue; its token outlives their wait.
   */
  async function startJob(runner: FleetRunner, userId: string, input: InstallInput): Promise<{ id: string }> {
    const expiresAt = now() + installTokenTtlMs(tokens.size);
    const { secret, hash } = generateApiToken();
    const record = await repo.createApiToken({
      userId,
      name: `NexusFleet install ${input.address}`.slice(0, 100),
      tokenHash: hash,
      scopes: formatScopes(['write', 'admin']),
      expiresAt: new Date(expiresAt).toISOString(),
    });
    let job: { id: string };
    try {
      job = await runner.startJob({ ...input, apiToken: secret });
    } catch (err) {
      // No job holds it: the token goes at once.
      await repo.deleteApiToken(record.id).catch(() => undefined);
      throw err;
    }
    tokens.set(job.id, { tokenId: record.id, expiresAt });
    console.log(`[orchestrator] NexusFleet install job ${job.id} started for ${input.address} by ${userId}`);
    return job;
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
    let job: { id: string };
    try {
      job = await startJob(runner, principal.id, parsed.input);
    } catch (err) {
      return runnerProblem(res, err);
    }
    res.setHeader('cache-control', 'no-store');
    return res.status(202).json({ jobId: job.id });
  });

  // Several machines at once (#579): one runner job each, started in the order given.
  // The whole form is checked before anything starts; a machine the runner refuses is
  // reported on its own line and the rest still start. Registered before the
  // `:jobId` route only for reading order — the methods differ.
  router.post('/nodes/install/batch', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    if (!runner) return off(res);
    const principal = principalOf(req);
    if (principal.tokenId) {
      return res.status(403).json({ error: 'an API token cannot start a node install; sign in to do this' });
    }
    const parsed = parseInstallBatch(req.body);
    if ('problems' in parsed) return res.status(400).json({ error: 'the install form has problems', problems: parsed.problems });

    await sweep();
    const jobs: Array<{ address: string; jobId?: string; error?: string; problems?: string[] }> = [];
    for (const input of parsed.inputs) {
      try {
        const job = await startJob(runner, principal.id, input);
        jobs.push({ address: input.address, jobId: job.id });
      } catch (err) {
        if (!(err instanceof FleetRunnerError)) throw err;
        jobs.push({ address: input.address, error: err.message, ...(err.problems.length ? { problems: err.problems } : {}) });
        // A runner that cannot be reached cannot be reached for the next machine either.
        if (err.status !== 400) break;
      }
    }
    res.setHeader('cache-control', 'no-store');
    return res.status(jobs.some((j) => j.jobId) ? 202 : 502).json({ jobs });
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
