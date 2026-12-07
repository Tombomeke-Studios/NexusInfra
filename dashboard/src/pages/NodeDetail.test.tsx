import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { NodeDetail } from './NodeDetail';
import { permissionsFor } from '../test/permissions';

const node = {
  id: 'node-1',
  name: 'Home box',
  location: 'home-server',
  lastHeartbeat: new Date().toISOString(),
  cpuPercent: 40,
  ramUsedMb: 2048,
  ramTotalMb: 4096,
  diskUsedGb: 20,
  diskTotalGb: 100,
  health: 'healthy',
};
const deployments = [
  { id: 'd1', name: 'my-nginx', dockerImage: 'nginx', type: 'app', nodeId: 'node-1', containerId: 'abc', status: 'running', startedAt: '', stoppedAt: null, createdAt: '' },
  { id: 'd2', name: 'elsewhere', dockerImage: 'redis', type: 'app', nodeId: 'node-2', containerId: null, status: 'stopped', startedAt: null, stoppedAt: '', createdAt: '' },
];

function renderAt(id: string) {
  return render(
    <MemoryRouter initialEntries={[`/nodes/${id}`]}>
      <Routes>
        <Route path="/nodes/:id" element={<NodeDetail />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('NodeDetail', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () =>
          typeof url === 'string' && url.includes('/nodes')
            ? [node]
            : // The list answers a page envelope now (#237).
              { items: deployments, total: deployments.length, limit: 200, offset: 0 },
      } as Response)
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the node with its location and only its own deployments', async () => {
    renderAt('node-1');
    expect(await screen.findByRole('heading', { name: 'Home box' })).toBeInTheDocument();
    expect(screen.getByText(/home-server/)).toBeInTheDocument();
    // Its server is listed; a server on another node is not.
    expect(screen.getByText('my-nginx')).toBeInTheDocument();
    expect(screen.queryByText('elsewhere')).toBeNull();
  });

  it('shows memory and disk as amounts, not only percentages', async () => {
    renderAt('node-1');
    expect(await screen.findByText('2 GB / 4 GB')).toBeInTheDocument();
    expect(screen.getByText('20 GB / 100 GB')).toBeInTheDocument();
    // No core count reported: the CPU figure stays a share of the machine.
    expect(screen.getByText('of the machine')).toBeInTheDocument();
  });

  it('shows a GPU box only for a node that has a GPU', async () => {
    renderAt('node-1');
    expect(await screen.findByRole('heading', { name: 'Home box' })).toBeInTheDocument();
    expect(screen.queryByText('GPU')).toBeNull();
  });

  it('shows each card of a node with GPUs', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () =>
          String(url).includes('/nodes')
            ? [{ ...node, gpus: [{ index: 0, name: 'NVIDIA GeForce GTX 1050', utilPercent: 7, memUsedMb: 379, memTotalMb: 2048, temperatureC: 38 }] }]
            : { items: deployments, total: deployments.length, limit: 200, offset: 0 },
      } as Response)
    );
    renderAt('node-1');
    expect(await screen.findByText('GPU')).toBeInTheDocument();
    expect(screen.getByText('7%')).toBeInTheDocument();
    expect(screen.getByText('GTX 1050 · 379 MB / 2 GB memory · 38 °C')).toBeInTheDocument();
    expect(screen.getByTitle('NVIDIA GeForce GTX 1050')).toBeInTheDocument();
  });

  it('renders a not-found state for an unknown node', async () => {
    renderAt('ghost');
    expect(await screen.findByText('Node not found.')).toBeInTheDocument();
  });
});

