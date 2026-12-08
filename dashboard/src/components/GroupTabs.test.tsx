import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { ContainerStats, ServerGroup } from '../api';
import { GroupStatsTab } from './GroupTabs';

// The group page's extra tabs, against a mocked API client.

const streamStats = vi.fn();
const getGroupHistory = vi.fn();
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  streamStats: (...args: unknown[]) => streamStats(...args),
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
