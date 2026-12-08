import { cronMatches, wallClock } from './cron.js';
import type { GroupScheduleRecord, Repository, ServerScheduleRecord } from './types.js';

// The recurring-task runner (#111). `selectDue` is pure so scheduling decisions are
// unit-tested; `tickSchedules` runs the due actions and stamps lastRunAt;
// `startScheduler` polls once a minute. Actions are injected so the loop stays
// decoupled from how a restart/backup is actually performed.

export interface ScheduleActions {
  restart(deploymentId: string): Promise<void>;
  backup(deploymentId: string): Promise<void>;
  /** Pull the image afresh and recreate a running server from it (#239). */
  update(deploymentId: string): Promise<void>;
  /** A whole group's start, stop, restart or backup (group extras); absent, group schedules wait. */
  group?(groupId: string, action: string): Promise<void>;
}

/** What deciding whether a schedule is due needs: a server's and a group's alike. */
type Timed = Pick<ServerScheduleRecord, 'cron' | 'timezone' | 'enabled' | 'lastRunAt'>;

/** The minute `date` shows on a clock in `timeZone`, as a comparable key. */
function wallMinute(date: Date, timeZone: string): string {
  const c = wallClock(date, timeZone);
  return `${c.month}-${c.day} ${c.hour}:${c.minute}`;
}

/**
 * Enabled schedules whose cron fires at `now`, in each schedule's time zone, and
 * that haven't already run in this minute of that clock. Compared on the wall
 * clock rather than in UTC: when daylight saving ends, 02:30 happens twice, an
 * hour apart, and a 02:30 schedule runs once. (When it starts, 02:30 does not
 * happen at all, and neither does the schedule that day — as with cron.)
 */
export function selectDue<T extends Timed>(schedules: T[], now: Date): T[] {
  return schedules.filter((s) => {
    const tz = s.timezone || 'UTC';
    if (!s.enabled || !cronMatches(s.cron, now, tz)) return false;
    if (!s.lastRunAt) return true;
    const last = new Date(s.lastRunAt);
    // Within the last ~day and on the same wall-clock minute: this occurrence already ran.
    return !(now.getTime() - last.getTime() < 26 * 3_600_000 && wallMinute(last, tz) === wallMinute(now, tz));
  });
}

/** Perform one schedule's action; unknown actions are ignored. */
export async function runScheduleAction(actions: ScheduleActions, schedule: ServerScheduleRecord): Promise<void> {
  if (schedule.action === 'restart') await actions.restart(schedule.deploymentId);
  else if (schedule.action === 'backup') await actions.backup(schedule.deploymentId);
  else if (schedule.action === 'update') await actions.update(schedule.deploymentId);
}

/** Run every due schedule once, stamping lastRunAt. Returns the schedules that ran. */
export async function tickSchedules(repo: Repository, now: Date, actions: ScheduleActions): Promise<ServerScheduleRecord[]> {
  const due = selectDue(await repo.listAllSchedules(), now);
  for (const s of due) {
    try {
      await runScheduleAction(actions, s);
    } catch {
      // A failing schedule must not stop the others; it retries next match.
    }
    await repo.updateSchedule(s.id, { lastRunAt: now.toISOString() });
  }
  if (actions.group) await tickGroupSchedules(repo, now, actions.group);
  return due;
}

/** The groups' schedules, the same way: each due one once, a failure retried at its next match. */
export async function tickGroupSchedules(repo: Repository, now: Date, run: NonNullable<ScheduleActions['group']>): Promise<GroupScheduleRecord[]> {
  const due = selectDue(await repo.listAllGroupSchedules(), now);
  for (const s of due) {
    try {
      await run(s.groupId, s.action);
    } catch {
      // As a server's: the others still run.
    }
    await repo.updateGroupSchedule(s.id, { lastRunAt: now.toISOString() });
  }
  return due;
}

/** Start the minute poll. Returns a stop function. */
export function startScheduler(repo: Repository, actions: ScheduleActions, intervalMs = 60_000): () => void {
  const handle = setInterval(() => {
    void tickSchedules(repo, new Date(), actions).catch(() => {});
  }, intervalMs);
  return () => clearInterval(handle);
}
