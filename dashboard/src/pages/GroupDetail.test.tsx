import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { GroupDetail } from './GroupDetail';
import { ToastProvider } from '../components/Toast';
import { DialogProvider } from '../components/Dialog';

// The group page against a mocked fetch keyed by path.

const member = (id: string, serviceName: string, status: string, extra = {}) => ({
  id, name: `${serviceName}-server`, serviceName, startAfter: [], status, health: null, hasHealthcheck: false, ports: {}, nodeId: 'n1', ...extra,
});
const ALL = { start: true, stop: true, restart: true, edit: true, delete: true, stats: true, logs: true, backups: true, schedules: true };
const GROUP = {
  id: 'g1', name: 'Fluxer', userId: 'u1', nodeId: 'n1', createdAt: '', status: 'partial', allowed: ALL,
  run: { action: 'start', state: 'failed', step: 'web', error: 'web was not running within 120 s', startedAt: '', finishedAt: '' },
  members: [member('m1', 'web', 'crashed', { startAfter: [{ service: 'db', condition: 'healthy' }] }), member('m2', 'db', 'running', { health: 'healthy', hasHealthcheck: true })],
};

describe('GroupDetail', () => {
  const fetchMock = vi.fn();
  let group: typeof GROUP;
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];

  beforeEach(() => {
    group = GROUP;
    calls.length = 0;
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation((url: string, options?: RequestInit) => {
      const method = options?.method ?? 'GET';
      calls.push({ method, url, body: options?.body ? JSON.parse(String(options.body)) : undefined });
      if (method === 'DELETE' && url.includes('?servers=')) return Promise.resolve({ ok: true, status: 204, json: async () => undefined } as Response);
      const body = url.includes('/nodes')
        ? [{ id: 'n1', name: 'home-server' }]
        : url.includes('/deployments')
          ? { items: [{ id: 'd9', name: 'Cache Box', userId: 'u1', nodeId: 'n1', status: 'stopped' }, { id: 'd8', name: 'someone-elses', userId: 'u2', nodeId: 'n1', status: 'stopped' }], total: 2, limit: 200, offset: 0 }
          : group;
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const renderPage = () =>
    render(
      <MemoryRouter initialEntries={['/groups/g1']}>
        <ToastProvider>
          <DialogProvider>
            <Routes>
              <Route path="/groups/:id" element={<GroupDetail />} />
              <Route path="/servers" element={<p>servers list</p>} />
            </Routes>
          </DialogProvider>
        </ToastProvider>
      </MemoryRouter>
    );

  it('lists its servers in start order, with what each waits for, and why the last run stopped', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Fluxer' })).toBeInTheDocument();
    expect(screen.getAllByTitle('Its hostname in the group').map((el) => el.textContent)).toEqual(['db', 'web']);
    expect(screen.getByText('after db is healthy')).toBeInTheDocument();
    expect(screen.getByText('Start stopped: web was not running within 120 s')).toBeInTheDocument();
    expect(await screen.findByText(/on home-server/)).toBeInTheDocument();
  });

  it("changes a member's start order", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Change web' }));
    const form = screen.getByRole('form', { name: 'Change web' });
    const starts = within(form).getByRole('combobox', { name: 'Starts' });
    expect(starts).toHaveValue('db|healthy');
    // Not itself, and only a server with a healthcheck can be waited on to be healthy.
    expect(within(starts).queryByRole('option', { name: /After web/ })).not.toBeInTheDocument();
    await userEvent.selectOptions(starts, 'After db starts');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.url).toMatch(/\/groups\/g1\/members\/m1$/);
    expect(patch?.body).toEqual({ startAfter: [{ service: 'db', condition: 'started' }] });
  });

  it('waits on more than one server with "+ and after…", and drops one with ×', async () => {
    group = { ...GROUP, members: [...GROUP.members, member('m3', 'cache', 'running')] };
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Change web' }));
    const form = screen.getByRole('form', { name: 'Change web' });
    await userEvent.click(within(form).getByRole('button', { name: '+ and after…' }));
    expect(within(form).getByRole('combobox', { name: 'Also after (2)' })).toHaveValue('cache|started');
    expect(within(form).queryByRole('button', { name: '+ and after…' })).not.toBeInTheDocument();
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ startAfter: [{ service: 'db', condition: 'healthy' }, { service: 'cache', condition: 'started' }] });
  });

  it("adds an existing server of the owner's, suggesting its hostname", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add an existing server' }));
    const form = await screen.findByRole('form', { name: 'Add an existing server' });
    expect(within(form).queryByRole('option', { name: 'someone-elses' })).not.toBeInTheDocument();
    await userEvent.selectOptions(within(form).getByRole('combobox', { name: 'Server' }), 'd9');
    expect(within(form).getByRole('textbox', { name: 'Hostname' })).toHaveValue('cache-box');
    await userEvent.click(within(form).getByRole('button', { name: 'Add' }));
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/groups/g1/members'));
    expect(post?.body).toEqual({ deploymentId: 'd9', serviceName: 'cache-box', startAfter: [] });
    expect(calls.some((c) => c.url.includes('grouped=false') && c.url.includes('nodeId=n1'))).toBe(true);
  });

  it('deletes the group with its servers by default, or ungroups them', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Ungroup' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/group hostnames/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ungroup' }));
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/groups/g1?servers=ungroup'))).toBe(true);
    expect(await screen.findByText('servers list')).toBeInTheDocument();
  });

  it('names the servers a delete takes with it', async () => {
    renderPage();
    expect(await screen.findByText('Delete group and its 2 servers')).toBeInTheDocument();
    // Ungroup, the milder action, comes before Delete.
    const [first, second] = screen.getAllByRole('button', { name: /^(Ungroup|Delete)$/ });
    expect([first.textContent, second.textContent]).toEqual(['Ungroup', 'Delete']);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('db-server, web-server');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/groups/g1?servers=delete'))).toBe(true);
  });

  it('offers an operator the controls only', async () => {
    group = { ...GROUP, allowed: { ...ALL, edit: false, delete: false } };
    renderPage();
    await screen.findByRole('heading', { name: 'Fluxer' });
    expect(screen.getByRole('button', { name: 'Stop group Fluxer' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Change/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Danger zone')).not.toBeInTheDocument();
  });

  it('opens in tabs like a server page: only the ones allowed says', async () => {
    renderPage();
    const tabs = await screen.findByRole('tablist', { name: 'Group' });
    expect(within(tabs).getAllByRole('tab').map((t) => t.textContent)).toEqual(['servers', 'stats', 'logs', 'backups', 'schedules', 'environment']);
    expect(within(tabs).getByRole('tab', { name: 'servers' })).toHaveAttribute('aria-selected', 'true');
  });
});
