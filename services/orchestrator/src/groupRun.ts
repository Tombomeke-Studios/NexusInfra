// Starting and stopping a container group as one (container groups).
//
// A start goes member by member in start order (groups.ts), through the same
// start every member's own button uses — credit, ports and home node checked
// as ever — and waits for each to run, or to be healthy when a later member
// asks for that, before the next. A step that fails or takes too long ends the
// sequence: what started keeps running, and the group reads as partial. A stop
// goes in reverse; a restart is a stop, then a start.
//
// Runs in the background like a migration (migrate.ts): the route answers once
// the run is planned. One run per group at a time; a member's own controls are
// not locked, and nothing a member does cascades to the others.
//
// A restore of a group backup (groupBackups.ts) is a run too: the agent restores
// into a running container, so it starts what is not running (in order),
// restores each member's part (in reverse order), then restarts the group so
// every member comes up on its restored data in start order.

import { DEFAULT_STEP_TIMEOUT_MS, isReady, readinessFor, startOrder, type OrderMember } from './groups.js';
import type { DeploymentDetail, Repository, ServerBackupRecord } from './types.js';

export type GroupAction = 'start' | 'stop' | 'restart';
export const GROUP_ACTIONS: GroupAction[] = ['start', 'stop', 'restart'];
/** What a run does: one of the controls, or restoring a group backup. */
export type GroupRunAction = GroupAction | 'restore';

export interface ControlOutcome {
  status: number;
  body: unknown;
}

