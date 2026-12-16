import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { ContainerStats, ServerGroup } from '../api';
import { GroupBackupsTab, GroupEnvironmentTab, GroupLogsTab, GroupSchedulesTab, GroupStatsTab } from './GroupTabs';
import { ToastProvider } from './Toast';
import { DialogProvider } from './Dialog';
import userEvent from '@testing-library/user-event';

// The group page's extra tabs, against a mocked API client.

const streamStats = vi.fn();
const streamLogs = vi.fn();
const api = {
  listGroupBackups: vi.fn(), createGroupBackup: vi.fn(), restoreGroupBackup: vi.fn(), deleteGroupBackup: vi.fn(),
  setGroupEnv: vi.fn(), groupAction: vi.fn(),
  listGroupSchedules: vi.fn(), createGroupSchedule: vi.fn(), updateGroupSchedule: vi.fn(), runGroupSchedule: vi.fn(), deleteGroupSchedule: vi.fn(),
};
const getGroupHistory = vi.fn();
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  streamStats: (...args: unknown[]) => streamStats(...args),
  streamLogs: (...args: unknown[]) => streamLogs(...args),
  listGroupBackups: (...args: unknown[]) => api.listGroupBackups(...args),
  createGroupBackup: (...args: unknown[]) => api.createGroupBackup(...args),
  restoreGroupBackup: (...args: unknown[]) => api.restoreGroupBackup(...args),
  deleteGroupBackup: (...args: unknown[]) => api.deleteGroupBackup(...args),
  listGroupSchedules: (...args: unknown[]) => api.listGroupSchedules(...args),
  setGroupEnv: (...args: unknown[]) => api.setGroupEnv(...args),
  groupAction: (...args: unknown[]) => api.groupAction(...args),
  createGroupSchedule: (...args: unknown[]) => api.createGroupSchedule(...args),
  updateGroupSchedule: (...args: unknown[]) => api.updateGroupSchedule(...args),
  runGroupSchedule: (...args: unknown[]) => api.runGroupSchedule(...args),
  deleteGroupSchedule: (...args: unknown[]) => api.deleteGroupSchedule(...args),
  getGroupHistory: (...args: unknown[]) => getGroupHistory(...args),
}));

const member = (id: string, serviceName: string, status = 'running') => ({
  id, name: `${serviceName}-server`, serviceName, startAfter: [], status, health: null, hasHealthcheck: false, ports: {}, nodeId: 'n1',
});
const ALL = { start: true, stop: true, restart: true, edit: true, delete: true, stats: true, logs: true, backups: true, schedules: true };
const GROUP = { id: 'g1', name: 'Fluxer', userId: 'u1', nodeId: 'n1', createdAt: '', status: 'partial', allowed: ALL, run: null, members: [member('m1', 'web'), member('m2', 'db'), member('m3', 'cache', 'stopped')] } as ServerGroup;

const stats = (cpu: number, mem: number): ContainerStats => ({ cpuPercent: cpu, cpuLimitCores: 1, memUsedMb: mem, memLimitMb: 1024, memLimited: true, memPercent: 0, rxKb: 0, txKb: 0 });

beforeEach(() => {
  streamStats.mockReset();
  getGroupHistory.mockReset();
  getGroupHistory.mockResolvedValue({ range: '1h', bucketMinutes: 1, from: new Date(Date.now() - 3600_000).toISOString(), to: new Date().toISOString(), points: [], members: [{ deploymentId: 'm1', name: 'web', points: [] }] });
});

describe('GroupStatsTab', () => {
  it("adds up the running servers' live figures and lists each on a line", async () => {
    streamStats.mockImplementation((id: string, onStats: (s: ContainerStats) => void) => {
      onStats(id === 'm1' ? stats(50, 256) : stats(25, 512));
      return new Promise(() => undefined);
    });
    render(<GroupStatsTab group={GROUP} />);
    // Only the running ones are watched.
    expect(streamStats.mock.calls.map((c) => c[0]).sort()).toEqual(['m1', 'm2']);
    expect(await screen.findByText('0.8 / 2 cores')).toBeInTheDocument();
    const rows = within(screen.getByRole('list', { name: 'Per server' })).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent?.split(' ')[0])).toEqual(['db0.3', 'web0.5']);
    // The stored history, with a fold per server.
    expect(await screen.findByText('web', { selector: 'summary .mono' })).toBeInTheDocument();
  });
});

describe('GroupLogsTab', () => {
  it("merges the running servers' logs, each line tagged, and hides a server's lines with its box", async () => {
    streamLogs.mockImplementation((id: string, onLine: (l: string) => void) => {
      onLine(id === 'm1' ? 'GET / 200' : 'ready to accept connections');
      return new Promise(() => undefined);
    });
    render(<GroupLogsTab group={GROUP} />);
    const log = await screen.findByRole('log', { name: 'Group output' });
    expect(within(log).getByText('GET / 200')).toBeInTheDocument();
    expect(log.textContent).toContain('db ready to accept connections');
    await userEvent.click(screen.getByRole('checkbox', { name: 'web' }));
    expect(within(log).queryByText(/GET \/ 200/)).not.toBeInTheDocument();
    expect(log.textContent).toContain('ready to accept connections');
  });
});

