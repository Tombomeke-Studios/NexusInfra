import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NodeProxyCard, ServerDomains } from './ProxyCards';
import { ToastProvider } from './Toast';
import { DialogProvider } from './Dialog';
import type { DeploymentDetail } from '../api';

// The reverse proxy's two cards: a server's domains and a node's proxy. Both
// administrators only; the API decides, these only avoid offering what it refuses.

const SERVER = { id: 'dep-1', name: 'site', nodeId: 'node-1', ports: { '8000': '80', '2456': '2456/udp' } } as unknown as DeploymentDetail;
const ROUTE = { id: 'r1', deploymentId: 'dep-1', domain: 'shop.example.com', containerPort: 80, lanOnly: true, createdBy: 'u', createdAt: '' };

type Handler = (path: string, init?: RequestInit) => unknown;

function stubFetch(role: string, handler: Handler) {
  const calls: { path: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      calls.push({ path, init });
      const body = path.endsWith('/me') || path.includes('/auth/me') ? { id: 'u', email: 'a@b.c', platformRole: role } : handler(path, init);
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    })
  );
  return calls;
}

const renderIn = (ui: React.ReactElement) =>
  render(
    <ToastProvider>
      <DialogProvider>{ui}</DialogProvider>
    </ToastProvider>
  );

const ENTRY = { id: 'node-1', name: 'box', address: '192.168.0.50', serves: true };
const routesAnswer = (over: Record<string, unknown> = {}) => ({ routes: [], node: { id: 'node-1', name: 'box', role: 'entry' }, entryNodes: [ENTRY], problem: null, ...over });
const OK = { ok: true, nodes: [] };

describe('ServerDomains', () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows nothing to someone who is not an administrator', async () => {
    const calls = stubFetch('user', () => ({}));
    renderIn(<ServerDomains deployment={SERVER} />);
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(screen.queryByText('Domains')).toBeNull();
    expect(calls.some((c) => c.path.includes('/routes'))).toBe(false);
  });

  it('lists the server\'s domains, who answers for them and where DNS points', async () => {
    stubFetch('admin', () => routesAnswer({ routes: [ROUTE] }));
    renderIn(<ServerDomains deployment={SERVER} />);
    expect(await screen.findByText('shop.example.com')).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByText('LAN only')).toBeInTheDocument();
    expect(screen.getByText(/Answered by box/)).toHaveTextContent('point DNS at 192.168.0.50');
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('says why nothing answers for its domains', async () => {
    stubFetch('admin', () => routesAnswer({ routes: [ROUTE], node: { id: 'node-2', name: 'gpu', role: 'off' }, entryNodes: [{ ...ENTRY, serves: false }], problem: 'the reverse proxy is off on gpu' }));
    renderIn(<ServerDomains deployment={SERVER} />);
    expect(await screen.findByRole('note')).toHaveTextContent(/nothing answers for them yet: the reverse proxy is off on gpu/);
    expect(screen.queryByText(/Answered by/)).toBeNull();
  });

  it('offers the server\'s TCP ports and adds a domain, LAN only by default', async () => {
    const calls = stubFetch('admin', (path, init) =>
      init?.method === 'POST' ? { route: { ...ROUTE, domain: 'new.example.com' }, sync: OK } : routesAnswer()
    );
    renderIn(<ServerDomains deployment={SERVER} />);
    expect(await screen.findByText(/No domain goes to this server yet/)).toBeInTheDocument();
    expect(screen.getByLabelText('Container port')).toHaveValue(80);
    await userEvent.type(screen.getByLabelText('Domain'), 'new.example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add domain' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.init?.method === 'POST')!;
    expect(post.path).toContain('/deployments/dep-1/routes');
    expect(JSON.parse(String(post.init!.body))).toEqual({ domain: 'new.example.com', containerPort: 80, lanOnly: true });
  });

  it('warns before a domain is opened to everyone', async () => {
    stubFetch('admin', () => routesAnswer());
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByLabelText('LAN only'));
    expect(screen.getByText(/from the internet too/)).toBeInTheDocument();
  });

  it('asks before removing a domain', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'DELETE' ? { sync: OK } : routesAnswer({ routes: [ROUTE] })));
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Remove shop.example.com' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove domain' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'DELETE' && c.path.endsWith('/deployments/dep-1/routes/r1'))).toBe(true));
  });
});

