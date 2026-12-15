import { describe, it, expect } from 'vitest';
import type { DeploymentView, GroupMember, ServerGroup } from './api';
import { boxSlot, dropPlan, groupRows, moveBox, orderBoxes, UNASSIGNED_BOX, groupTabs, sumLiveStats, describeStartAfter, inStartOrder, joinArgs, portsLabel, runFormOf, runLine, runningCount, runOptionsOf, splitArgs, suggestServiceName } from './groupView';

const member = (id: string, serviceName: string, startAfter: GroupMember['startAfter'] = [], status: GroupMember['status'] = 'stopped'): GroupMember => ({
  id, name: id, serviceName, startAfter, status, health: null, hasHealthcheck: false, ports: {}, nodeId: 'n1',
});

describe('group wording', () => {
  it('counts what runs', () => {
    expect(runningCount({ members: [member('a', 'a', [], 'running'), member('b', 'b', [], 'pending'), member('c', 'c')] })).toBe('1/3 running');
  });

  it('lists members in start order, the rest by name, and survives a cycle', () => {
    const ordered = inStartOrder([member('w', 'web', [{ service: 'db', condition: 'healthy' }]), member('d', 'db'), member('c', 'cache')]);
    expect(ordered.map((m) => m.serviceName)).toEqual(['cache', 'db', 'web']);
    const cycle = inStartOrder([member('a', 'a', [{ service: 'b', condition: 'started' }]), member('b', 'b', [{ service: 'a', condition: 'started' }])]);
    expect(cycle).toHaveLength(2);
  });

  it('says a start order the way the dropdowns do', () => {
    expect(describeStartAfter([{ service: 'db', condition: 'healthy' }, { service: 'cache', condition: 'started' }])).toBe('db is healthy, cache starts');
  });

  it('writes ports compactly', () => {
    expect(portsLabel({ '8080': '80', '25565': '25565' })).toBe('8080→80, 25565');
    expect(portsLabel(undefined)).toBe('');
  });

  it('says what a run is doing, or why it stopped', () => {
    const base = { startedAt: '', finishedAt: null, error: null, step: null };
    expect(runLine(null)).toBeNull();
    expect(runLine({ ...base, action: 'start', state: 'running', step: 'db' })).toBe('Starting: db…');
    expect(runLine({ ...base, action: 'start', state: 'failed', error: 'db was not healthy within 120 s' })).toBe('Start stopped: db was not healthy within 120 s');
    expect(runLine({ ...base, action: 'stop', state: 'done' })).toBeNull();
    expect(runLine({ ...base, action: 'restore', state: 'running', step: 'web' })).toBe('Restoring: web…');
    expect(runLine({ ...base, action: 'restore', state: 'failed', error: 'web could not be restored' })).toBe('Restore stopped: web could not be restored');
  });

  it('suggests a hostname from a name', () => {
    expect(suggestServiceName('My Postgres DB!')).toBe('my-postgres-db');
    expect(suggestServiceName('--x--')).toBe('x');
  });
});

describe('run options form', () => {
  it('splits and joins arguments with quotes', () => {
    expect(splitArgs(`node server.js --name "my app" 'a b' x\\ y ""`)).toEqual(['node', 'server.js', '--name', 'my app', 'a b', 'x y', '']);
    expect(splitArgs('"open')).toHaveProperty('error');
    const args = ['sh', '-c', "echo 'hi' there", ''];
    expect(splitArgs(joinArgs(args))).toEqual(args);
  });

  it('round-trips run options, keeping an unchanged healthcheck as stored', () => {
    const run = { command: ['--port', '80'], user: '1000:1000', workingDir: '/app', healthcheck: { test: ['CMD', 'pg_isready', '-U', 'app'], intervalSec: 5, retries: 3 } };
    expect(runOptionsOf(runFormOf(run), run)).toEqual(run);
  });

  it('runs a typed healthcheck through the shell, and refuses a bad number', () => {
    const form = { ...runFormOf(undefined), health: 'curl -f http://localhost/', intervalSec: '10' };
    expect(runOptionsOf(form, undefined)).toEqual({ healthcheck: { test: ['CMD-SHELL', 'curl -f http://localhost/'], intervalSec: 10 } });
    expect(runOptionsOf({ ...form, retries: 'two' }, undefined)).toHaveProperty('error');
    expect(runOptionsOf(runFormOf(undefined), undefined)).toEqual({});
  });
});

describe('groupTabs (group extras)', () => {
  const allowed = { start: true, stop: true, restart: true, edit: true, delete: true, stats: true, logs: true, backups: true, schedules: true };
  const members = [{ id: 'm1' }] as never[];
  it('offers every tab to someone allowed everything', () => {
    expect(groupTabs({ allowed, members })).toEqual(['servers', 'stats', 'logs', 'backups', 'schedules', 'environment']);
  });
  it('offers only what allowed says, and environment names to a viewer when there are some', () => {
    const viewer = { start: false, stop: false, restart: false, edit: false, delete: false, stats: true, logs: true };
    expect(groupTabs({ allowed: viewer, members })).toEqual(['servers', 'stats', 'logs']);
    expect(groupTabs({ allowed: viewer, members, envKeys: ['TZ'] })).toEqual(['servers', 'stats', 'logs', 'environment']);
  });
  it('has nothing to chart, tail or back up in an empty group', () => {
    expect(groupTabs({ allowed, members: [] })).toEqual(['servers', 'schedules', 'environment']);
  });
});