const wrap = (ui: React.ReactNode) => render(<ToastProvider><DialogProvider>{ui}</DialogProvider></ToastProvider>);

describe('GroupBackupsTab', () => {
  const backup = (id: string, status: string, note: string | null = null) => ({
    id, groupId: 'g1', status, createdBy: 'u1', note, createdAt: new Date().toISOString(), sizeBytes: 2048,
    parts: [{ id: `${id}-a`, deploymentId: 'm1', sizeBytes: 1024, offsite: null }, { id: `${id}-b`, deploymentId: 'm2', sizeBytes: 1024, offsite: null }],
  });
  beforeEach(() => {
    Object.values(api).forEach((f) => f.mockReset());
    api.listGroupBackups.mockResolvedValue([backup('b1', 'ready'), backup('b2', 'failed', 'cache: deployment is not running')]);
    api.createGroupBackup.mockResolvedValue(backup('b3', 'ready'));
    api.restoreGroupBackup.mockResolvedValue({ status: 'restoring' });
  });

  it('lists one line per backup, says which failed, backs up now and restores after asking', async () => {
    const onRun = vi.fn();
    wrap(<GroupBackupsTab group={GROUP} onRun={onRun} />);
    const rows = within(await screen.findByRole('list', { name: 'Group backups' })).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('2 servers');
    expect(within(rows[1]).getByText('partly failed')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Back up now' }));
    expect(api.createGroupBackup).toHaveBeenCalledWith('g1');

    await userEvent.click(within(rows[0]).getByRole('button', { name: /^Restore/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    expect(api.restoreGroupBackup).toHaveBeenCalledWith('g1', 'b1');
    expect(onRun).toHaveBeenCalled();
  });

  it('offers no restore to someone who cannot stop and start the group', async () => {
    wrap(<GroupBackupsTab group={{ ...GROUP, allowed: { ...ALL, stop: false } }} onRun={() => undefined} />);
    await screen.findByRole('list', { name: 'Group backups' });
    expect(await screen.findAllByRole('button', { name: /^Delete/ })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /^Restore/ })).not.toBeInTheDocument();
  });
});

describe('GroupSchedulesTab', () => {
  beforeEach(() => {
    Object.values(api).forEach((f) => f.mockReset());
    api.listGroupSchedules.mockResolvedValue([
      { id: 's1', groupId: 'g1', name: 'Nightly', cron: '0 4 * * *', timezone: 'Europe/Brussels', action: 'restart', enabled: true, lastRunAt: null, createdAt: '' },
    ]);
    api.createGroupSchedule.mockResolvedValue({});
    api.updateGroupSchedule.mockResolvedValue({});
  });

  it("offers the group's actions in the form and one line per schedule, paused in place", async () => {
    wrap(<GroupSchedulesTab group={GROUP} />);
    const row = within(await screen.findByRole('list', { name: 'Group schedules' })).getByRole('listitem');
    expect(row.textContent).toContain('Restart');
    expect(row.textContent).toContain('(Europe/Brussels)');
    const actions = screen.getByRole('group', { name: 'Action' });
    expect(within(actions).getAllByRole('button').map((b) => b.textContent)).toEqual(['Restart', 'Stop', 'Start', 'Back up']);

    await userEvent.click(within(row).getByRole('button', { name: 'Pause Nightly' }));
    expect(api.updateGroupSchedule).toHaveBeenCalledWith('g1', 's1', { enabled: false });

    await userEvent.click(within(actions).getByRole('button', { name: 'Stop' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Off at night');
    await userEvent.click(screen.getByRole('button', { name: 'New schedule' }));
    expect(api.createGroupSchedule).toHaveBeenCalledWith('g1', expect.objectContaining({ name: 'Off at night', action: 'stop', cron: expect.any(String) }));
  });
});

describe('GroupEnvironmentTab', () => {
  beforeEach(() => {
    Object.values(api).forEach((f) => f.mockReset());
    api.setGroupEnv.mockResolvedValue({});
    api.groupAction.mockResolvedValue({});
  });

  it('shows a viewer the names only', () => {
    wrap(<GroupEnvironmentTab group={{ ...GROUP, allowed: { ...ALL, edit: false }, envKeys: ['TZ', 'TOKEN'] }} onSaved={() => undefined} />);
    expect(within(screen.getByRole('list', { name: 'Shared variables' })).getAllByRole('listitem').map((l) => l.textContent)).toEqual(['TZ', 'TOKEN']);
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('saves and restarts the group, stop then start, so the servers start with them', async () => {
    const onSaved = vi.fn();
    wrap(<GroupEnvironmentTab group={{ ...GROUP, env: { TZ: 'UTC' }, envKeys: ['TZ'], secretEnvKeys: [] }} onSaved={onSaved} />);
    const value = screen.getByDisplayValue('UTC');
    await userEvent.clear(value);
    await userEvent.type(value, 'Europe/Brussels');
    await userEvent.click(screen.getByRole('button', { name: 'Save and restart group' }));
    expect(api.setGroupEnv).toHaveBeenCalledWith('g1', { env: { TZ: 'Europe/Brussels' }, secretEnvKeys: [] });
    expect(api.groupAction).toHaveBeenCalledWith('g1', 'restart');
    expect(onSaved).toHaveBeenCalled();
  });
});
