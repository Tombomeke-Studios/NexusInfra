import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { Overview } from './Overview';

// Overview loads nodes + deployments from the API; the mocked fetch answers by
// URL so both requests resolve independently.
function jsonFor(url: string) {
  if (url.includes('/nodes')) {
    return [
      { id: 'node-local', name: 'node-local', health: 'healthy', cpuPercent: 12, ramUsedMb: 2000, ramTotalMb: 8000, lastHeartbeat: '', containerId: null, diskUsedGb: null, diskTotalGb: null },
    ];
  }
  // The list answers a page envelope now (#237); the overview walks the pages.
  const items = [
    { id: 'd1', name: 'my-nginx', dockerImage: 'nginx', nodeId: 'node-local', containerId: 'abc', status: 'running', startedAt: '', stoppedAt: null, createdAt: '' },
    { id: 'd2', name: 'old', dockerImage: 'nginx', nodeId: 'node-local', containerId: null, status: 'stopped', startedAt: '', stoppedAt: '', createdAt: '' },
  ];
  return { items, total: items.length, limit: 200, offset: 0 };
}

describe('Overview', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({ ok: true, status: 200, json: async () => jsonFor(url) } as Response)
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the running-server count and a tile per node', async () => {
    render(<Overview />, { wrapper: MemoryRouter });

    // One of two deployments is running — assert the value on the running stat.
    const runningLabel = await screen.findByText('Running servers');
    expect(runningLabel.previousSibling).toHaveTextContent('1');
    expect(screen.getByText('node-local')).toBeInTheDocument();
  });

  // The card used to derive a vCPU count from RAM and a "committed" figure from
  // the server count times an arbitrary constant (#261).
  it('shows the reported core count and the real committed caps', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () =>
          String(url).includes('/nodes')
            ? [{ id: 'node-local', name: 'node-local', health: 'healthy', cpuPercent: 12, cpuCores: 6, ramUsedMb: 2000, ramTotalMb: 8000, lastHeartbeat: '', diskUsedGb: null, diskTotalGb: null }]
            : {
                items: [
                  { id: 'd1', name: 'a', dockerImage: 'nginx', nodeId: 'node-local', containerId: 'c', status: 'running', startedAt: '', stoppedAt: null, createdAt: '', resourceLimits: { cpuPercent: 30, ramPercent: 25 } },
                  { id: 'd2', name: 'b', dockerImage: 'nginx', nodeId: 'node-local', containerId: 'c', status: 'running', startedAt: '', stoppedAt: null, createdAt: '', resourceLimits: { cpuPercent: 10, ramPercent: 5 } },
                ],
                total: 2,
                limit: 200,
                offset: 0,
              },
      } as Response)
    );
    render(<Overview />, { wrapper: MemoryRouter });

    expect(await screen.findByText(/^6\svCPU\s·/)).toBeInTheDocument();
    // The same total as the meters, not rounded to a whole GB (8000 MB is 7.8, not 8).
    expect(screen.getByText(/·\s7\.8\sGB\s·/)).toBeInTheDocument();
    // 30+10 and 25+5 — not 2 servers x 22 / x 18.
    // No capacity in this response: the committed rows fall back to percentages.
    expect(screen.getByText('40%')).toBeInTheDocument();
    expect(screen.getByText('30%')).toBeInTheDocument();
  });

  // A cap set in MB or cores counted as nothing, so a node full of servers sized
  // that way looked empty (#383). The orchestrator's committed figure counts both.
  it('counts caps set in MB and cores, from the node’s own committed figure', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () =>
          String(url).includes('/nodes')
            ? [
                {
                  id: 'node-local', name: 'node-local', health: 'healthy', cpuPercent: 12, cpuCores: 8, ramUsedMb: 2000, ramTotalMb: 8192, lastHeartbeat: '', diskUsedGb: null, diskTotalGb: null,
                  capacity: { ramTotalMb: 8192, ramCommittedMb: 6144, ramReservedMb: 12800, ramUsedMb: 2000, ramAvailableMb: 2048, cpuCoresTotal: 8, cpuCoresCommitted: 2, cpuCoresReserved: 2, cpuUsedPercent: 12, cpuCoresAvailable: 6, overCommitted: false, overReserved: true },
                },
              ]
            : {
                items: [{ id: 'd1', name: 'a', dockerImage: 'nginx', nodeId: 'node-local', containerId: 'c', status: 'running', startedAt: '', stoppedAt: null, createdAt: '', resourceLimits: { cpuCores: 2, ramMb: 6144 } }],
                total: 1,
                limit: 200,
                offset: 0,
              },
      } as Response)
    );
    render(<Overview />, { wrapper: MemoryRouter });

    // As amounts, not 25% / 75% (part 1 of the server page work).
    expect(await screen.findByText('2 / 8 cores')).toBeInTheDocument();
    expect(screen.getByText('6 GB / 8 GB')).toBeInTheDocument();
    // Live figures as amounts too: 12% of 8 cores, and the fleet adds up to the same one node.
    expect(screen.getAllByText('1.0 / 8 cores').length).toBeGreaterThan(0);
    expect(screen.getAllByText('2 GB / 8 GB').length).toBeGreaterThan(0);
    // Stopped servers are shown beside committed, not counted; only where they add any.
    expect(screen.getByText('+6.5 GB stopped')).toBeInTheDocument();
    expect(screen.queryByText(/cores? stopped/)).toBeNull();
  });

  it('shows no core count for a node that has not reported one', async () => {
    render(<Overview />, { wrapper: MemoryRouter });
    await screen.findByText('node-local');
    expect(screen.queryByText(/vCPU/)).not.toBeInTheDocument();
  });

  it('shows a GPU meter per card, and the model on the spec line, only for a node with GPUs', async () => {
    const gpus = [
      { index: 0, name: 'NVIDIA GeForce GTX 1050', utilPercent: 7, memUsedMb: 379, memTotalMb: 2048 },
      { index: 1, name: 'NVIDIA GeForce GTX 1050', utilPercent: 55, memUsedMb: 1024, memTotalMb: 2048 },
    ];
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => (String(url).includes('/nodes') ? [{ ...(jsonFor(url) as object[])[0], gpus }] : jsonFor(url)),
      } as Response)
    );
    render(<Overview />, { wrapper: MemoryRouter });
    expect(await screen.findByText(/2×\sGTX\s1050/)).toBeInTheDocument();
    expect(screen.getByText('Live GPU 0')).toBeInTheDocument();
    expect(screen.getByText('7% · 379 MB / 2 GB')).toBeInTheDocument();
    expect(screen.getByText('Live GPU 1')).toBeInTheDocument();
  });

  it('shows no GPU meter for a node without one', async () => {
    render(<Overview />, { wrapper: MemoryRouter });
    await screen.findByText('node-local');
    expect(screen.queryByText(/Live GPU/)).not.toBeInTheDocument();
  });

  // Maintenance used to be a useState in this component: the node was relabelled,
  // a toast claimed success, and the orchestrator kept placing servers there (#258).
  it('sends a real drain request when a node enters maintenance', async () => {
    render(<Overview />, { wrapper: MemoryRouter });
    await userEvent.click(await screen.findByRole('button', { name: /enter maintenance/i }));

    const call = fetchMock.mock.calls.find(([u, o]) => typeof u === 'string' && u.includes('/nodes/node-local/maintenance') && o?.method === 'PATCH');
    expect(call).toBeDefined();
    expect(JSON.parse(call![1].body as string)).toEqual({ maintenance: true });
  });

  // Only the name opened a node; the rest of the card looked clickable and was not.
  describe('node card navigation', () => {
    const renderWithRoutes = () =>
      render(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Overview />} />
            <Route path="/nodes/:id" element={<p>node detail page</p>} />
          </Routes>
        </MemoryRouter>
      );

    it('opens the node when the card itself is clicked', async () => {
      renderWithRoutes();
      await screen.findByText('node-local');
      await userEvent.click(screen.getAllByText('Live CPU')[0]);
      expect(await screen.findByText('node detail page')).toBeInTheDocument();
    });

    it('still opens the node from its name', async () => {
      renderWithRoutes();
      await userEvent.click(await screen.findByRole('button', { name: 'node-local' }));
      expect(await screen.findByText('node detail page')).toBeInTheDocument();
    });

    it('does not navigate away when a control on the card is used', async () => {
      renderWithRoutes();
      await userEvent.click(await screen.findByRole('button', { name: /enter maintenance/i }));
      expect(screen.queryByText('node detail page')).not.toBeInTheDocument();
      expect(screen.getByText('node-local')).toBeInTheDocument();
    });
  });

  // A screen reader lists every card's ✕ — "Remove node" five times says nothing.
  it('names the node on its remove button', async () => {
    render(<Overview />, { wrapper: MemoryRouter });
    expect(await screen.findByRole('button', { name: 'Remove node node-local' })).toBeInTheDocument();
  });

  it('reads the drain state from the API rather than from local state', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => (String(url).includes('/nodes') ? jsonFor(url).map((n: Record<string, unknown>) => ({ ...n, maintenance: true })) : jsonFor(url)),
      } as Response)
    );
    render(<Overview />, { wrapper: MemoryRouter });

    // A node already draining when the page loads reads as such — the old
    // implementation always started empty, so a reload silently un-drained it.
    expect(await screen.findByText('maintenance')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /exit maintenance/i })).toBeInTheDocument();
  });
  // Consumers dead-letter on failure and nothing read that queue, so events could
  // pile up unnoticed indefinitely (#243).
  it('warns when events are stuck in the dead-letter queue', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () =>
          String(url).includes('/monitoring')
            ? { monitored: [], reachable: true, deadLetters: { status: 'messages-waiting', depth: 3 } }
            : jsonFor(url),
      } as Response)
    );
    render(<Overview />, { wrapper: MemoryRouter });

    expect(await screen.findByText(/could not be processed/)).toBeInTheDocument();
  });

  it('says nothing at all when the queue is empty', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () =>
          String(url).includes('/monitoring')
            ? { monitored: [], reachable: true, deadLetters: { status: 'empty', depth: 0 } }
            : jsonFor(url),
      } as Response)
    );
    render(<Overview />, { wrapper: MemoryRouter });
    await screen.findByText('node-local');

    // A healthy queue does not need a line of its own.
    expect(screen.queryByText(/dead-letter queue/)).not.toBeInTheDocument();
  });

  describe('recent activity', () => {
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

    function withServers(items: Record<string, unknown>[]) {
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: async () => (String(url).includes('/nodes') ? jsonFor(url) : { items, total: items.length, limit: 200, offset: 0 }),
        } as Response)
      );
    }

    it('words what happened, at the time it happened, newest first', async () => {
      withServers([
        { id: 'd1', name: 'web', dockerImage: 'nginx', nodeId: 'node-local', containerId: 'c', status: 'running', createdAt: at(60 * 24 * 7), startedAt: at(30), stoppedAt: null },
        { id: 'd2', name: 'mc', dockerImage: 'mc', nodeId: 'node-local', containerId: null, status: 'crashed', createdAt: at(60 * 24 * 7), startedAt: at(60), stoppedAt: at(2) },
      ]);
      render(<Overview />, { wrapper: MemoryRouter });

      const mc = await screen.findByRole('link', { name: 'mc' });
      // Not "mc is crashed", and not the week-old creation time.
      expect(mc.parentElement).toHaveTextContent('mc has crashed');
      expect(mc.parentElement?.nextElementSibling).toHaveTextContent('2m ago');
      const web = screen.getByRole('link', { name: 'web' });
      expect(web.parentElement).toHaveTextContent('web is running');
      expect(mc.compareDocumentPosition(web) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('opens the server from its name', async () => {
      withServers([{ id: 'd9', name: 'web', dockerImage: 'nginx', nodeId: 'node-local', containerId: null, status: 'stopped', createdAt: at(5), startedAt: null, stoppedAt: at(1) }]);
      render(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Overview />} />
            <Route path="/servers/:id" element={<p>server detail page</p>} />
          </Routes>
        </MemoryRouter>
      );
      await userEvent.click(await screen.findByRole('link', { name: 'web' }));
      expect(await screen.findByText('server detail page')).toBeInTheDocument();
    });
  });
});