describe('NodeDetail host ports (#233)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stub(platformRole: string) {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const path = String(url);
      let body: unknown = [];
      if (path.endsWith('/nodes')) body = [{ ...node, portRangeStart: 30000, portRangeEnd: 30100 }];
      else if (path.includes('/deployments')) body = { items: deployments, total: deployments.length, limit: 200, offset: 0 };
      else if (path.endsWith('/me')) body = { id: 'u', email: 'a@b.c', displayName: 'A', platformRole, permissions: permissionsFor(platformRole), createdAt: '' };
      else if (path.endsWith('/nodes/node-1/ports') && init?.method === 'PATCH') body = { ...node, outsideRange: 2 };
      else if (path.endsWith('/nodes/node-1/ports')) body = [{ port: 30000, deploymentId: 'd1', name: 'my-nginx', primary: true }];
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('node-1');
    return fetchMock;
  }

  it('shows the pool and who holds what to an administrator, on the Settings tab', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    stub('admin');
    await userEvent.click(await screen.findByRole('button', { name: 'settings' }));
    expect(await screen.findByText('my-nginx', { selector: 'td' })).toBeInTheDocument();
    expect(screen.getByLabelText('Port range start')).toHaveValue(30000);
  });

  it('shows an observer the node without its Settings tab', async () => {
    stub('observer');
    expect(await screen.findByRole('button', { name: 'stats' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings' })).not.toBeInTheDocument();
  });

  it('hides it from everyone else', async () => {
    stub('user');
    await screen.findByText('Home box');
    expect(screen.queryByText('Host ports')).not.toBeInTheDocument();
  });

  it('saves a range and says what it left outside', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    const { ToastProvider } = await import('../components/Toast');
    vi.unstubAllGlobals();
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const path = String(url);
      let body: unknown = [];
      if (path.endsWith('/nodes')) body = [node];
      else if (path.includes('/deployments')) body = { items: [], total: 0, limit: 200, offset: 0 };
      else if (path.endsWith('/me')) body = { id: 'u', email: 'a@b.c', displayName: 'A', platformRole: 'owner', permissions: permissionsFor('owner'), createdAt: '' };
      else if (path.endsWith('/nodes/node-1/ports') && init?.method === 'PATCH') body = { ...node, outsideRange: 2 };
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <MemoryRouter initialEntries={['/nodes/node-1']}>
        <ToastProvider>
          <Routes>
            <Route path="/nodes/:id" element={<NodeDetail />} />
          </Routes>
        </ToastProvider>
      </MemoryRouter>
    );
    await userEvent.click(await screen.findByRole('button', { name: 'settings' }));
    await userEvent.type(await screen.findByLabelText('Port range start'), '30000');
    await userEvent.type(screen.getByLabelText('Port range end'), '30100');
    await userEvent.click(screen.getByRole('button', { name: 'Save range' }));
    const patch = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/nodes/node-1/ports') && o?.method === 'PATCH');
    expect(JSON.parse(String(patch![1]!.body))).toEqual({ range: { start: 30000, end: 30100 } });
    expect(await screen.findByText(/2 ports are already in use outside it and kept/)).toBeInTheDocument();
  });
});

// #347: which server is filling this node's disk.
describe('NodeDetail disk by server (#347)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stub(platformRole: string) {
    const fetchMock = vi.fn((url: string) => {
      const path = String(url);
      let body: unknown = [];
      if (path.endsWith('/nodes')) body = [node];
      else if (path.includes('/deployments')) body = { items: deployments, total: deployments.length, limit: 200, offset: 0 };
      else if (path.endsWith('/me')) body = { id: 'u', email: 'a@b.c', displayName: 'A', platformRole, permissions: permissionsFor(platformRole), createdAt: '' };
      else if (path.endsWith('/nodes/node-1/disk'))
        body = {
          measuredAt: new Date().toISOString(),
          deployments: [
            { deploymentId: 'orphan-1234567', name: null, known: false, volumesBytes: 5 * 1024 ** 3, writableBytes: null, volumes: [] },
            { deploymentId: 'd1', name: 'my-nginx', known: true, volumesBytes: 2048, writableBytes: 1024, volumes: [] },
          ],
        };
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('node-1');
    return fetchMock;
  }

  it('lists servers by disk use, and names data no server owns', async () => {
    stub('admin');
    expect(await screen.findByText('Disk by server')).toBeInTheDocument();
    expect(screen.getByText('no server')).toBeInTheDocument();
    // Data and total are the same for a server with no container layer.
    expect(screen.getAllByText('5 GB', { selector: 'td' })).toHaveLength(2);
    expect(screen.getByText('3 KB', { selector: 'td' })).toBeInTheDocument();
  });

  it('is not asked for by anybody else', async () => {
    const fetchMock = stub('user');
    await screen.findByText('Home box');
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Disk by server')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/disk'))).toBe(false);
  });
});

