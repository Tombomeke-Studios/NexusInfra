import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { NodeProxyLink, ServerDomains } from './ProxyCards';
import { ToastProvider } from './Toast';
import { DialogProvider } from './Dialog';
import type { DeploymentDetail } from '../api';
import { permissionsFor } from '../test/permissions';

// The reverse proxy's two cards: a server's domains and a node's proxy. Both
// administrators only; the API decides, these only avoid offering what it refuses.

const SERVER = { id: 'dep-1', name: 'site', nodeId: 'node-1', ports: { '8000': '80', '2456': '2456/udp' } } as unknown as DeploymentDetail;
const ROUTE = { id: 'r1', deploymentId: 'dep-1', domain: 'shop.example.com', entryPort: 80, protocol: 'http', containerPort: 80, lanOnly: true, createdBy: 'u', createdAt: '' };
const ROUTE443 = { ...ROUTE, id: 'r2', entryPort: 443, protocol: 'https' };
const GAME_TCP = { ...ROUTE, id: 'r5', domain: 'play.example.com', entryPort: 7777, protocol: 'tcp', containerPort: 7777, lanOnly: false };
const GAME_UDP = { ...GAME_TCP, id: 'r6', protocol: 'udp' };

type Handler = (path: string, init?: RequestInit) => unknown;

