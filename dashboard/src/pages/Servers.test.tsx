import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Servers } from './Servers';
import { ToastProvider } from '../components/Toast';

const renderServers = () => render(<Servers />, { wrapper: MemoryRouter });

const ME = { id: 'u1', email: 'ada@example.com', displayName: 'Ada', platformRole: 'user', createdAt: '' };

const deployments = [
  { id: 'd1', name: 'my-nginx', dockerImage: 'nginx', nodeId: 'node-local', containerId: 'abcdef123456', status: 'running', startedAt: '', stoppedAt: null, createdAt: '' },
  { id: 'd2', name: 'idle', dockerImage: 'redis', nodeId: 'node-local', containerId: null, status: 'stopped', startedAt: null, stoppedAt: '', createdAt: '' },
];

describe('Servers', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (typeof url === 'string' && (url.endsWith('/stop') || url.endsWith('/restart') || url.endsWith('/start'))) {
        return Promise.resolve({ ok: true, status: 202, json: async () => ({ status: 'ok' }) } as Response);
      }
      // The list answers a page envelope now (#237); /me answers the account.
      if (typeof url === 'string' && url.includes('/me')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ME } as Response);
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ items: deployments, total: deployments.length, limit: 25, offset: 0 }),
      } as Response);
      void options;
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows each server its own kind, and no limits column (#318)', async () => {
    const own = [
      { ...deployments[0], type: 'valheim', resourceLimits: { cpuPercent: 40, ramMb: 4096 } },
      { ...deployments[1], type: 'app', resourceLimits: {} },
    ];
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => (url.includes('/me') ? ME : { items: own, total: own.length, limit: 25, offset: 0 }),
      } as Response)
    );
    renderServers();
    await screen.findByText('my-nginx');

    // The caps are on the server's own page; the list has no room for them.
    expect(screen.queryByText(/cpu 40%/)).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Limits' })).not.toBeInTheDocument();
    expect(screen.getByText('game')).toBeInTheDocument();
    expect(screen.getByText('app')).toBeInTheDocument();
    // Name and kind sit together, so a phone can drop the kind without the name moving.
    expect(screen.getByText('game').closest('.server-name')).toHaveTextContent('my-nginx');
  });

  it('keeps the scrollbar\'s room, so the page does not shift when the list arrives', () => {
    const css = readFileSync(join(__dirname, '..', 'index.css'), 'utf8');
    expect(css).toMatch(/html\s*\{[^}]*scrollbar-gutter:\s*stable/);
  });

  // #380: indistinguishable from a server its owner stopped, before.
  it('says which servers billing suspended', async () => {
    const list = [deployments[0], { ...deployments[1], suspendedAt: '2026-10-15T00:00:00.000Z', suspendedReason: 'credit exhausted' }];
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({ ok: true, status: 200, json: async () => (url.includes('/me') ? ME : { items: list, total: list.length, limit: 25, offset: 0 }) } as Response)
    );
    renderServers();
    const badge = await screen.findByText('suspended');
    expect(badge.closest('[title]')).toHaveAttribute('title', expect.stringContaining('ran out of credit'));
    expect(screen.getByRole('button', { name: 'Start idle' })).toBeInTheDocument();
  });

  it('lists deployments with status and container id', async () => {
    renderServers();
    expect(await screen.findByText('my-nginx')).toBeInTheDocument();
    expect(screen.getByText('running')).toBeInTheDocument();
    expect(screen.getByText('abcdef123456')).toBeInTheDocument();
  });

  it('gives the image its whole name as a title, and each action a name that does not hang on its text', async () => {
    renderServers();
    expect(await screen.findByText('nginx')).toHaveAttribute('title', 'nginx');
    // On a phone the label text is hidden and the button is its icon; the name stays.
    expect(screen.getByRole('button', { name: 'Stop my-nginx' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start idle' })).toBeInTheDocument();
  });

  it('shows Stop only for running deployments and calls the stop endpoint', async () => {
    renderServers();
    await screen.findByText('my-nginx');

    // Only the running deployment (d1) has a Stop button.
    const stopButtons = screen.getAllByRole('button', { name: /^Stop/ });
    expect(stopButtons).toHaveLength(1);

    await userEvent.click(stopButtons[0]);

    const stopCall = fetchMock.mock.calls.find(
      ([u, o]) => typeof u === 'string' && u.includes('/deployments/d1/stop') && o?.method === 'POST'
    );
    expect(stopCall).toBeDefined();
  });

  it('restarts a running deployment via the restart endpoint', async () => {
    renderServers();
    await screen.findByText('my-nginx');

    await userEvent.click(screen.getByRole('button', { name: 'Restart my-nginx' }));

    const restartCall = fetchMock.mock.calls.find(
      ([u, o]) => typeof u === 'string' && u.includes('/deployments/d1/restart') && o?.method === 'POST'
    );
    expect(restartCall).toBeDefined();
  });

  it('shows Start for a stopped deployment and calls the start endpoint', async () => {
    renderServers();
    await screen.findByText('idle');

    await userEvent.click(screen.getByRole('button', { name: 'Start idle' }));

    const startCall = fetchMock.mock.calls.find(
      ([u, o]) => typeof u === 'string' && u.includes('/deployments/d2/start') && o?.method === 'POST'
    );
    expect(startCall).toBeDefined();
  });
  describe('bulk actions (#238)', () => {
    const bulkReply = (body: unknown) =>
      fetchMock.mockImplementation((url: string, options?: RequestInit) => {
        if (url.includes('/deployments/bulk')) {
          return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
        }
        if (url.includes('/me')) return Promise.resolve({ ok: true, status: 200, json: async () => ME } as Response);
        void options;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ items: deployments, total: deployments.length, limit: 25, offset: 0 }),
        } as Response);
      });

    it('offers bulk controls only once something is selected', async () => {
      renderServers();
      await screen.findByText('my-nginx');
      expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole('checkbox', { name: 'Select my-nginx' }));
      expect(screen.getByRole('toolbar', { name: 'Bulk actions' })).toHaveTextContent('1 selected');
    });

    it('sends every selected id in one request', async () => {
      bulkReply({ action: 'stop', succeeded: 2, failed: 0, results: [{ id: 'd1', ok: true, status: 202 }, { id: 'd2', ok: true, status: 202 }] });
      renderServers();
      await screen.findByText('my-nginx');

      await userEvent.click(screen.getByRole('checkbox', { name: 'Select all my servers' }));
      expect(screen.getByRole('toolbar', { name: 'Bulk actions' })).toHaveTextContent('2 selected');
      await userEvent.click(screen.getByRole('button', { name: /Stop selected/ }));

      const call = fetchMock.mock.calls.find(([u]) => typeof u === 'string' && u.includes('/deployments/bulk'));
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]?.body))).toEqual({ action: 'stop', ids: ['d1', 'd2'] });
      // Everything worked, so the selection is spent.
      await vi.waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).not.toBeInTheDocument());
    });

    it('names each server that failed, with the reason, and keeps it selected for a retry', async () => {
      bulkReply({
        action: 'stop',
        succeeded: 1,
        failed: 1,
        results: [
          { id: 'd1', name: 'my-nginx', ok: true, status: 202 },
          { id: 'd2', name: 'idle', ok: false, status: 409, error: 'deployment is not running' },
        ],
      });
      renderServers();
      await screen.findByText('my-nginx');

      await userEvent.click(screen.getByRole('checkbox', { name: 'Select all my servers' }));
      await userEvent.click(screen.getByRole('button', { name: /Stop selected/ }));

      const report = await screen.findByText(/could not be changed/);
      expect(report.closest('[role="alert"]')).toHaveTextContent('idle — deployment is not running');
      expect(screen.getByRole('toolbar', { name: 'Bulk actions' })).toHaveTextContent('1 selected');
      expect(screen.getByRole('checkbox', { name: 'Select idle' })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: 'Select my-nginx' })).not.toBeChecked();
    });
  });
});