// Stored resource history: a range dropdown, stats/servers/settings tabs for administrators.
describe('NodeDetail resource history', () => {
  afterEach(() => vi.unstubAllGlobals());
  const now = Date.now();
  const minute = (m: number) => new Date(Math.floor((now - m * 60_000) / 60_000) * 60_000).toISOString();

  function stub(platformRole: string, gpu = false) {
    const g = (gpuPercent: number, gpuMemUsedMb: number) => (gpu ? { gpuPercent, gpuMemUsedMb, gpuMemTotalMb: 2048 } : { gpuPercent: null, gpuMemUsedMb: null, gpuMemTotalMb: null });
    const fetchMock = vi.fn((url: string) => {
      const path = String(url);
      let body: unknown = [];
      if (path.endsWith('/nodes')) body = [node];
      else if (path.includes('/deployments')) body = { items: deployments, total: deployments.length, limit: 200, offset: 0 };
      else if (path.endsWith('/me')) body = { id: 'u', email: 'a@b.c', displayName: 'A', platformRole, permissions: permissionsFor(platformRole), createdAt: '' };
      else if (path.includes('/nodes/node-1/history'))
        body = {
          range: path.split('range=')[1],
          bucketMinutes: 1,
          from: new Date(now - 3_600_000).toISOString(),
          to: new Date(now).toISOString(),
          points: [
            { at: minute(5), cpuPercent: 25, cpuCores: 4, ramUsedMb: 2048, ramTotalMb: 4096, diskUsedGb: null, diskTotalGb: null, ...g(10, 512) },
            { at: minute(4), cpuPercent: 50, cpuCores: 4, ramUsedMb: 1024, ramTotalMb: 4096, diskUsedGb: null, diskTotalGb: null, ...g(30, 1024) },
          ],
        };
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('node-1');
    return fetchMock;
  }

  it('shows an administrator the stored history and asks again for another range', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    const fetchMock = stub('admin');
    expect(await screen.findByRole('img', { name: /CPU and memory, past hour/ })).toBeInTheDocument();
    await userEvent.click(screen.getByText('Show as table'));
    expect(screen.getByText('50% · 2.0 / 4 cores')).toBeInTheDocument();
    expect(screen.getByText('50% · 2.0 GB / 4.0 GB')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Range'), '7d');
    await screen.findByRole('img', { name: /past 7 days/ });
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/nodes/node-1/history?range=7d'))).toBe(true);
  });

  it('charts the GPUs only for a node that reported one', async () => {
    stub('admin');
    await screen.findByRole('img', { name: /CPU and memory, past hour/ });
    expect(screen.queryByRole('img', { name: /GPU/ })).toBeNull();
  });

  it('charts the GPUs of a node with one: utilisation and memory', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    stub('admin', true);
    expect(await screen.findByRole('img', { name: /^GPU, past hour/ })).toBeInTheDocument();
    await userEvent.click(screen.getByText('Show as table'));
    expect(screen.getByText('30% (all cards)')).toBeInTheDocument();
    expect(screen.getByText('50% · 1.0 GB / 2.0 GB')).toBeInTheDocument();
  });

  it('shows everyone else only the server list, and never asks for the history', async () => {
    const fetchMock = stub('user');
    expect(await screen.findByText('my-nginx')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Resource history')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/history'))).toBe(false);
  });
});

