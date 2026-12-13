// Installing a node through NexusFleet (#522), the pure half: what the New node
// form says and shows. The component is components/FleetInstallForm.tsx.

import type { FleetInstallInput, FleetJob, FleetJobState } from './api';

/** How often a running job is asked about. */
export const FLEET_POLL_MS = 2_000;

/**
 * The line to run on the new machine, as the user who will be used over SSH.
 * Single-quoted for the shell; a quote inside the key (there is none in a real
 * one) is closed, escaped and reopened, so pasting it can never run anything else.
 */
export function authorizedKeysLine(publicKey: string): string {
  const quoted = `'${publicKey.trim().replace(/'/g, `'\\''`)}'`;
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo ${quoted} >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
}

export interface FleetFormFields {
  address: string;
  user: string;
  port: string;
  name: string;
  location: string;
  /** Only for a freshly installed machine (`fresh`): sent as typed, never trimmed or kept. */
  password: string;
  sudoPassword: string;
}

/**
 * The form as the API takes it: trimmed, blanks left out, the port as a number. With `fresh`
 * (a freshly installed machine, NexusFleet K24) the passwords go along, exactly as typed.
 */
export function fleetInstallInput(fields: FleetFormFields, fresh = false): FleetInstallInput {
  const port = Number(fields.port.trim());
  return {
    address: fields.address.trim(),
    user: fields.user.trim(),
    ...(fields.port.trim() && Number.isFinite(port) ? { port } : {}),
    ...(fields.name.trim() ? { name: fields.name.trim() } : {}),
    ...(fields.location.trim() ? { location: fields.location.trim() } : {}),
    ...(fresh && fields.password ? { password: fields.password } : {}),
    ...(fresh && fields.password && fields.sudoPassword ? { sudoPassword: fields.sudoPassword } : {}),
  };
}

/** What the form needs before it may be sent; null when it is ready. */
export function fleetFormProblem(fields: FleetFormFields, fresh = false): string | null {
  if (!fields.address.trim()) return 'Enter the machine’s IP address or host name.';
  if (!fields.user.trim()) return fresh ? 'Enter the user you log in with on the machine.' : 'Enter the SSH user the key was added for.';
  const port = fields.port.trim();
  if (port && !(/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) return 'The SSH port is a number from 1 to 65535.';
  if (fresh && !fields.password) return 'Enter the password of that user: NexusFleet logs in with it once.';
  return null;
}

export function isFinishedState(state: FleetJobState | undefined): boolean {
  return state === 'succeeded' || state === 'failed';
}

export const STATE_LABEL: Record<FleetJobState, string> = {
  queued: 'Waiting for the runner',
  running: 'Installing',
  succeeded: 'Installed',
  failed: 'Failed',
};

export interface StepRow {
  name: string;
  outcome: string;
  detail: string | null;
}

export interface HostRow {
  host: string;
  success: boolean | null;
  changed: boolean | null;
  step: string | null;
  error: string | null;
  steps: StepRow[];
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : typeof v === 'number' ? String(v) : null);
const pick = (o: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};

/**
 * NexusFleet's InstallResult objects as rows. They come from PowerShell, so the
 * property names are PascalCase; camelCase is read too. Never trusted: anything
 * unexpected is left out rather than shown wrongly.
 */
export function hostRows(results: unknown): HostRow[] {
  if (!Array.isArray(results)) return [];
  return results
    .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object')
    .map((r) => {
      const rawSteps = pick(r, 'Steps', 'steps');
      const steps = (Array.isArray(rawSteps) ? rawSteps : [])
        .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object')
        .map((s) => ({
          name: str(pick(s, 'Name', 'name', 'Step', 'step')) ?? 'step',
          outcome: str(pick(s, 'Outcome', 'outcome', 'Status', 'status', 'Result', 'result')) ?? '',
          detail: str(pick(s, 'Detail', 'detail', 'Error', 'error')),
        }));
      const success = pick(r, 'Success', 'success');
      const changed = pick(r, 'Changed', 'changed');
      return {
        host: str(pick(r, 'Host', 'host')) ?? 'host',
        success: typeof success === 'boolean' ? success : null,
        changed: typeof changed === 'boolean' ? changed : null,
        step: str(pick(r, 'Step', 'step')),
        error: str(pick(r, 'Error', 'error')),
        steps,
      };
    });
}

/**
 * "ubuntu@10.0.0.5" pasted into the address field, as people type it for ssh:
 * the user and the address apart, or null when there is no user in it.
 */
export function splitUserAtHost(address: string): { user: string; address: string } | null {
  const m = /^\s*([^@\s]+)@([^@\s]+)\s*$/.exec(address);
  return m ? { user: m[1], address: m[2] } : null;
}

/** NexusFleet's errors end in "Fix: …"; the two halves apart, so the fix can stand out. */
export function splitFix(text: string): { problem: string; fix: string | null } {
  const at = text.indexOf('Fix:');
  if (at < 0) return { problem: text.trim(), fix: null };
  return { problem: text.slice(0, at).trim(), fix: text.slice(at + 4).trim() || null };
}

const OUTCOME_LABEL: Record<string, string> = {
  Applied: 'done',
  AlreadyDone: 'already in order',
  Failed: 'failed',
  NotRun: 'not reached',
  WouldApply: 'would change',
  RolledBack: 'undone',
};

/** A step's outcome in words; an outcome this panel does not know is shown as NexusFleet named it. */
export function outcomeLabel(outcome: string): string {
  return OUTCOME_LABEL[outcome] ?? outcome;
}

/**
 * The install being followed, as the New node tile shows it (#579): `what` is the
 * machine's address, or "3 machines"; `state` is running until every job is over,
 * then failed when any failed.
 */
export interface InstallSummary {
  what: string;
  state: 'running' | 'succeeded' | 'failed';
}

/** How a step is drawn: its icon and colour in the install dialog's step list. */
export type StepTone = 'done' | 'unchanged' | 'failed' | 'skipped' | 'current';

/**
 * A step's outcome as a tone. A step without an outcome yet is the one NexusFleet is on
 * while the job runs, and one that never got one once it is over. An outcome this panel
 * does not know is drawn as done rather than as a failure it cannot vouch for.
 */
export function stepTone(outcome: string, finished: boolean): StepTone {
  switch (outcome) {
    case 'Failed':
      return 'failed';
    case 'AlreadyDone':
      return 'unchanged';
    case 'NotRun':
    case 'RolledBack':
      return 'skipped';
    case '':
      return finished ? 'skipped' : 'current';
    default:
      return 'done';
  }
}

/**
 * How far the job is, from 0 to 1, for the progress bar: the steps with an outcome over
 * all steps NexusFleet has reported. Null before it reports any — the bar then shows
 * that something is happening without claiming how much.
 */
export function stepProgress(steps: StepRow[], finished: boolean): number | null {
  if (finished) return 1;
  if (steps.length === 0) return null;
  const settled = steps.filter((s) => s.outcome !== '').length;
  return Math.min(0.95, settled / steps.length);
}

/** How long a job has been going, as m:ss (or h:mm:ss). */
export function formatElapsed(fromIso: string | null | undefined, nowMs: number): string | null {
  const from = fromIso ? Date.parse(fromIso) : NaN;
  if (!Number.isFinite(from)) return null;
  const total = Math.max(0, Math.floor((nowMs - from) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** What NexusFleet is doing right now: its newest step and message, or null before the first log line. */
export function progressText(job: FleetJob | null): string | null {
  const p = job?.progress;
  if (p && typeof p.step === 'string' && p.step) {
    return typeof p.message === 'string' && p.message ? `${p.step} — ${p.message}` : p.step;
  }
  return null;
}

/**
 * The jobs this tab is following, kept so hiding the dialog (or reloading) does not
 * lose them. A list since several machines can be installed at once (#579); an entry
 * from before that — one job, not in a list — is read as a list of one.
 */
const RUNNING_JOB_KEY = 'nexusinfra.fleetInstallJob';

export interface RememberedJob {
  jobId: string;
  address: string;
}

const isRemembered = (v: unknown): v is RememberedJob =>
  Boolean(v) && typeof (v as RememberedJob).jobId === 'string' && typeof (v as RememberedJob).address === 'string';

export function rememberJobs(jobs: RememberedJob[], storage: Storage | undefined = globalThis.sessionStorage): void {
  try {
    if (jobs.length === 0) storage?.removeItem(RUNNING_JOB_KEY);
    else storage?.setItem(RUNNING_JOB_KEY, JSON.stringify(jobs.map(({ jobId, address }) => ({ jobId, address }))));
  } catch {
    // No storage (private mode, full): the jobs just are not resumed.
  }
}

export function rememberedJobs(storage: Storage | undefined = globalThis.sessionStorage): RememberedJob[] {
  try {
    const raw = storage?.getItem(RUNNING_JOB_KEY);
    const v: unknown = raw ? JSON.parse(raw) : null;
    const list = Array.isArray(v) ? v : v ? [v] : [];
    return list.filter(isRemembered).map(({ jobId, address }) => ({ jobId, address }));
  } catch {
    return [];
  }
}

export function forgetJobs(storage: Storage | undefined = globalThis.sessionStorage): void {
  try {
    storage?.removeItem(RUNNING_JOB_KEY);
  } catch {
    // Nothing to forget.
  }
}

/** The most machines one install takes; the orchestrator's MAX_INSTALL_BATCH. */
export const MAX_MACHINES = 10;

export interface MachineLine {
  address: string;
  user?: string;
  name?: string;
}

/**
 * The Several machines box (#579): one machine per line, `[user@]address [name]`, as
 * NexusFleet's own text file takes them — empty lines and `#` comments skipped.
 * Problems name the line; the orchestrator checks every field again.
 */
export function parseMachineList(text: string): { machines: MachineLine[]; problems: string[] } {
  const machines: MachineLine[] = [];
  const problems: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) return;
    const [target, name, ...rest] = line.split(/\s+/);
    if (rest.length) {
      problems.push(`Line ${i + 1}: one machine per line — an address and, if you like, a name.`);
      return;
    }
    const split = splitUserAtHost(target);
    machines.push({ address: split ? split.address : target, ...(split ? { user: split.user } : {}), ...(name ? { name } : {}) });
  });
  if (machines.length > MAX_MACHINES) problems.push(`At most ${MAX_MACHINES} machines at once — this list has ${machines.length}.`);
  const seen = new Set<string>();
  for (const m of machines) {
    const key = m.address.toLowerCase();
    if (seen.has(key)) problems.push(`${m.address} is in the list twice.`);
    seen.add(key);
  }
  return { machines, problems };
}

/** How a set of followed jobs is doing, for the dialog's heading and the New node tile. */
export function batchCounts(states: Array<FleetJobState | 'refused' | undefined>): { total: number; installed: number; failed: number; open: number } {
  const installed = states.filter((s) => s === 'succeeded').length;
  const failed = states.filter((s) => s === 'failed' || s === 'refused').length;
  return { total: states.length, installed, failed, open: states.length - installed - failed };
}