// ── Search, filter and paging (#237) ─────────────────────────────────────────

describe('Servers list at scale', () => {
  const fetchMock = vi.fn();

  /** 60 servers, so there is genuinely more than one page. */
  const many = Array.from({ length: 60 }, (_, i) => ({
    id: `d${i}`,
    name: i % 2 === 0 ? `web-${i}` : `db-${i}`,
    dockerImage: 'nginx',
    nodeId: 'node-local',
    containerId: `c${i}`,
    status: i % 3 === 0 ? 'stopped' : 'running',
    startedAt: '',
    stoppedAt: null,
    createdAt: '',
  }));

  /** Answers as the API does: filter, then cut the page, then report the total. */
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => {
      const path = String(url);
      if (path.includes('/me')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ME } as Response);
      }
      const query = new URLSearchParams(path.split('?')[1] ?? '');
      const q = query.get('q')?.toLowerCase() ?? '';
      const status = query.get('status') ?? '';
      const limit = Number(query.get('limit') ?? 25);
      const offset = Number(query.get('offset') ?? 0);
      const matched = many.filter((d) => (!q || d.name.includes(q)) && (!status || d.status === status));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ items: matched.slice(offset, offset + limit), total: matched.length, limit, offset }),
      } as Response);
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const lastQuery = () =>
    new URLSearchParams(String(fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/deployments') && !u.includes('grouped=true')).at(-1)).split('?')[1] ?? '');

  it('renders one page, and says how many there are in total', async () => {
    render(<Servers />, { wrapper: MemoryRouter });
    expect(await screen.findByText('web-0')).toBeInTheDocument();
    expect(screen.getByText('60 servers')).toBeInTheDocument();
    // Not all sixty: the point is that the browser is not asked to render them.
    expect(screen.queryByText('web-30')).not.toBeInTheDocument();
  });

  it('sends the search to the server rather than filtering what it already has', async () => {
    render(<Servers />, { wrapper: MemoryRouter });
    await screen.findByText('web-0');

    await userEvent.type(screen.getByRole('searchbox', { name: /search servers by name/i }), 'db');
    await screen.findByText(/matching/);

    expect(lastQuery().get('q')).toBe('db');
  });

  it('filters by status', async () => {
    render(<Servers />, { wrapper: MemoryRouter });
    await screen.findByText('web-0');

    await userEvent.selectOptions(screen.getByRole('combobox', { name: /filter by status/i }), 'stopped');
    await screen.findByText(/matching/);

    expect(lastQuery().get('status')).toBe('stopped');
  });

  it('pages, and returns to the first page when the filter changes', async () => {
    // Staying on page four of a new filter shows an empty list, which reads as a
    // failure rather than as paging.
    render(<Servers />, { wrapper: MemoryRouter });
    await screen.findByText('web-0');

    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Page 2 of 3');
    expect(lastQuery().get('offset')).toBe('25');

    await userEvent.type(screen.getByRole('searchbox', { name: /search servers by name/i }), 'web');
    await screen.findByText(/matching/);
    expect(lastQuery().get('offset')).toBeNull();
  });

  it('says nothing matched rather than claiming there are no servers', async () => {
    render(<Servers />, { wrapper: MemoryRouter });
    await screen.findByText('web-0');

    await userEvent.type(screen.getByRole('searchbox', { name: /search servers by name/i }), 'zzz');

    expect(await screen.findByText(/no servers match that search/i)).toBeInTheDocument();
    expect(screen.queryByText(/no deployments yet/i)).not.toBeInTheDocument();
  });
});

