import { describe, it, expect, beforeEach } from 'vitest';
import { InMemoryRepository } from './repository.js';
import { selectDue, tickSchedules, type ScheduleActions } from './scheduler.js';
import type { ServerScheduleRecord } from './types.js';

const base: ServerScheduleRecord = {
  id: 's1',
  deploymentId: 'dep-1',
  name: 'Nightly',
  cron: '0 4 * * *',
  timezone: 'UTC',
  action: 'backup',
  enabled: true,
  lastRunAt: null,
  createdAt: '2026-07-01T00:00:00.000Z',
};
const at4am = new Date('2026-07-24T04:00:00Z');

describe('selectDue', () => {
  it('includes an enabled, matching, not-yet-run-this-minute schedule', () => {
    expect(selectDue([base], at4am).map((s) => s.id)).toEqual(['s1']);
  });

  it('excludes disabled schedules', () => {
    expect(selectDue([{ ...base, enabled: false }], at4am)).toEqual([]);
  });

  it('excludes a schedule already run this minute', () => {
    expect(selectDue([{ ...base, lastRunAt: '2026-07-24T04:00:30.000Z' }], at4am)).toEqual([]);
    // A run in a previous minute does not exclude it.
    expect(selectDue([{ ...base, lastRunAt: '2026-07-24T03:00:00.000Z' }], at4am).map((s) => s.id)).toEqual(['s1']);
  });
});

describe('tickSchedules', () => {
  let repo: InMemoryRepository;
  let calls: string[];
  const actions: ScheduleActions = {
    restart: async (id) => void calls.push(`restart:${id}`),
    backup: async (id) => void calls.push(`backup:${id}`),
    update: async (id) => void calls.push(`update:${id}`),
  };

  beforeEach(() => {
    repo = new InMemoryRepository();
    calls = [];
  });

  it('runs a due schedule and stamps lastRunAt so it will not re-run the same minute', async () => {
    const s = await repo.createSchedule({ deploymentId: 'dep-1', name: 'Nightly', cron: '0 4 * * *', action: 'backup' });

    const ran = await tickSchedules(repo, at4am, actions);
    expect(ran.map((r) => r.id)).toEqual([s.id]);
    expect(calls).toEqual(['backup:dep-1']);
    expect((await repo.getSchedule(s.id))?.lastRunAt).toBe(at4am.toISOString());

    // A second tick in the same minute is a no-op.
    calls = [];
    expect(await tickSchedules(repo, at4am, actions)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('runs a scheduled image update (#239)', async () => {
    await repo.createSchedule({ deploymentId: 'dep-1', name: 'Weekly update', cron: '0 4 * * *', action: 'update' });
    await tickSchedules(repo, at4am, actions);
    expect(calls).toEqual(['update:dep-1']);
  });

  it('keeps running other schedules when one action throws', async () => {
    await repo.createSchedule({ deploymentId: 'boom', name: 'Restart', cron: '0 4 * * *', action: 'restart' });
    await repo.createSchedule({ deploymentId: 'ok', name: 'Backup', cron: '0 4 * * *', action: 'backup' });
    const flaky: ScheduleActions = {
      restart: async () => { throw new Error('nope'); },
      backup: async (id) => void calls.push(`backup:${id}`),
      update: async (id) => void calls.push(`update:${id}`),
    };
    const ran = await tickSchedules(repo, at4am, flaky);
    expect(ran).toHaveLength(2);
    expect(calls).toEqual(['backup:ok']); // the backup still ran
  });
});

describe('group schedules (group extras)', () => {
  it('runs a due group schedule through the group action, once per minute', async () => {
    const repo = new InMemoryRepository();
    const group = await repo.createGroup({ name: 'stack', userId: 'u', nodeId: 'n' });
    await repo.createGroupSchedule({ groupId: group.id, name: 'Nightly', cron: '0 4 * * *', action: 'restart' });
    await repo.createGroupSchedule({ groupId: group.id, name: 'Off', cron: '0 4 * * *', action: 'stop', enabled: false });
    const ran: string[] = [];
    const actions: ScheduleActions = { restart: async () => {}, backup: async () => {}, update: async () => {}, group: async (id, action) => void ran.push(`${action}:${id}`) };
    await tickSchedules(repo, at4am, actions);
    await tickSchedules(repo, at4am, actions);
    expect(ran).toEqual([`restart:${group.id}`]);
  });
});

// Schedules used to run on UTC only, so "04:00" in the panel was 05:00 or 06:00
// in Brussels depending on the season.
describe('selectDue in a time zone', () => {
  const brussels: ServerScheduleRecord = { ...base, timezone: 'Europe/Brussels' };

  it('fires at 04:00 Brussels time in summer and in winter', () => {
    expect(selectDue([brussels], new Date('2026-07-24T02:00:00Z'))).toHaveLength(1); // CEST, UTC+2
    expect(selectDue([brussels], new Date('2026-01-15T03:00:00Z'))).toHaveLength(1); // CET, UTC+1
    expect(selectDue([brussels], new Date('2026-07-24T04:00:00Z'))).toHaveLength(0); // 06:00 there
  });

  it('runs once when daylight saving ends and 02:30 happens twice', () => {
    const twoThirty: ServerScheduleRecord = { ...brussels, cron: '30 2 * * *' };
    // 25 Oct 2026: 02:30 CEST is 00:30Z, then the clock goes back and 02:30 CET is 01:30Z.
    const first = new Date('2026-10-25T00:30:00Z');
    const second = new Date('2026-10-25T01:30:00Z');
    expect(selectDue([twoThirty], first)).toHaveLength(1);
    const ran = { ...twoThirty, lastRunAt: first.toISOString() };
    expect(selectDue([ran], second)).toHaveLength(0);
    // And the next day it runs again.
    expect(selectDue([ran], new Date('2026-10-26T01:30:00Z'))).toHaveLength(1);
  });

  it('treats a schedule from before time zones as UTC', () => {
    const old = { ...base, timezone: '' };
    expect(selectDue([old], at4am)).toHaveLength(1);
  });
});