export interface GroupRunDeps {
  repo: Repository;
  /** The member's own start and stop (api.ts `controls`). */
  start(detail: DeploymentDetail): Promise<ControlOutcome>;
  stop(detail: DeploymentDetail): Promise<ControlOutcome>;
  /** Restore one member's part of a group backup into its running container. */
  restore?(detail: DeploymentDetail, part: ServerBackupRecord): Promise<void>;
  /** How long one start step waits; 120 s by default. */
  stepTimeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The last run of a group, for the panel: what it is doing, or how it ended. */
export interface GroupRunState {
  action: GroupRunAction;
  state: 'running' | 'done' | 'failed';
  /** The member it is on, by service name. */
  step: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export type GroupRunPlan = { ok: true; run: () => Promise<void> } | { ok: false; status: number; error: string };

/**
 * Runs per group, current or last. One orchestrator process owns a run from
 * start to end, as a migration's lock (migrate.ts), so the process holds them.
 */
const runs = new Map<string, GroupRunState>();

const outcomeError = (outcome: ControlOutcome) => String((outcome.body as { error?: unknown } | null)?.error ?? `status ${outcome.status}`);

export function createGroupRunner(deps: GroupRunDeps) {
  const { repo } = deps;
  const stepTimeoutMs = deps.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? 1000;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  class StepFailed extends Error {}

  async function members(groupId: string): Promise<Array<DeploymentDetail & OrderMember>> {
    const ids = (await repo.listDeployments()).filter((d) => d.groupId === groupId).map((d) => d.id);
    const details = await Promise.all(ids.map((id) => repo.getDeployment(id)));
    return details.filter((d): d is DeploymentDetail => d !== null);
  }

  /** Poll one member until `done` says so; a member that is gone counts as done. */
  async function waitFor(id: string, timeoutMs: number, done: (d: DeploymentDetail) => boolean | string): Promise<void> {
    const until = now() + timeoutMs;
    for (;;) {
      const d = await repo.getDeployment(id);
      if (!d) return;
      const verdict = done(d);
      if (verdict === true) return;
      if (typeof verdict === 'string') throw new StepFailed(verdict);
      if (now() >= until) throw new StepFailed('timeout');
      await sleep(pollMs);
    }
  }

  async function startAll(groupId: string, state: GroupRunState): Promise<void> {
    const all = await members(groupId);
    const order = startOrder(all);
    if (!order.ok) throw new StepFailed(`the start order is a cycle: ${order.cycle.join(', ')}`);
    for (const id of order.order) {
      const member = all.find((m) => m.id === id)!;
      const name = member.serviceName ?? member.name;
      state.step = name;
      const readiness = readinessFor(member, all);
      const current = await repo.getDeployment(id);
      if (!current) continue;
      if (current.status !== 'running' && current.status !== 'pending') {
        const outcome = await deps.start(current);
        if (outcome.status >= 300) throw new StepFailed(`${name} did not start: ${outcomeError(outcome)}`);
      }
      const seconds = Math.round(stepTimeoutMs / 1000);
      try {
        await waitFor(id, stepTimeoutMs, (d) => {
          if (isReady(d, readiness)) return true;
          if (d.status !== 'running' && d.status !== 'pending') return `${name} ${d.status} while starting`;
          return false;
        });
      } catch (err) {
        if (err instanceof StepFailed && err.message === 'timeout') {
          throw new StepFailed(readiness === 'healthy' ? `${name} was not healthy within ${seconds} s` : `${name} was not running within ${seconds} s`);
        }
        throw err;
      }
    }
  }

  async function stopAll(groupId: string, state: GroupRunState): Promise<void> {
    const all = await members(groupId);
    const order = startOrder(all);
    // A cycle has no reverse order; stopping still has to be possible, so by name.
    const ids = order.ok ? [...order.order].reverse() : all.map((m) => m.id);
    for (const id of ids) {
      const member = all.find((m) => m.id === id)!;
      const name = member.serviceName ?? member.name;
      state.step = name;
      let current = await repo.getDeployment(id);
      if (!current) continue;
      // Waiting for its container before it can be stopped.
      if (current.status === 'pending') {
        await waitFor(id, stepTimeoutMs, (d) => d.status !== 'pending').catch(() => undefined);
        current = await repo.getDeployment(id);
        if (!current) continue;
      }
      if (current.status !== 'running') continue;
      const outcome = await deps.stop(current);
      if (outcome.status >= 300) throw new StepFailed(`${name} did not stop: ${outcomeError(outcome)}`);
      // It gets its own shutdown time, and some for Docker.
      const timeout = Math.max(stepTimeoutMs, ((current.stopTimeoutSec ?? 10) + 30) * 1000);
      try {
        await waitFor(id, timeout, (d) => d.status !== 'running' && d.status !== 'pending');
      } catch {
        throw new StepFailed(`${name} did not stop within ${Math.round(timeout / 1000)} s`);
      }
    }
  }

  async function restoreAll(groupId: string, state: GroupRunState, groupBackupId: string): Promise<void> {
    const parts = await repo.listGroupBackupParts(groupBackupId);
    const all = await members(groupId);
    const order = startOrder(all);
    const ids = order.ok ? [...order.order].reverse() : all.map((m) => m.id);
    for (const id of ids) {
      const part = parts.find((p) => p.deploymentId === id);
      if (!part) continue;
      const member = all.find((m) => m.id === id)!;
      const name = member.serviceName ?? member.name;
      state.step = name;
      const current = await repo.getDeployment(id);
      if (!current) continue;
      try {
        await deps.restore!(current, part);
      } catch (err) {
        throw new StepFailed(`${name} could not be restored: ${err instanceof Error ? err.message : String(err)}`);
      }
      await repo.appendDeploymentEvent(id, 'backup-restored', `restored from the group's backup of ${part.createdAt}`);
    }
  }

  /**
   * Check that a run can begin and hand it back, so the route can answer at once.
   * Refused while the group already runs one, or when it has nothing to act on.
   */
  async function plan(groupId: string, action: GroupRunAction, opts: { groupBackupId?: string } = {}): Promise<GroupRunPlan> {
    if (runs.get(groupId)?.state === 'running') return { ok: false, status: 409, error: 'this group is already starting or stopping' };
    const all = await members(groupId);
    if (!all.length) return { ok: false, status: 409, error: 'this group has no servers' };
    if (action === 'restore' && (!opts.groupBackupId || !deps.restore)) return { ok: false, status: 400, error: 'a restore names a group backup' };
    if (action !== 'stop') {
      const order = startOrder(all);
      if (!order.ok) return { ok: false, status: 409, error: `the start order is a cycle: ${order.cycle.join(', ')}` };
    }
    const state: GroupRunState = { action, state: 'running', step: null, error: null, startedAt: new Date(now()).toISOString(), finishedAt: null };
    runs.set(groupId, state);
    return {
      ok: true,
      run: async () => {
        try {
          if (action === 'restore') {
            await startAll(groupId, state);
            await restoreAll(groupId, state, opts.groupBackupId as string);
          }
          if (action !== 'start') await stopAll(groupId, state);
          if (action !== 'stop') await startAll(groupId, state);
          state.state = 'done';
          state.step = null;
        } catch (err) {
          state.state = 'failed';
          state.error = err instanceof Error ? err.message : String(err);
          // Said on the member it stopped at, where its own trail is read.
          const at = (await members(groupId)).find((m) => (m.serviceName ?? m.name) === state.step);
          if (at) await repo.appendDeploymentEvent(at.id, 'group-stopped', `the group's ${action} stopped here: ${state.error}`).catch(() => undefined);
        } finally {
          state.finishedAt = new Date(now()).toISOString();
        }
      },
    };
  }

  return {
    plan,
    /** The group's current or last run; null when none ran since this process started. */
    stateOf: (groupId: string): GroupRunState | null => runs.get(groupId) ?? null,
    isRunning: (groupId: string): boolean => runs.get(groupId)?.state === 'running',
    forget: (groupId: string) => void runs.delete(groupId),
  };
}

export type GroupRunner = ReturnType<typeof createGroupRunner>;
