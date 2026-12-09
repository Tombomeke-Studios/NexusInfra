import { getInternalToken } from 'shared';

// The client of NexusFleet's runner (#522) — the container that installs a node
// over SSH when an administrator presses "New node" with an address. NexusFleet
// does all the work on the host; this only starts a job and reads it back. The
// contract is NexusFleet's docs/panel-integration.md: every route but /health
// takes `Authorization: Bearer <INTERNAL_API_TOKEN>`.
//
// Kept apart from the routes so the wire is tested on its own, with a fake fetch.

/** How long one call to the runner may take. Starting a job only queues it. */
export const FLEET_RUNNER_TIMEOUT_MS = 10_000;

/** What `POST /jobs` takes. `apiToken` is the short-lived token the job acts with. */
export interface FleetJobInput {
  address: string;
  user: string;
  port?: number;
  name?: string;
  location?: string;
  /** A freshly installed machine: its user's login password (and sudo password, when it differs). */
  password?: string;
  sudoPassword?: string;
  apiToken: string;
}

export type FleetJobState = 'queued' | 'running' | 'succeeded' | 'failed';

/** A job as the runner reports it. `results` are NexusFleet's InstallResult objects, passed through. */
export interface FleetJob {
  id: string;
  state: FleetJobState;
  address?: string;
  name?: string | null;
  createdAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  results?: unknown[];
  log?: string[];
  error?: string | null;
  [key: string]: unknown;
}

/**
 * Why a call to the runner did not work. `status` is the runner's own answer,
 * or null when it could not be reached at all; `problems` are the field
 * problems of a refused job (a 400).
 */
export class FleetRunnerError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly problems: string[] = [],
  ) {
    super(message);
    this.name = 'FleetRunnerError';
  }
}

export interface FleetRunner {
  sshKey(): Promise<{ publicKey: string }>;
  startJob(input: FleetJobInput): Promise<{ id: string; state: FleetJobState }>;
  /** The job, or null when the runner does not know it (a restarted runner forgets its jobs). */
  getJob(id: string): Promise<FleetJob | null>;
}

/** Whether a job is over: the token it acted with can go. */
export function isFinished(state: unknown): boolean {
  return state === 'succeeded' || state === 'failed';
}

/**
 * The runner's base URL from `FLEET_RUNNER_URL`, or null when the feature is off.
 * Only http(s); a trailing slash is dropped. Anything else is treated as unset —
 * the panel should not offer a button that cannot work.
 */
export function fleetRunnerUrl(env: Record<string, string | undefined> = process.env): string | null {
  const raw = (env.FLEET_RUNNER_URL ?? '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? raw : null;
  } catch {
    return null;
  }
}

export interface FleetRunnerOptions {
  baseUrl: string;
  /** The shared secret the runner checks. Defaults to this installation's INTERNAL_API_TOKEN. */
  token?: () => string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export function createFleetRunner(options: FleetRunnerOptions): FleetRunner {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const token = options.token ?? getInternalToken;
  const timeoutMs = options.timeoutMs ?? FLEET_RUNNER_TIMEOUT_MS;

  async function call(path: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> | null }> {
    let res: Response;
    try {
      res = await doFetch(`${options.baseUrl}${path}`, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${token()}` },
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new FleetRunnerError(timedOut ? `the NexusFleet runner did not answer within ${timeoutMs / 1000} s` : 'the NexusFleet runner could not be reached', null);
    }
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = await res.json();
      body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      // No JSON: the status says enough.
    }
    if (res.status === 401) {
      throw new FleetRunnerError('the NexusFleet runner refused the panel: INTERNAL_API_TOKEN must be the same for both', 401);
    }
    return { status: res.status, body };
  }

  const unexpected = (what: string, status: number, body: Record<string, unknown> | null) =>
    new FleetRunnerError(`the NexusFleet runner could not ${what} (HTTP ${status}${typeof body?.error === 'string' ? `: ${body.error}` : ''})`, status);

  return {
    async sshKey() {
      const { status, body } = await call('/ssh-key');
      if (status !== 200 || typeof body?.publicKey !== 'string' || !body.publicKey.trim()) throw unexpected('give its SSH key', status, body);
      return { publicKey: body.publicKey.trim() };
    },

    async startJob(input) {
      const { status, body } = await call('/jobs', { method: 'POST', body: JSON.stringify(input) });
      if (status === 400) {
        const problems = Array.isArray(body?.problems) ? body.problems.filter((p): p is string => typeof p === 'string') : [];
        throw new FleetRunnerError(typeof body?.error === 'string' ? body.error : 'the NexusFleet runner refused the job', 400, problems);
      }
      if ((status !== 202 && status !== 200) || typeof body?.id !== 'string') throw unexpected('start the job', status, body);
      return { id: body.id, state: (body.state as FleetJobState) ?? 'queued' };
    },

    async getJob(id) {
      const { status, body } = await call(`/jobs/${encodeURIComponent(id)}`);
      if (status === 404) return null;
      if (status !== 200 || typeof body?.id !== 'string') throw unexpected('report the job', status, body);
      return body as FleetJob;
    },
  };
}