describe('NodeDetail deregister', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stub(platformRole: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const path = String(url);
        let body: unknown = [];
        if (path.endsWith('/nodes')) body = [node];
        else if (path.includes('/deployments')) body = { items: deployments, total: deployments.length, limit: 200, offset: 0 };
        else if (path.endsWith('/me')) body = { id: 'u', email: 'a@b.c', displayName: 'A', platformRole, permissions: permissionsFor(platformRole), createdAt: '' };
        return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
      })
    );
    renderAt('node-1');
  }

  it('keeps Deregister out of the header, in a danger zone on the Settings tab', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    const { within } = await import('@testing-library/react');
    stub('admin');
    // Not beside the name any more.
    const settings = await screen.findByRole('button', { name: 'settings' });
    expect(screen.queryByRole('button', { name: 'Deregister' })).not.toBeInTheDocument();

    await userEvent.click(settings);
    const zone = await screen.findByRole('region', { name: 'Danger zone' });
    expect(within(zone).getByRole('button', { name: 'Deregister' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Deregister' })).toHaveLength(1);
  });

  it('offers it to nobody but an administrator, as the API', async () => {
    stub('user');
    await screen.findByText('Home box');
    expect(screen.queryByRole('button', { name: 'Deregister' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Danger zone' })).not.toBeInTheDocument();
  });
});

// Node visibility, split three ways (nodes.view, nodes.stats, nodes.network):
// the page shows what /me's permissions allow, never by role name.
describe('NodeDetail by node permission', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stub(permissions: string[], extra: object = {}) {
    const fetchMock = vi.fn((url: string) => {
      const path = String(url);
      let body: unknown = [];
      if (path.endsWith('/nodes')) body = [{ ...node, ...extra }];
      else if (path.includes('/deployments')) body = { items: deployments, total: deployments.length, limit: 200, offset: 0 };
      else if (path.endsWith('/me')) body = { id: 'u', email: 'a@b.c', displayName: 'A', platformRole: 'custom', permissions, createdAt: '' };
      else if (path.includes('/history')) body = { range: '1h', bucketMinutes: 1, from: '', to: '', points: [] };
      else if (path.endsWith('/disk')) body = { measuredAt: new Date().toISOString(), deployments: [] };
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('node-1');
    return fetchMock;
  }

  it('gives nodes.view alone the tabs without Stats, and never asks for history or disk', async () => {
    const fetchMock = stub(['nodes.view']);
    expect(await screen.findByRole('button', { name: 'servers' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'stats' })).not.toBeInTheDocument();
    expect(screen.getByText('my-nginx')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock.mock.calls.some(([u]) => /\/(history|disk)/.test(String(u)))).toBe(false);
  });

  it('adds the Stats tab with nodes.stats', async () => {
    stub(['nodes.view', 'nodes.stats']);
    expect(await screen.findByRole('button', { name: 'stats' })).toBeInTheDocument();
    expect(await screen.findByText('Disk by server')).toBeInTheDocument();
  });

  it('shows where the node is only when the API sends it (nodes.network)', async () => {
    stub(['nodes.view', 'nodes.network'], { ipAddress: '192.168.0.229', agentUrl: 'http://192.168.0.229:9100', connection: 'direct' });
    expect(await screen.findByTestId('node-network')).toHaveTextContent('192.168.0.229 · http://192.168.0.229:9100 · direct');
  });

  it('says an outbound node dials in and whether its link is up', async () => {
    stub(['nodes.view', 'nodes.network'], { ipAddress: null, agentUrl: null, connection: 'outbound', linked: false });
    expect(await screen.findByTestId('node-network')).toHaveTextContent('dials in, not linked');
  });

  it('shows no address line without it', async () => {
    stub(['nodes.view']);
    await screen.findByRole('heading', { name: 'Home box' });
    expect(screen.queryByTestId('node-network')).not.toBeInTheDocument();
  });
});