// With NexusFleet's runner (#522) the New node form installs the machine.
describe('Overview — installing a node through NexusFleet', () => {
  type Answer = { status?: number; body: unknown };
  let jobAnswers: Answer[];
  const fetchMock = vi.fn();

  function respond(url: string, init?: RequestInit): Answer {
    if (url.endsWith('/config')) return { body: { edition: 'community', features: ['agent-link', 'fleet-install'] } };
    if (url.endsWith('/nodes/install/ssh-key')) return { body: { publicKey: 'ssh-ed25519 AAAA nexusfleet-runner' } };
    if (url.endsWith('/nodes/install') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (!body.address.startsWith('10.')) return { status: 400, body: { error: 'the install form has problems', problems: ['address: not reachable'] } };
      return { status: 202, body: { jobId: 'job-1' } };
    }
    if (url.includes('/nodes/install/job-1')) return jobAnswers.length > 1 ? jobAnswers.shift()! : jobAnswers[0];
    if (url.includes('/nodes')) return { body: [] };
    if (url.includes('/monitoring')) return { body: { monitored: [], reachable: false } };
    return { body: { items: [], total: 0, limit: 200, offset: 0 } };
  }

  beforeEach(() => {
    // The form remembers the job it follows; a test starts with none.
    sessionStorage.clear();
    jobAnswers = [{ body: { id: 'job-1', state: 'running', log: ['preflight: ok'], results: [] } }];
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const a = respond(String(url), init);
      const status = a.status ?? 200;
      return Promise.resolve({ ok: status < 300, status, statusText: 'x', json: async () => a.body } as Response);
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  async function openForm() {
    const { EditionProvider } = await import('../edition');
    render(
      <EditionProvider>
        <MemoryRouter>
          <Overview />
        </MemoryRouter>
      </EditionProvider>
    );
    await userEvent.click(await screen.findByRole('button', { name: /New node/ }));
    return screen.findByText(/Install node/);
  }

  it('shows the runner’s key as a line to paste on the new machine', async () => {
    await openForm();
    expect(await screen.findByText(/echo 'ssh-ed25519 AAAA nexusfleet-runner' >> ~\/\.ssh\/authorized_keys/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
  });

  it('starts the install and shows the job’s state and log', async () => {
    await openForm();
    await userEvent.type(screen.getByPlaceholderText(/192\.168\.1\.20/), '10.0.0.5');
    await userEvent.type(screen.getByPlaceholderText('ubuntu'), 'fleet');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));

    expect(await screen.findByText('Installing')).toBeInTheDocument();
    expect(await screen.findByText(/preflight: ok/)).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([u, i]) => String(u).endsWith('/nodes/install') && i?.method === 'POST');
    expect(JSON.parse(String(post![1].body))).toEqual({ address: '10.0.0.5', user: 'fleet', port: 22 });
  });

  it('installs a freshly installed machine with its user’s password, and forgets the password once sent', async () => {
    await openForm();
    await userEvent.click(screen.getByRole('radio', { name: /Password/ }));
    // No key to paste in this way in.
    expect(screen.queryByText(/echo 'ssh-ed25519/)).not.toBeInTheDocument();
    await userEvent.type(screen.getByPlaceholderText(/192\.168\.1\.20/), '10.0.0.5');
    await userEvent.type(screen.getByPlaceholderText('ubuntu'), 'tom');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    // The password is required in this way in.
    expect(await screen.findByText(/Enter the password of that user/)).toBeInTheDocument();

    const password = screen.getByLabelText(/Login password/);
    expect(password).toHaveAttribute('type', 'password');
    await userEvent.type(password, 'fresh-pass');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));

    await screen.findByText('Installing');
    const post = fetchMock.mock.calls.find(([u, i]) => String(u).endsWith('/nodes/install') && i?.method === 'POST');
    expect(JSON.parse(String(post![1].body))).toEqual({ address: '10.0.0.5', user: 'tom', port: 22, password: 'fresh-pass' });
    expect(sessionStorage.getItem('nexusinfra.fleetInstallJob')).not.toContain('fresh-pass');
  });

  it('shows a failed job’s error as NexusFleet words it, Fix included', async () => {
    jobAnswers = [{ body: { id: 'job-1', state: 'failed', error: 'SSH authentication failed. Fix: add the key shown above to ~/.ssh/authorized_keys', results: [] } }];
    await openForm();
    await userEvent.type(screen.getByPlaceholderText(/192\.168\.1\.20/), '10.0.0.5');
    await userEvent.type(screen.getByPlaceholderText('ubuntu'), 'fleet');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    // The Fix is set apart from the problem, so it is read first.
    expect(await screen.findByText(/add the key shown above/)).toBeInTheDocument();
    expect(screen.getByText('SSH authentication failed.')).toBeInTheDocument();
    expect(screen.getByText('Fix:').tagName).toBe('STRONG');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('says which step NexusFleet is on while it runs', async () => {
    jobAnswers = [{ body: { id: 'job-1', state: 'running', startedAt: new Date().toISOString(), log: ['x'], progress: { step: 'Docker', message: 'applying: Docker Engine installed and running' }, results: [] } }];
    await openForm();
    await userEvent.type(screen.getByPlaceholderText(/192\.168\.1\.20/), '10.0.0.5');
    await userEvent.type(screen.getByPlaceholderText('ubuntu'), 'fleet');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(await screen.findByText('Docker — applying: Docker Engine installed and running')).toBeInTheDocument();
    expect(screen.getByText(/running for 0:0\d/)).toBeInTheDocument();
  });

  it('takes the user out of "user@address", as people type it for ssh', async () => {
    await openForm();
    await userEvent.type(screen.getByPlaceholderText(/192\.168\.1\.20/), 'fleet@10.0.0.5');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    await screen.findByText('Installing');
    const post = fetchMock.mock.calls.find(([u, i]) => String(u).endsWith('/nodes/install') && i?.method === 'POST');
    expect(JSON.parse(String(post![1].body))).toEqual({ address: '10.0.0.5', user: 'fleet', port: 22 });
  });

  it('picks a running install up again after the form was hidden', async () => {
    await openForm();
    await userEvent.type(screen.getByPlaceholderText(/192\.168\.1\.20/), '10.0.0.5');
    await userEvent.type(screen.getByPlaceholderText('ubuntu'), 'fleet');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    await screen.findByText('Installing');
    await userEvent.click(screen.getByRole('button', { name: 'Hide' }));
    await userEvent.click(await screen.findByRole('button', { name: /New node/ }));
    expect(await screen.findByText('Installing 10.0.0.5')).toBeInTheDocument();
  });

  it('installs several machines from one list, and shows each one', async () => {
    const answers: Record<string, unknown> = {
      'job-1': { id: 'job-1', state: 'succeeded', results: [{ Host: 'node-a', Success: true, Changed: true, Steps: [] }] },
      'job-2': { id: 'job-2', state: 'running', progress: { step: 'Docker', message: 'applying' }, results: [] },
    };
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      let a = respond(u, init);
      if (u.endsWith('/nodes/install/batch')) {
        a = { status: 202, body: { jobs: [{ address: '10.0.0.5', jobId: 'job-1' }, { address: '10.0.0.6', jobId: 'job-2' }, { address: '10.0.0.7', error: 'the host is refused' }] } };
      }
      const id = /\/nodes\/install\/(job-\d)$/.exec(u)?.[1];
      if (id) a = { body: answers[id] };
      const status = a.status ?? 200;
      return Promise.resolve({ ok: status < 300, status, statusText: 'x', json: async () => a.body } as Response);
    });
    await openForm();
    await userEvent.click(screen.getByRole('button', { name: 'Several' }));
    await userEvent.type(screen.getByPlaceholderText(/192\.168\.1\.21/), '10.0.0.5{enter}10.0.0.6 node-b{enter}10.0.0.7');
    await userEvent.type(screen.getByPlaceholderText('ubuntu'), 'fleet');
    await userEvent.click(screen.getByRole('button', { name: 'Install 3' }));

    expect(await screen.findByText('Installing 3 machines')).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/nodes/install/batch'));
    expect(JSON.parse(String(post![1].body))).toEqual({
      machines: [{ address: '10.0.0.5' }, { address: '10.0.0.6', name: 'node-b' }, { address: '10.0.0.7' }],
      user: 'fleet',
      port: 22,
    });
    expect((await screen.findAllByText('Installed', { selector: '.fleet-machine__state' })).length).toBe(1);
    expect(await screen.findByText('Installing — Docker')).toBeInTheDocument();
    expect(screen.getByText('Not started')).toBeInTheDocument();
    expect(screen.getByText('the host is refused')).toBeInTheDocument();
  });

  it('opens as a dialog, and keeps following a hidden install on the New node tile (#579)', async () => {
    await openForm();
    expect(screen.getByRole('dialog', { name: 'Install node' })).toBeInTheDocument();
    await userEvent.type(screen.getByPlaceholderText(/192\.168\.1\.20/), '10.0.0.5');
    await userEvent.type(screen.getByPlaceholderText('ubuntu'), 'fleet');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    await screen.findByText('Installing');
    await userEvent.click(screen.getByRole('button', { name: 'Hide' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(await screen.findByText('Installing 10.0.0.5')).toBeInTheDocument();
    // Hidden, the job is still asked about: the tile hears that it failed.
    jobAnswers = [{ body: { id: 'job-1', state: 'failed', error: 'SSH authentication failed. Fix: add the key', results: [] } }];
    expect(await screen.findByText('Install of 10.0.0.5 failed', {}, { timeout: 4000 })).toBeInTheDocument();
  });

  it('links to the new node once it is healthy', async () => {
    jobAnswers = [{ body: { id: 'job-1', state: 'succeeded', results: [{ Host: 'node-10-0-0-5', Success: true, Changed: true, Steps: [{ Step: 'Docker', Outcome: 'Applied' }] }] } }];
    await openForm();
    await userEvent.type(screen.getByPlaceholderText(/192\.168\.1\.20/), '10.0.0.5');
    await userEvent.type(screen.getByPlaceholderText('ubuntu'), 'fleet');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(await screen.findByRole('link', { name: 'Open node-10-0-0-5' })).toHaveAttribute('href', '/nodes/node-10-0-0-5');
    expect(screen.getByText(': done')).toBeInTheDocument();
  });

  it('lists the problems of a refused form', async () => {
    await openForm();
    await userEvent.type(screen.getByPlaceholderText(/192\.168\.1\.20/), 'bad.example');
    await userEvent.type(screen.getByPlaceholderText('ubuntu'), 'fleet');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(await screen.findByText('address: not reachable')).toBeInTheDocument();
  });

  it('keeps the register-only form without the feature', async () => {
    fetchMock.mockImplementation((url: string) => {
      const body = String(url).endsWith('/config') ? { edition: 'community', features: ['agent-link'] } : respond(String(url)).body;
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    });
    const { EditionProvider } = await import('../edition');
    render(
      <EditionProvider>
        <MemoryRouter>
          <Overview />
        </MemoryRouter>
      </EditionProvider>
    );
    await userEvent.click(await screen.findByRole('button', { name: /New node/ }));
    expect(await screen.findByText('Register node')).toBeInTheDocument();
    expect(screen.queryByText(/Install node/)).not.toBeInTheDocument();
  });
});
