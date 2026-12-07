/**
 * How a server's container is run beyond its image: the command, entrypoint,
 * user and working directory it starts with, and the healthcheck Docker runs
 * in it. Plus the rules for a container group's network (container groups).
 *
 * Shared because both sides check them, as `stopTimeout.ts`: the orchestrator
 * checks a request, and the agent checks again what arrived over the broker —
 * these values go straight into Docker's container create.
 */

/** A healthcheck as Docker runs it. `test` is Docker's: `["CMD", …]`, `["CMD-SHELL", "…"]` or `["NONE"]` (switch the image's own off). */
export interface Healthcheck {
  test: string[];
  intervalSec?: number;
  timeoutSec?: number;
  retries?: number;
  startPeriodSec?: number;
}

/** Everything optional: an absent field leaves the image's own setting. */
export interface RunOptions {
  command?: string[];
  entrypoint?: string[];
  /** `user`, `uid`, `user:group` or `uid:gid`. */
  user?: string;
  workingDir?: string;
  healthcheck?: Healthcheck;
}

/** What Docker last said of a container's healthcheck; null when it has none or nothing was said yet. */
export type HealthStatus = 'starting' | 'healthy' | 'unhealthy';

export const MAX_ARGS = 64;
export const MAX_ARG_LENGTH = 4096;

const USER_PART = '[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}';
const USER_PATTERN = new RegExp(`^${USER_PART}(:${USER_PART})?$`);

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function parseArgs(value: unknown, field: string): Parsed<string[] | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (!Array.isArray(value)) return { ok: false, error: `${field} must be a list of arguments` };
  if (value.length > MAX_ARGS) return { ok: false, error: `${field} takes at most ${MAX_ARGS} arguments` };
  for (const arg of value) {
    if (typeof arg !== 'string') return { ok: false, error: `every ${field} argument must be text` };
    if (arg.length > MAX_ARG_LENGTH) return { ok: false, error: `a ${field} argument is longer than ${MAX_ARG_LENGTH} characters` };
    if (arg.includes('\0')) return { ok: false, error: `${field} cannot contain a NUL character` };
  }
  // An empty list means "the image's own", as no list does.
  return { ok: true, value: value.length ? (value as string[]) : undefined };
}

function parseSeconds(value: unknown, field: string, min: number, max: number): Parsed<number | undefined> {
  if (value === undefined || value === null || value === '') return { ok: true, value: undefined };
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) return { ok: false, error: `healthcheck ${field} must be a whole number from ${min} to ${max}` };
  return { ok: true, value: n };
}

/** A healthcheck, checked; `undefined` value for none. */
export function parseHealthcheck(value: unknown): Parsed<Healthcheck | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'healthcheck must be an object' };
  const raw = value as Record<string, unknown>;
  const test = parseArgs(raw.test, 'healthcheck test');
  if (!test.ok) return test;
  if (!test.value) return { ok: false, error: 'healthcheck test is required, like ["CMD-SHELL", "curl -f http://localhost/ || exit 1"]' };
  const [kind, ...rest] = test.value;
  if (kind === 'NONE') {
    if (rest.length) return { ok: false, error: 'a NONE healthcheck takes no arguments' };
  } else if (kind === 'CMD-SHELL') {
    if (rest.length !== 1 || !rest[0].trim()) return { ok: false, error: 'a CMD-SHELL healthcheck takes one command line' };
  } else if (kind === 'CMD') {
    if (!rest.length || !rest[0]) return { ok: false, error: 'a CMD healthcheck needs a program to run' };
  } else {
    return { ok: false, error: 'healthcheck test must start with CMD, CMD-SHELL or NONE' };
  }
  const check: Healthcheck = { test: test.value };
  const fields: Array<[keyof Omit<Healthcheck, 'test'>, number, number]> = [
    ['intervalSec', 1, 3600],
    ['timeoutSec', 1, 3600],
    ['retries', 1, 100],
    ['startPeriodSec', 0, 3600],
  ];
  for (const [field, min, max] of fields) {
    const parsed = parseSeconds(raw[field], field, min, max);
    if (!parsed.ok) return parsed;
    if (parsed.value !== undefined) check[field] = parsed.value;
  }
  return { ok: true, value: check };
}

/**
 * Run options from a request or a start command. Only the fields that are set
 * come back, so `{}` means "run the image as it is".
 */
export function parseRunOptions(value: unknown): Parsed<RunOptions> {
  if (value === undefined || value === null) return { ok: true, value: {} };
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'run options must be an object' };
  const raw = value as Record<string, unknown>;
  const run: RunOptions = {};

  const command = parseArgs(raw.command, 'command');
  if (!command.ok) return command;
  if (command.value) run.command = command.value;

  const entrypoint = parseArgs(raw.entrypoint, 'entrypoint');
  if (!entrypoint.ok) return entrypoint;
  if (entrypoint.value) run.entrypoint = entrypoint.value;

  if (raw.user !== undefined && raw.user !== null && raw.user !== '') {
    if (typeof raw.user !== 'string' || !USER_PATTERN.test(raw.user)) return { ok: false, error: 'user must be a name or id, optionally with a group: app, 1000 or 1000:1000' };
    run.user = raw.user;
  }

  if (raw.workingDir !== undefined && raw.workingDir !== null && raw.workingDir !== '') {
    const dir = raw.workingDir;
    if (typeof dir !== 'string' || !dir.startsWith('/')) return { ok: false, error: 'workingDir must be an absolute directory, like /app' };
    if (dir.length > 200 || dir.includes('\0') || dir.split('/').includes('..')) return { ok: false, error: 'workingDir is not a plain directory' };
    run.workingDir = dir;
  }

  const health = parseHealthcheck(raw.healthcheck);
  if (!health.ok) return health;
  if (health.value) run.healthcheck = health.value;

  return { ok: true, value: run };
}

/** Whether Docker will run a healthcheck we asked for (a `NONE` one switches it off). */
export function hasHealthcheck(run: RunOptions | null | undefined): boolean {
  return Boolean(run?.healthcheck && run.healthcheck.test[0] !== 'NONE');
}

// ── Container groups ──────────────────────────────────────────────────────────

/**
 * A member's name inside its group: the hostname the others reach it by. A DNS
 * label, lower-case, so it means the same to every resolver.
 */
export const SERVICE_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function isServiceName(value: unknown): value is string {
  return typeof value === 'string' && SERVICE_NAME_PATTERN.test(value);
}

/** A group id as it may appear in a Docker network name. */
export function isGroupId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(value);
}

/** The bridge network one group's members share on their node. */
export function groupNetworkFor(groupId: string): string {
  return `nexusinfra-grp-${groupId}`;
}
