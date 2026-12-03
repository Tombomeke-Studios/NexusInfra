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

  it('lists the server\'s domains, and says when the node\'s proxy is off', async () => {
    stubFetch('admin', () => ({ routes: [ROUTE], node: { id: 'node-1', name: 'box', proxyEnabled: false } }));
    renderIn(<ServerDomains deployment={SERVER} />);
    expect(await screen.findByText('shop.example.com')).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByText('LAN only')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(/reverse proxy is off on box/);
  });

  it('offers the server\'s TCP ports and adds a domain, LAN only by default', async () => {
    const calls = stubFetch('admin', (path, init) =>
      init?.method === 'POST' ? { route: { ...ROUTE, domain: 'new.example.com' }, sync: { ok: true } } : { routes: [], node: { id: 'node-1', name: 'box', proxyEnabled: true } }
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
    stubFetch('admin', () => ({ routes: [], node: { id: 'node-1', name: 'box', proxyEnabled: true } }));
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByLabelText('LAN only'));
    expect(screen.getByText(/from the internet too/)).toBeInTheDocument();
  });

  it('asks before removing a domain', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'DELETE' ? { sync: { ok: true } } : { routes: [ROUTE], node: { id: 'node-1', name: 'box', proxyEnabled: true } }));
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

  const PROXY = {
    enabled: false,
    lanRanges: ['10.0.0.0/8', '192.168.0.0/16'],
    lanRangesAreDefault: true,
    routes: [],
    agent: { reachable: true, status: { running: false, ports: null, routes: null, configuredPorts: { http: 80, https: 443 }, problem: null } },
  };

  it('switches the proxy on', async () => {
    const calls = stubFetch('owner', (_path, init) => (init?.method === 'PATCH' ? { enabled: true, lanRanges: PROXY.lanRanges, lanRangesAreDefault: true, sync: { ok: true } } : PROXY));
    renderIn(<NodeProxyCard nodeId="node-1" />);
    await userEvent.click(await screen.findByLabelText('Run a reverse proxy on this node'));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body))).toEqual({ enabled: true });
  });

  it('saves LAN ranges typed one per line', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'PATCH' ? { ...PROXY, sync: { ok: true } } : PROXY));
    renderIn(<NodeProxyCard nodeId="node-1" />);
    const box = await screen.findByLabelText('LAN ranges, one per line');
    expect(box).toHaveValue('10.0.0.0/8\n192.168.0.0/16');
    await userEvent.clear(box);
    await userEvent.type(box, '10.1.0.0/16{enter}10.2.0.0/16');
    await userEvent.click(screen.getByRole('button', { name: 'Save ranges' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body))).toEqual({ lanRanges: ['10.1.0.0/16', '10.2.0.0/16'] });
  });

  it('leaves out an answer that is not the proxy\'s rather than crashing the page', async () => {
    const calls = stubFetch('admin', () => []);
    renderIn(<NodeProxyCard nodeId="node-1" />);
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/nodes/node-1/proxy'))).toBe(true));
    expect(screen.getByText('Reverse proxy')).toBeInTheDocument();
    expect(screen.queryByLabelText('Run a reverse proxy on this node')).toBeNull();
  });

  it('says what the node is doing', async () => {
    stubFetch('admin', () => ({ ...PROXY, enabled: true, agent: { reachable: true, status: { ...PROXY.agent.status, running: true, ports: { http: 80, https: 443 } } } }));
    renderIn(<NodeProxyCard nodeId="node-1" />);
    expect(await screen.findByText('Running on ports 80 (HTTP) and 443 (HTTPS)')).toBeInTheDocument();
  });
});