describe('Servers list with container groups', () => {
  const fetchMock = vi.fn();
  const member = (id: string, serviceName: string, status: string, extra = {}) => ({
    id, name: `${serviceName}-server`, serviceName, startAfter: [], status, health: null, hasHealthcheck: false, ports: {}, nodeId: 'n1', ...extra,
  });
  const group = {
    id: 'g1', name: 'Fluxer', userId: 'u1', nodeId: 'n1', createdAt: '', status: 'partial', run: null,
    allowed: { start: true, stop: true, restart: true, edit: true, delete: true },
    members: [
      member('m1', 'web', 'stopped', { startAfter: [{ service: 'db', condition: 'healthy' }], ports: { '8080': '80' } }),
      member('m2', 'db', 'running', { health: 'healthy', hasHealthcheck: true }),
    ],
  };
  // The servers as the list answers them: grouped ones with their group and hostname.
  const rowsOf = [
    { ...deployments[0], id: 'm1', name: 'web-server', nodeId: 'n1', userId: 'u1', groupId: 'g1', serviceName: 'web', status: 'stopped' },
    { ...deployments[0], id: 'm2', name: 'db-server', nodeId: 'n1', userId: 'u1', groupId: 'g1', serviceName: 'db' },
  ];
  const idle = { ...deployments[1], nodeId: 'n1', userId: 'u1' };
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  let permissions = ['servers.create'];

  beforeEach(() => {
    calls.length = 0;
    permissions = ['servers.create'];
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation((url: string, options?: RequestInit) => {
      const call = `${options?.method ?? 'GET'} ${url}`;
      calls.push(call);
      if (options?.body) bodies[call] = JSON.parse(String(options.body));
      const body = url.includes('/me/group-order')
        ? { groupOrder: [] }
        : url.includes('/me')
          ? { ...ME, permissions }
          : url.includes('/nodes')
            ? [{ id: 'n1', name: 'home-server' }, { id: 'n2', name: 'attic' }]
            : url.endsWith('/groups')
              ? [group]
              : url.includes('/groups/g1/')
                ? { ...group, status: 'starting', groupId: 'g1' }
                : url.includes('grouped=true')
                  ? { items: rowsOf, total: 2, limit: 200, offset: 0 }
                  : { items: [idle], total: 1, limit: 25, offset: 0 };
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows each group as a box of full rows in start order, and the rest in Unassigned', async () => {
    renderServers();
    const box = await screen.findByRole('region', { name: 'Group Fluxer' });
    expect(screen.getByText('1/2 running')).toBeInTheDocument();
    expect(await screen.findByText('3 servers')).toBeInTheDocument();
    expect(calls.some((c) => c.includes('/deployments?') && c.includes('grouped=false'))).toBe(true);

    const hosts = screen.getAllByTitle('Its hostname in the group').map((el) => el.textContent);
    expect(hosts).toEqual(['db', 'web']);
    // The same row as the main table: a checkbox and the server's own controls.
    expect(box).toContainElement(screen.getByRole('checkbox', { name: 'Select web-server' }));
    expect(box).toContainElement(screen.getByRole('button', { name: 'Start web-server' }));
    const unassigned = screen.getByRole('region', { name: 'Unassigned servers' });
    expect(unassigned).toHaveTextContent('idle');
  });

  it('adds a server to a group from its Move to… menu, asking its hostname', async () => {
    renderServers();
    await userEvent.click(await screen.findByRole('button', { name: 'Move idle' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Fluxer' }));
    expect(screen.getByRole('textbox', { name: 'Hostname in the group' })).toHaveValue('idle');
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(bodies['POST /api/groups/g1/members']).toEqual({ deploymentId: 'd2', serviceName: 'idle', startAfter: [] });
  });

  it('takes a server out at once, with Undo', async () => {
    render(<ToastProvider><Servers /></ToastProvider>, { wrapper: MemoryRouter });
    await userEvent.click(await screen.findByRole('button', { name: 'Move web-server' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Unassigned' }));
    expect(calls).toContain('DELETE /api/groups/g1/members/m1');
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(bodies['POST /api/groups/g1/members']).toEqual({ deploymentId: 'm1', serviceName: 'web', startAfter: [{ service: 'db', condition: 'healthy' }] });
  });

  it('refuses a server from another node unless the account may move servers', async () => {
    idle.nodeId = 'n2';
    try {
      renderServers();
      await userEvent.click(await screen.findByRole('button', { name: 'Move idle' }));
      expect(screen.getByRole('menuitem', { name: /Fluxer/ })).toBeDisabled();
    } finally {
      idle.nodeId = 'n1';
    }
  });

  it('offers an administrator to move it to the group\'s node first', async () => {
    idle.nodeId = 'n2';
    permissions = ['servers.create', 'nodes.manage'];
    try {
      renderServers();
      await userEvent.click(await screen.findByRole('button', { name: 'Move idle' }));
      await userEvent.click(screen.getByRole('menuitem', { name: 'Fluxer' }));
      expect(screen.getByText(/data and backups are copied there/)).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Move and add' }));
      expect(bodies['POST /api/deployments/d2/migrate']).toEqual({ nodeId: 'n1' });
    } finally {
      idle.nodeId = 'n1';
    }
  });

  it('moves a box and saves the order on the account', async () => {
    renderServers();
    await userEvent.click(await screen.findByRole('button', { name: 'Move box Fluxer' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Down' }));
    expect(bodies['PUT /api/me/group-order']).toEqual({ order: ['unassigned', 'g1'] });
    const boxes = screen.getAllByRole('region').map((el) => el.getAttribute('aria-label'));
    expect(boxes).toEqual(['Unassigned servers', 'Group Fluxer']);
  });

  it('starts and stops the whole group from its line', async () => {
    renderServers();
    await userEvent.click(await screen.findByRole('button', { name: 'Start group Fluxer' }));
    expect(calls).toContain('POST /api/groups/g1/start');
    await userEvent.click(screen.getByRole('button', { name: 'Stop group Fluxer' }));
    expect(calls).toContain('POST /api/groups/g1/stop');
  });

  it('offers only what every member allows', async () => {
    fetchMock.mockImplementation((url: string) => {
      const body = url.endsWith('/groups')
        ? [{ ...group, allowed: { start: false, stop: false, restart: false, edit: false, delete: false } }]
        : url.includes('/me') ? ME : url.includes('/nodes') ? [] : { items: [], total: 0, limit: 25, offset: 0 };
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    });
    renderServers();
    await screen.findByText('Fluxer');
    expect(screen.queryByRole('button', { name: /group Fluxer/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New group' })).not.toBeInTheDocument();
  });

  it('creates a group on a node', async () => {
    renderServers();
    await userEvent.click(await screen.findByRole('button', { name: 'New group' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Group name' }), 'Stack');
    await screen.findByRole('option', { name: 'home-server' });
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    const post = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/groups') && (o as RequestInit | undefined)?.method === 'POST');
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({ name: 'Stack', nodeId: 'n1' });
  });
});
