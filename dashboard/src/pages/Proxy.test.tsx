import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Proxy } from './Proxy';
import { ToastProvider } from '../components/Toast';
import { DialogProvider } from '../components/Dialog';

// The Proxy tab: every node's part in the reverse proxy and every domain. The
// API decides who may; these check what the page shows and sends.

const STATUS = { running: true, role: 'entry', ports: { http: 80, https: 443, forward: 8480 }, routes: 1, configuredPorts: { http: 80, https: 443, forward: 8480 }, problem: null };
const node = (over: Record<string, unknown> = {}) => ({
  id: 'node-1',
  name: 'box',
  role: 'entry',
  address: null,
  effectiveAddress: { address: '192.168.0.229', source: 'machine' },
  lanRanges: ['10.0.0.0/8', '192.168.0.0/16'],
  lanRangesAreDefault: true,
  connection: 'direct',
  agent: { reachable: true, status: STATUS },
  ...over,
});
const route = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  deploymentId: 'dep-1',
  domain: 'shop.example.com',
  containerPort: 80,
  lanOnly: true,
  createdBy: 'u',
  createdAt: '',
  serverName: 'site',
  node: { id: 'node-1', name: 'box' },
  entryNodeIds: ['node-1'],
  problem: null,
  ...over,
});
const OK = { ok: true, nodes: [] };

type Handler = (path: string, init?: RequestInit) => unknown;

function stubFetch(handler: Handler) {
  const calls: { path: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      calls.push({ path, init });
      return Promise.resolve({ ok: true, status: 200, json: async () => handler(path, init) } as Response);
    })
  );
  return calls;
}

const overview = (over: Record<string, unknown> = {}) => ({ nodes: [node(), node({ id: 'node-2', name: 'gpu', role: 'off', address: null, effectiveAddress: null, agent: { reachable: true, status: { ...STATUS, running: false, role: 'off', ports: null } } })], routes: [route()], ...over });
const DEPLOYMENTS = { items: [{ id: 'dep-2', name: 'wiki' }, { id: 'dep-1', name: 'site' }], total: 2, limit: 200, offset: 0 };

const renderPage = () =>
  render(
    <MemoryRouter>
      <ToastProvider>
        <DialogProvider>
          <Proxy />
        </DialogProvider>
      </ToastProvider>
    </MemoryRouter>
  );