describe('sumLiveStats (group extras)', () => {
  const live = (cpu: number, limit: number | null, mem: number, memLimit: number, memLimited = true) => ({
    sample: { cpuPercent: cpu, cpuLimitCores: limit, memUsedMb: mem, memLimitMb: memLimit, memLimited, memPercent: 0, rxKb: 10, txKb: 5 },
    netKb: 3,
  });
  it('adds the members up, limits only when every member has one', () => {
    expect(sumLiveStats([live(50, 1, 100, 512), live(150, 2, 200, 1024)])).toEqual({ cpuPercent: 200, cpuLimitCores: 3, memUsedMb: 300, memLimitMb: 1536, memLimited: true, netKb: 6, rxKb: 20, txKb: 10 });
    expect(sumLiveStats([live(50, 1, 100, 512), live(10, null, 50, 8000, false)])).toMatchObject({ cpuLimitCores: null, memLimited: false, memLimitMb: 0 });
    expect(sumLiveStats([])).toBeNull();
  });
});

describe('Servers page boxes', () => {
  it('orders boxes as saved, new groups before Unassigned, gone ones dropped', () => {
    expect(orderBoxes(['a', 'b'], undefined)).toEqual(['a', 'b', UNASSIGNED_BOX]);
    expect(orderBoxes(['a', 'b', 'c'], ['b', 'gone', UNASSIGNED_BOX, 'a'])).toEqual(['b', 'c', UNASSIGNED_BOX, 'a']);
    expect(orderBoxes([], [UNASSIGNED_BOX])).toEqual([UNASSIGNED_BOX]);
  });

  it('moves one box to a place', () => {
    expect(moveBox(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b']);
    expect(moveBox(['a', 'b', 'c'], 'a', 9)).toEqual(['b', 'c', 'a']);
    const same = ['a', 'b'];
    expect(moveBox(same, 'a', 0)).toBe(same);
  });

  it('lands a dragged box after every other box whose middle is above the pointer', () => {
    // The other boxes' middles at 100, 300 and 500 (page coordinates).
    expect(boxSlot([100, 300, 500], 50)).toBe(0);
    expect(boxSlot([100, 300, 500], 301)).toBe(2);
    expect(boxSlot([100, 300, 500], 900)).toBe(3);
    // The preview draws the boxes where the drop would put them.
    expect(moveBox(['a', 'b', 'c', 'd'], 'a', boxSlot([100, 300, 500], 301))).toEqual(['b', 'c', 'a', 'd']);
  });

  it('lists a group as rows in start order, leaving out what the filter dropped', () => {
    const member = (id: string, serviceName: string, after: string[] = []) =>
      ({ id, name: id, serviceName, startAfter: after.map((service) => ({ service, condition: 'started' })), status: 'running', health: null, hasHealthcheck: false, ports: {}, nodeId: 'n1' }) as GroupMember;
    const rows = [{ id: 'web' }, { id: 'db' }] as DeploymentView[];
    expect(groupRows({ members: [member('web', 'web', ['db']), member('db', 'db'), member('cache', 'cache')] }, rows).map((r) => r.id)).toEqual(['db', 'web']);
  });

  it('says what a drop does', () => {
    const group = { id: 'g1', userId: 'u1', nodeId: 'n1', allowed: { edit: true } } as ServerGroup;
    const server = { groupId: null, nodeId: 'n1', userId: 'u1', status: 'stopped', role: 'owner' } as DeploymentView;
    expect(dropPlan(server, group, false)).toEqual({ kind: 'join' });
    expect(dropPlan({ ...server, groupId: 'g1' }, group, false)).toEqual({ kind: 'none' });
    expect(dropPlan({ ...server, groupId: 'g1' }, UNASSIGNED_BOX, false)).toEqual({ kind: 'leave' });
    expect(dropPlan(server, UNASSIGNED_BOX, false)).toEqual({ kind: 'none' });
    expect(dropPlan({ ...server, nodeId: 'n2' }, group, true)).toEqual({ kind: 'move', to: 'n1' });
    expect(dropPlan({ ...server, nodeId: 'n2' }, group, false).kind).toBe('refused');
    expect(dropPlan({ ...server, userId: 'u2' }, group, true).kind).toBe('refused');
    expect(dropPlan({ ...server, role: 'operator' }, group, true).kind).toBe('refused');
    expect(dropPlan(server, { ...group, allowed: { ...group.allowed, edit: false } }, true).kind).toBe('refused');
  });
});