describe('NodeProxyCard', () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const STATUS = { running: false, role: 'off', ports: null, routes: null, configuredPorts: { http: 80, https: 443, forward: 8480 }, problem: null };
  const PROXY = {
    role: 'off',
    address: null as string | null,
    lanRanges: ['10.0.0.0/8', '192.168.0.0/16'],
    lanRangesAreDefault: true,
    connection: 'direct',
    routes: [],
    entryNodes: [] as unknown[],
    agent: { reachable: true, status: STATUS },
  };
  const patchBody = (calls: ReturnType<typeof stubFetch>) => JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body));

  it('makes the node an entry node, with the address typed', async () => {
    const calls = stubFetch('owner', (_path, init) => (init?.method === 'PATCH' ? { ...PROXY, role: 'entry', sync: OK } : PROXY));
    renderIn(<NodeProxyCard nodeId="node-1" />);
    await userEvent.type(await screen.findByLabelText('LAN address'), '192.168.0.50');
    await userEvent.selectOptions(screen.getByLabelText('Proxy role'), 'entry');
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(patchBody(calls)).toEqual({ role: 'entry', address: '192.168.0.50' });
  });

  it('saves the address on its own', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'PATCH' ? { ...PROXY, sync: OK } : { ...PROXY, address: '192.168.0.5' }));
    renderIn(<NodeProxyCard nodeId="node-1" />);
    const field = await screen.findByLabelText('LAN address');
    expect(field).toHaveValue('192.168.0.5');
    expect(screen.getByRole('button', { name: 'Save address' })).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, '192.168.0.50');
    await userEvent.click(screen.getByRole('button', { name: 'Save address' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(patchBody(calls)).toEqual({ address: '192.168.0.50' });
  });

  it('saves LAN ranges typed one per line', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'PATCH' ? { ...PROXY, sync: OK } : PROXY));
    renderIn(<NodeProxyCard nodeId="node-1" />);
    const box = await screen.findByLabelText('LAN ranges, one per line');
    expect(box).toHaveValue('10.0.0.0/8\n192.168.0.0/16');
    await userEvent.clear(box);
    await userEvent.type(box, '10.1.0.0/16{enter}10.2.0.0/16');
    await userEvent.click(screen.getByRole('button', { name: 'Save ranges' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(patchBody(calls)).toEqual({ lanRanges: ['10.1.0.0/16', '10.2.0.0/16'] });
  });

  it('shows what the node failed to take', async () => {
    stubFetch('admin', (_path, init) =>
      init?.method === 'PATCH' ? { ...PROXY, role: 'entry', sync: { ok: false, nodes: [{ id: 'node-1', name: 'box', ok: false, error: 'port 80 is taken' }] } } : { ...PROXY, address: '192.168.0.50' }
    );
    renderIn(<NodeProxyCard nodeId="node-1" />);
    await userEvent.selectOptions(await screen.findByLabelText('Proxy role'), 'entry');
    expect(await screen.findByText(/box did not take it: port 80 is taken/)).toBeInTheDocument();
  });

  it('leaves out an answer that is not the proxy\'s rather than crashing the page', async () => {
    const calls = stubFetch('admin', () => []);
    renderIn(<NodeProxyCard nodeId="node-1" />);
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/nodes/node-1/proxy'))).toBe(true));
    expect(screen.getByText('Reverse proxy')).toBeInTheDocument();
    expect(screen.queryByLabelText('Proxy role')).toBeNull();
  });

  it('says what the node is doing, and its forwarding port', async () => {
    stubFetch('admin', () => ({
      ...PROXY,
      role: 'entry',
      address: '192.168.0.50',
      entryNodes: [{ id: 'node-1', name: 'box', address: '192.168.0.50' }],
      agent: { reachable: true, status: { ...STATUS, running: true, role: 'entry', ports: { http: 80, https: 443, forward: 8480 } } },
    }));
    renderIn(<NodeProxyCard nodeId="node-1" />);
    expect(await screen.findByText('Running on ports 80 (HTTP) and 443 (HTTPS) · forwarding on 8480')).toBeInTheDocument();
    expect(screen.getByText(/Forwarding port:/)).toHaveTextContent('8480');
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('warns that nothing is answered without an entry node, and that a node behind NAT cannot be reached', async () => {
    stubFetch('admin', () => ({ ...PROXY, role: 'internal', address: '10.0.0.5', connection: 'outbound' }));
    renderIn(<NodeProxyCard nodeId="node-1" />);
    const notes = await screen.findAllByRole('note');
    expect(notes.map((n) => n.textContent).join(' ')).toMatch(/behind NAT.*No node is an entry node yet/);
  });
});