describe('Proxy page', () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const routed: Handler = (path, init) => {
    if (path.endsWith('/proxy') && !init?.method) return overview();
    if (path.includes('/deployments?')) return DEPLOYMENTS;
    if (path.endsWith('/deployments/dep-2')) return { id: 'dep-2', name: 'wiki', ports: { '8080': '3000' } };
    return { sync: OK, route: route({ domain: 'wiki.example.com' }) };
  };

  it('says where DNS points, and lists every node and every domain', async () => {
    stubFetch(routed);
    renderPage();
    await userEvent.hover(await screen.findByRole('button', { name: 'Where to point DNS' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent("Point your domains' DNS — and your router's ports 80 and 443 — at 192.168.0.229.");
    expect(screen.getByRole('region', { name: 'Proxy on box' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Proxy on gpu' })).toBeInTheDocument();
    const row = within(screen.getByRole('table')).getByText('shop.example.com').closest('tr')!;
    expect(row).toHaveTextContent('site');
    expect(row).toHaveTextContent('on box');
    expect(row).toHaveTextContent('LAN only');
    expect(within(row).getByRole('link', { name: 'site' })).toHaveAttribute('href', '/servers/dep-1');
  });

  it('warns when no node is an entry node, and says why a domain is not answered', async () => {
    stubFetch(() => overview({ nodes: [node({ role: 'internal' })], routes: [route({ entryNodeIds: [], problem: 'no node is an entry node yet — make one on the Proxy tab' })] }));
    renderPage();
    expect(await screen.findByText(/No node is an entry node yet, so no domain is answered/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing answers: no node is an entry node yet/)).toBeInTheDocument();
  });

  it('makes a node an entry node, with the address typed', async () => {
    const calls = stubFetch((path, init) => (init?.method === 'PATCH' ? { ...node(), sync: OK } : routed(path, init)));
    renderPage();
    const gpu = await screen.findByRole('region', { name: 'Proxy on gpu' });
    expect(within(gpu).getByText(/No address found for this node yet/)).toBeInTheDocument();
    await userEvent.type(within(gpu).getByLabelText('Address override for gpu'), '192.168.0.50');
    await userEvent.selectOptions(within(gpu).getByLabelText('Role of gpu'), 'internal');
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.init?.method === 'PATCH')!;
    expect(patch.path).toContain('/nodes/node-2/proxy');
    expect(JSON.parse(String(patch.init!.body))).toEqual({ role: 'internal', address: '192.168.0.50' });
  });

  it('shows the address found on the machine, and needs none typed to set a role', async () => {
    const calls = stubFetch((path, init) => (init?.method === 'PATCH' ? { ...node(), sync: OK } : routed(path, init)));
    renderPage();
    const box = await screen.findByRole('region', { name: 'Proxy on box' });
    expect(within(box).getByText(/Reached at/)).toHaveTextContent('Reached at 192.168.0.229 (found on the machine)');
    expect(within(box).getByLabelText('Address override for box')).toHaveValue('');
    await userEvent.selectOptions(within(box).getByLabelText('Role of box'), 'internal');
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body))).toEqual({ role: 'internal' });
  });

  it('clears a typed address to go back to the detected one', async () => {
    const calls = stubFetch((path, init) =>
      init?.method === 'PATCH' ? { ...node(), sync: OK } : path.endsWith('/proxy') ? overview({ nodes: [node({ address: '10.0.0.9', effectiveAddress: { address: '10.0.0.9', source: 'set' } })] }) : routed(path, init)
    );
    renderPage();
    const field = await screen.findByLabelText('Address override for box');
    expect(screen.getByText(/Reached at/)).toHaveTextContent('(typed in)');
    await userEvent.clear(field);
    await userEvent.click(screen.getByRole('button', { name: 'Use the detected address' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body))).toEqual({ address: null });
  });

  it('saves a node\'s LAN ranges typed one per line', async () => {
    const calls = stubFetch((path, init) => (init?.method === 'PATCH' ? { ...node(), sync: OK } : routed(path, init)));
    renderPage();
    const box = await screen.findByLabelText('LAN ranges of box, one per line');
    await userEvent.clear(box);
    await userEvent.type(box, '10.1.0.0/16{enter}10.2.0.0/16');
    await userEvent.click(within(screen.getByRole('region', { name: 'Proxy on box' })).getByRole('button', { name: 'Save ranges' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body))).toEqual({ lanRanges: ['10.1.0.0/16', '10.2.0.0/16'] });
  });

  it('shows what a node failed to take', async () => {
    stubFetch((path, init) => (init?.method === 'PATCH' ? { ...node(), sync: { ok: false, nodes: [{ id: 'node-1', name: 'box', ok: false, error: 'port 80 is taken' }] } } : routed(path, init)));
    renderPage();
    await userEvent.selectOptions(await screen.findByLabelText('Role of box'), 'internal');
    expect(await screen.findByText(/box did not take it: port 80 is taken/)).toBeInTheDocument();
  });

  it('adds a domain to any server, suggesting its ports, LAN only by default', async () => {
    const calls = stubFetch(routed);
    renderPage();
    const form = await screen.findByRole('form', { name: 'Add a domain' });
    await waitFor(() => expect(within(form).getByRole('option', { name: 'wiki' })).toBeInTheDocument());
    // Sorted by name.
    expect(within(form).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose a server', 'site', 'wiki']);
    await userEvent.selectOptions(within(form).getByLabelText('Server'), 'dep-2');
    await waitFor(() => expect(within(form).getByLabelText('Container port')).toHaveValue(3000));
    await userEvent.type(within(form).getByLabelText('Domain'), 'wiki.example.com');
    await userEvent.click(within(form).getByRole('button', { name: 'Add domain' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.init?.method === 'POST')!;
    expect(post.path).toContain('/deployments/dep-2/routes');
    expect(JSON.parse(String(post.init!.body))).toEqual({ domain: 'wiki.example.com', containerPort: 3000, lanOnly: true });
  });

  it('changes a domain\'s port and who may reach it in its row, through its server', async () => {
    const calls = stubFetch((path, init) =>
      init?.method === 'PATCH' && path.includes('/routes/') ? { route: route({ containerPort: 8080, lanOnly: false }), sync: OK } : routed(path, init)
    );
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Change shop.example.com' }));
    const port = screen.getByLabelText('Container port of shop.example.com');
    await userEvent.clear(port);
    await userEvent.type(port, '8080');
    await userEvent.click(screen.getByRole('checkbox', { name: 'shop.example.com is LAN only' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH' && c.path.endsWith('/deployments/dep-1/routes/r1'))).toBe(true));
    const patch = calls.find((c) => c.init?.method === 'PATCH' && c.path.includes('/routes/'))!;
    expect(JSON.parse(String(patch.init!.body))).toEqual({ containerPort: 8080, lanOnly: false });
  });

  it('sends nothing for a change that changes nothing, and leaves the row on Cancel', async () => {
    const calls = stubFetch(routed);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Change shop.example.com' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(screen.getByRole('button', { name: 'Change shop.example.com' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Container port of shop.example.com')).toBeNull();
    expect(calls.some((c) => c.init?.method === 'PATCH' && c.path.includes('/routes/'))).toBe(false);
  });

  it('asks before removing a domain, and removes it through its server', async () => {
    const calls = stubFetch(routed);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Remove shop.example.com' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove domain' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'DELETE' && c.path.endsWith('/deployments/dep-1/routes/r1'))).toBe(true));
  });

  it('says so to someone who is not an administrator', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({ error: 'forbidden' }) } as Response));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Only platform administrators can see this page.');
  });

  it('leaves out an answer that is not the overview rather than crashing', async () => {
    stubFetch(() => []);
    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled());
    expect(screen.queryByText('Nodes')).toBeNull();
  });
});