function stubFetch(role: string, handler: Handler) {
  const calls: { path: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      calls.push({ path, init });
      const body = path.endsWith('/me') || path.includes('/auth/me') ? { id: 'u', email: 'a@b.c', platformRole: role, permissions: permissionsFor(role) } : handler(path, init);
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
/** Unfold a domain: folded, a group shows only its name. */
const openGroup = (domain: string) => userEvent.click(screen.getByText(domain, { selector: '.domain-group__name' }));
/** Type a new domain's name and press Add domain: its group opens with one line for where it goes. */
async function startDomain(domain: string) {
  await userEvent.type(screen.getByLabelText('Domain'), domain);
  await userEvent.click(screen.getByRole('button', { name: 'Add domain' }));
}
/** How the route on :80 is named on its buttons. */
const SHOP = 'shop.example.com on :80 HTTP';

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
    expect(within(screen.getByRole('group', { name: 'Domains of site' })).getByText('LAN only')).toBeInTheDocument();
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

  it('asks for a new domain\'s name, then its first port and protocol, and makes that one route', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'POST' ? { route: { ...ROUTE, domain: 'new.example.com' }, sync: OK } : routesAnswer()));
    renderIn(<ServerDomains deployment={SERVER} />);
    expect(await screen.findByText(/No domain goes to this server yet/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Container port/)).toBeNull();
    await startDomain('New.example.com');
    const form = screen.getByRole('form', { name: 'Where new.example.com goes' });
    // No port is assumed: the Add button waits for one.
    expect(within(form).getByLabelText('Entry port of new.example.com')).toHaveValue(null);
    expect(within(form).getByRole('button', { name: 'Add' })).toBeDisabled();
    // The server's first port, LAN only by default.
    expect(within(form).getByLabelText('Container port of new.example.com')).toHaveValue(80);
    expect(within(form).getByLabelText('new.example.com is LAN only')).toBeChecked();
    await userEvent.type(within(form).getByLabelText('Entry port of new.example.com'), '80');
    expect(within(form).getByLabelText('Protocol of new.example.com')).toHaveValue('http');
    await userEvent.click(within(form).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.init?.method === 'POST')!;
    expect(post.path).toContain('/deployments/dep-1/routes');
    expect(JSON.parse(String(post.init!.body))).toEqual({ domain: 'new.example.com', containerPort: 80, lanOnly: true, entryPort: 80, protocol: 'http' });
    expect(await screen.findByText('new.example.com on :80 HTTP now goes to port 80')).toBeInTheDocument();
  });

  it('gives Minecraft its own port, 25565 first', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'POST' ? { route: { ...ROUTE, domain: 'mc.example.com' }, sync: OK } : routesAnswer()));
    renderIn(<ServerDomains deployment={{ ...SERVER, type: 'minecraft-java', ports: { '25565': '25565' } } as DeploymentDetail} />);
    await screen.findByText(/No domain goes to this server yet/);
    await startDomain('mc.example.com');
    const form = screen.getByRole('form', { name: 'Where mc.example.com goes' });
    await userEvent.selectOptions(within(form).getByLabelText('Protocol of mc.example.com'), 'minecraft');
    expect(within(form).getByLabelText('Entry port of mc.example.com')).toHaveValue(25565);
    expect(within(form).getByLabelText('Container port of mc.example.com')).toHaveValue(25565);
    await userEvent.click(within(form).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'POST')!.init!.body))).toMatchObject({ entryPort: 25565, protocol: 'minecraft', containerPort: 25565 });
  });

  it('opens a domain that is already here, and lets another server\'s name take a port of its own', async () => {
    stubFetch('admin', () => routesAnswer({ routes: [ROUTE], elsewhere: [{ domain: 'api.example.com', entryPort: 80, protocol: 'http', serverName: 'api' }] }));
    renderIn(<ServerDomains deployment={SERVER} />);
    await screen.findByText('shop.example.com');
    await startDomain('Shop.example.com');
    expect(screen.getByText(/already here — press \+ beside it/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Where shop.example.com goes' })).toBeNull();
    await userEvent.clear(screen.getByLabelText('Domain'));
    await startDomain('api.example.com');
    const form = screen.getByRole('form', { name: 'Where api.example.com goes' });
    await userEvent.type(within(form).getByLabelText('Entry port of api.example.com'), '80');
    expect(within(form).getByText('api.example.com on :80 already goes to api')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Add' })).toBeDisabled();
    await userEvent.clear(within(form).getByLabelText('Entry port of api.example.com'));
    await userEvent.type(within(form).getByLabelText('Entry port of api.example.com'), '8080');
    expect(within(form).getByRole('button', { name: 'Add' })).toBeEnabled();
  });

  it('groups a domain\'s routes under its name with a + always beside it, each web port a link', async () => {
    stubFetch('admin', () =>
      routesAnswer({ routes: [ROUTE, ROUTE443, { ...ROUTE, id: 'r3', entryPort: 9443, protocol: 'https', containerPort: 8443 }, { ...ROUTE, id: 'r4', entryPort: 25565, protocol: 'minecraft', containerPort: 25565 }] })
    );
    renderIn(<ServerDomains deployment={SERVER} />);
    await screen.findByText('shop.example.com');
    // Folded, the name, how many ports, and the + — whatever its routes speak.
    expect(screen.getByRole('button', { name: 'Add a port to shop.example.com' })).toBeInTheDocument();
    expect(screen.getByText('4 ports')).toBeInTheDocument();
    // On a phone the name may break only after a dot, never inside "com".
    expect(screen.getByText('shop.example.com', { selector: '.domain-group__name' }).querySelectorAll('wbr')).toHaveLength(2);
    await openGroup('shop.example.com');
    const list = screen.getByRole('list', { name: 'Where shop.example.com goes' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
    expect(within(list).getByRole('link', { name: ':80 HTTP' })).toHaveAttribute('href', 'http://shop.example.com/');
    expect(within(list).getByRole('link', { name: ':443 HTTPS' })).toHaveAttribute('href', 'https://shop.example.com/');
    expect(within(list).getByRole('link', { name: ':9443 HTTPS' })).toHaveAttribute('href', 'https://shop.example.com:9443/');
    expect(within(list).queryByRole('link', { name: ':25565 Minecraft' })).toBeNull();
    expect(within(list).getByText('Minecraft')).toBeInTheDocument();
    expect(screen.getAllByText('shop.example.com')).toHaveLength(1);
    expect(within(list).getAllByText('→ :80')).toHaveLength(2);
  });

  it('adds a line for another port with the + beside the domain', async () => {
    const calls = stubFetch('admin', (_path, init) =>
      init?.method === 'POST'
        ? { route: { ...ROUTE, id: 'r9', entryPort: 9000, containerPort: 3000 }, sync: OK }
        : routesAnswer({ routes: [ROUTE, ROUTE443], elsewhere: [{ domain: 'shop.example.com', entryPort: 8080, protocol: 'http', serverName: 'other' }] })
    );
    renderIn(<ServerDomains deployment={SERVER} />);
    await screen.findByText('shop.example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add a port to shop.example.com' }));
    const form = screen.getByRole('form', { name: 'New port for shop.example.com' });
    const entry = within(form).getByLabelText('Entry port of shop.example.com');
    // 80 and 443 are this server's, 8080 another server's: the next free one is offered.
    expect(entry).toHaveValue(8443);
    await userEvent.clear(entry);
    await userEvent.type(entry, '443');
    // 443 speaks HTTPS, and this name is already there.
    expect(within(form).getByLabelText('Protocol of shop.example.com')).toHaveValue('https');
    expect(within(form).getByText('shop.example.com on :443 already goes to site')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Add' })).toBeDisabled();
    await userEvent.clear(entry);
    await userEvent.type(entry, '9000');
    expect(within(form).getByText(/If no other route uses :9000 yet, every entry node's proxy restarts/)).toBeInTheDocument();
    const port = within(form).getByLabelText('Container port of shop.example.com');
    expect(port).toHaveValue(80);
    await userEvent.clear(port);
    await userEvent.type(port, '3000');
    await userEvent.click(within(form).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'POST')!.init!.body))).toEqual({ domain: 'shop.example.com', containerPort: 3000, lanOnly: true, entryPort: 9000, protocol: 'https' });
    await waitFor(() => expect(screen.queryByRole('form', { name: 'New port for shop.example.com' })).toBeNull());
  });

  it('adds TCP and UDP on one port as one choice, open to everyone, and says why', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'POST' ? { route: GAME_TCP, routes: [GAME_TCP, GAME_UDP], sync: OK } : routesAnswer({ routes: [ROUTE] })));
    renderIn(<ServerDomains deployment={SERVER} />);
    await screen.findByText('shop.example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add a port to shop.example.com' }));
    const form = screen.getByRole('form', { name: 'New port for shop.example.com' });
    await userEvent.selectOptions(within(form).getByLabelText('Protocol of shop.example.com'), 'tcp+udp');
    await userEvent.clear(within(form).getByLabelText('Entry port of shop.example.com'));
    await userEvent.type(within(form).getByLabelText('Entry port of shop.example.com'), '7777');
    const lan = within(form).getByLabelText('shop.example.com is LAN only');
    expect(lan).toBeDisabled();
    expect(lan).not.toBeChecked();
    expect(within(form).getByRole('button', { name: 'Why UDP is not LAN only' })).toBeInTheDocument();
    expect(within(form).getByText(/carries no name: it reaches this server whatever domain is used/)).toBeInTheDocument();
    await userEvent.clear(within(form).getByLabelText('Container port of shop.example.com'));
    await userEvent.type(within(form).getByLabelText('Container port of shop.example.com'), '7777');
    await userEvent.click(within(form).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'POST')!.init!.body))).toEqual({ domain: 'shop.example.com', containerPort: 7777, lanOnly: false, entryPort: 7777, protocol: 'tcp+udp' });
  });

  it('refuses a TCP port another server has, whatever the name', async () => {
    stubFetch('admin', () => routesAnswer({ routes: [ROUTE], elsewhere: [{ domain: 't.example.com', entryPort: 7777, protocol: 'tcp', serverName: 'terraria' }] }));
    renderIn(<ServerDomains deployment={SERVER} />);
    await screen.findByText('shop.example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add a port to shop.example.com' }));
    const form = screen.getByRole('form', { name: 'New port for shop.example.com' });
    await userEvent.selectOptions(within(form).getByLabelText('Protocol of shop.example.com'), 'tcp');
    await userEvent.clear(within(form).getByLabelText('Entry port of shop.example.com'));
    await userEvent.type(within(form).getByLabelText('Entry port of shop.example.com'), '7777');
    expect(within(form).getByText(/:7777 TCP already goes to terraria \(as t\.example\.com\)/)).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Add' })).toBeDisabled();
    // UDP on the same number is another socket: free.
    await userEvent.selectOptions(within(form).getByLabelText('Protocol of shop.example.com'), 'udp');
    expect(within(form).getByRole('button', { name: 'Add' })).toBeEnabled();
  });

  it('drops a new line on Cancel', async () => {
    const calls = stubFetch('admin', () => routesAnswer({ routes: [ROUTE443] }));
    renderIn(<ServerDomains deployment={SERVER} />);
    await screen.findByText('shop.example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add a port to shop.example.com' }));
    const form = screen.getByRole('form', { name: 'New port for shop.example.com' });
    await userEvent.clear(within(form).getByLabelText('Entry port of shop.example.com'));
    await userEvent.type(within(form).getByLabelText('Entry port of shop.example.com'), '80');
    expect(within(form).getByLabelText('Protocol of shop.example.com')).toHaveValue('http');
    expect(within(form).queryByText(/proxy restarts/)).toBeNull();
    await userEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: 'New port for shop.example.com' })).toBeNull();
    expect(calls.some((c) => c.init?.method === 'POST')).toBe(false);
  });

  it('warns before a new domain is opened to everyone', async () => {
    stubFetch('admin', () => routesAnswer());
    renderIn(<ServerDomains deployment={SERVER} />);
    await screen.findByText(/No domain goes to this server yet/);
    await startDomain('open.example.com');
    await userEvent.click(screen.getByLabelText('open.example.com is LAN only'));
    expect(screen.getByText(/from the internet too/)).toBeInTheDocument();
  });

  it('changes a route\'s container port and opens it to everyone, sending only what changed', async () => {
    const calls = stubFetch('admin', (_path, init) =>
      init?.method === 'PATCH' ? { route: { ...ROUTE, containerPort: 8080, lanOnly: false }, sync: OK } : routesAnswer({ routes: [ROUTE] })
    );
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByRole('button', { name: `Change ${SHOP}` }));
    const form = screen.getByRole('form', { name: `Change ${SHOP}` });
    const port = within(form).getByLabelText('Container port of shop.example.com');
    await userEvent.clear(port);
    await userEvent.type(port, '8080');
    await userEvent.click(within(form).getByLabelText('shop.example.com is LAN only'));
    expect(within(form).getByText(/from the internet too/)).toBeInTheDocument();
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.init?.method === 'PATCH')!;
    expect(patch.path).toMatch(/\/deployments\/dep-1\/routes\/r1$/);
    expect(JSON.parse(String(patch.init!.body))).toEqual({ containerPort: 8080, lanOnly: false });
    await waitFor(() => expect(screen.queryByRole('form', { name: `Change ${SHOP}` })).toBeNull());
  });

  it('moves a route to another entry port and protocol', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'PATCH' ? { route: { ...ROUTE, entryPort: 9443, protocol: 'https' }, sync: OK } : routesAnswer({ routes: [ROUTE] })));
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByRole('button', { name: `Change ${SHOP}` }));
    const form = screen.getByRole('form', { name: `Change ${SHOP}` });
    const entry = within(form).getByLabelText('Entry port of shop.example.com');
    await userEvent.clear(entry);
    await userEvent.type(entry, '9443');
    await userEvent.selectOptions(within(form).getByLabelText('Protocol of shop.example.com'), 'https');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body))).toEqual({ entryPort: 9443, protocol: 'https' });
  });

  it('switches to HTTPS when a route moves onto 443, which speaks nothing else', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'PATCH' ? { route: { ...ROUTE, entryPort: 443, protocol: 'https' }, sync: OK } : routesAnswer({ routes: [ROUTE] })));
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByRole('button', { name: `Change ${SHOP}` }));
    const form = screen.getByRole('form', { name: `Change ${SHOP}` });
    await userEvent.clear(within(form).getByLabelText('Entry port of shop.example.com'));
    await userEvent.type(within(form).getByLabelText('Entry port of shop.example.com'), '443');
    expect(within(form).getByLabelText('Protocol of shop.example.com')).toHaveValue('https');
    expect(within(form).getByRole('option', { name: 'TCP' })).toBeDisabled();
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body))).toEqual({ entryPort: 443, protocol: 'https' });
  });

  it('will not move a route onto a port the domain already answers on', async () => {
    const calls = stubFetch('admin', () => routesAnswer({ routes: [ROUTE, ROUTE443] }));
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByRole('button', { name: `Change ${SHOP}` }));
    const form = screen.getByRole('form', { name: `Change ${SHOP}` });
    await userEvent.clear(within(form).getByLabelText('Entry port of shop.example.com'));
    await userEvent.type(within(form).getByLabelText('Entry port of shop.example.com'), '443');
    expect(within(form).getByText('shop.example.com on :443 already goes to site')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(false);
  });

  it('sends nothing when a change is saved unchanged or cancelled', async () => {
    const calls = stubFetch('admin', () => routesAnswer({ routes: [ROUTE] }));
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByRole('button', { name: `Change ${SHOP}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(screen.getByRole('button', { name: `Change ${SHOP}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: `Change ${SHOP}` })).toBeNull();
    expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(false);
  });

  it('asks before removing one route of a domain', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'DELETE' ? { sync: OK } : routesAnswer({ routes: [ROUTE, ROUTE443] })));
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByRole('button', { name: `Remove ${SHOP}` }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('its other ports stay');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'DELETE' && c.path.endsWith('/deployments/dep-1/routes/r1'))).toBe(true));
  });

  it('shows TCP and UDP on one port as one line, and removes both together', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method === 'DELETE' ? { sync: OK } : routesAnswer({ routes: [GAME_TCP, GAME_UDP] })));
    renderIn(<ServerDomains deployment={SERVER} />);
    await screen.findByText('play.example.com');
    expect(screen.getByText('1 port')).toBeInTheDocument();
    await openGroup('play.example.com');
    expect(within(screen.getByRole('list', { name: 'Where play.example.com goes' })).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText('TCP + UDP')).toBeInTheDocument();
    expect(screen.getByText('Everyone')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Remove play.example.com on :7777 TCP + UDP' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(calls.filter((c) => c.init?.method === 'DELETE').map((c) => c.path.split('/').pop())).toEqual(['r5', 'r6']));
  });

  it('turns a TCP + UDP line into TCP only by removing its UDP route', async () => {
    const calls = stubFetch('admin', (_path, init) => (init?.method ? { sync: OK } : routesAnswer({ routes: [GAME_TCP, GAME_UDP] })));
    renderIn(<ServerDomains deployment={SERVER} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change play.example.com on :7777 TCP + UDP' }));
    const form = screen.getByRole('form', { name: 'Change play.example.com on :7777 TCP + UDP' });
    await userEvent.selectOptions(within(form).getByLabelText('Protocol of play.example.com'), 'tcp');
    expect(within(form).getByLabelText('play.example.com is LAN only')).toBeEnabled();
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'DELETE')).toBe(true));
    expect(calls.filter((c) => c.init?.method && c.init.method !== 'GET').map((c) => `${c.init!.method} ${c.path.split('/').pop()}`)).toEqual(['DELETE r6']);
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
