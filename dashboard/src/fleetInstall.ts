// Installing a node through NexusFleet (#522), the pure half: what the New node
// form says and shows. The component is components/FleetInstallForm.tsx.

import type { FleetInstallInput, FleetJobState } from './api';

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
}

/** The form as the API takes it: trimmed, blanks left out, the port as a number. */
export function fleetInstallInput(fields: FleetFormFields): FleetInstallInput {
  const port = Number(fields.port.trim());
  return {
    address: fields.address.trim(),
    user: fields.user.trim(),
    ...(fields.port.trim() && Number.isFinite(port) ? { port } : {}),
    ...(fields.name.trim() ? { name: fields.name.trim() } : {}),
    ...(fields.location.trim() ? { location: fields.location.trim() } : {}),
  };
}

/** What the form needs before it may be sent; null when it is ready. */
export function fleetFormProblem(fields: FleetFormFields): string | null {
  if (!fields.address.trim()) return 'Enter the machine’s IP address or host name.';
  if (!fields.user.trim()) return 'Enter the SSH user the key was added for.';
  const port = fields.port.trim();
  if (port && !(/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) return 'The SSH port is a number from 1 to 65535.';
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
