import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { NodeProxyLink, ServerDomains } from './ProxyCards';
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
    <MemoryRouter>
      <ToastProvider>
        <DialogProvider>{ui}</DialogProvider>
      </ToastProvider>
    </MemoryRouter>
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
    expect(within(screen.getByRole('list', { name: 'Domains of site' })).getByText('LAN only')).toBeInTheDocument();
    expect(screen.getByText(/Answered by box/)).toHaveTextContent('point DNS at 192.168.0.50');
    expect(screen.getByRole('link', { name: 'All domains' })).toHaveAttribute('href', '/proxy');
  });

  it('says a published port goes around the proxy, and closes only that one', async () => {
    const calls = stubFetch('admin', () => routesAnswer({ routes: [ROUTE] }));
    renderIn(<ServerDomains deployment={SERVER} />);
    expect(await screen.findByText(/also reaches this server directly/)).toHaveTextContent('Port 8000');
    await userEvent.click(screen.getByRole('button', { name: 'Close it' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Close port' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body))).toEqual({ ports: { '2456': '2456/udp' } });
  });

  it('never offers to close a game\'s own port, and says its domain is not proxied', async () => {
    stubFetch('admin', () => routesAnswer({ routes: [{ ...ROUTE, gamePortProblem: 'port 80 is the game port' }] }));
    renderIn(<ServerDomains deployment={SERVER} />);
    expect(await screen.findByText(/does not go through the proxy/)).toHaveTextContent('port 80 is the game port');
    expect(screen.queryByRole('button', { name: 'Close it' })).toBeNull();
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

  it('changes a domain\'s port and opens it to everyone, sending only what changed', async () => {
    const calls = stubFetch('admin', (_path, init) =>
      init?.method === 'PATCH' ? { route: { ...ROUTE, containerPort: 8080, lanOnly: false }, sync: OK } : routesAnswer({ routes: [ROUTE] })
    );
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change shop.example.com' }));
    const form = screen.getByRole('form', { name: 'Change shop.example.com' });
    const port = within(form).getByLabelText('Container port of shop.example.com');
    await userEvent.clear(port);
    await userEvent.type(port, '8080');
    await userEvent.click(within(form).getByLabelText('LAN only'));
    expect(within(form).getByText(/from the internet too/)).toBeInTheDocument();
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.init?.method === 'PATCH')!;
    expect(patch.path).toMatch(/\/deployments\/dep-1\/routes\/r1$/);
    expect(JSON.parse(String(patch.init!.body))).toEqual({ containerPort: 8080, lanOnly: false });
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Change shop.example.com' })).toBeNull());
  });

  it('sends nothing when a change is saved unchanged or cancelled', async () => {
    const calls = stubFetch('admin', () => routesAnswer({ routes: [ROUTE] }));
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change shop.example.com' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(screen.getByRole('button', { name: 'Change shop.example.com' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form')).toBeNull();
    expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(false);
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

describe('NodeProxyLink', () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('points an administrator at the Proxy tab', async () => {
    stubFetch('admin', () => ({}));
    renderIn(<NodeProxyLink />);
    expect(await screen.findByRole('link', { name: 'Proxy' })).toHaveAttribute('href', '/proxy');
  });

  it('shows nothing to anyone else', async () => {
    const calls = stubFetch('user', () => ({}));
    renderIn(<NodeProxyLink />);
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(screen.queryByRole('link')).toBeNull();
  });
});
