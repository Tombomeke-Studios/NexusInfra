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
  entryPort: 80,
  protocol: 'http',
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
/** Unfold a domain: folded, a group shows only its name. */
/** Opens a node's line to its settings. */
const openNode = async (name: string) => {
  const region = await screen.findByRole('region', { name: `Proxy on ${name}` });
  await userEvent.click(region.querySelector('summary')!);
  return region;
};
const openGroup = (domain: string) => userEvent.click(screen.getByText(domain, { selector: '.domain-group__name' }));
/** How the route on :80 is named on its buttons. */
const SHOP = 'shop.example.com on :80 HTTP';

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
    await openGroup('shop.example.com');
    const entry = within(screen.getByRole('list', { name: 'Where shop.example.com goes' })).getByRole('listitem');
    // One line: server first, then its ports and who may use it.
    expect(Array.from(entry.querySelectorAll('.route > span'), (c) => c.textContent?.replace(/\s+/g, ' ').trim()).slice(0, 4)).toEqual(['site', ':80 HTTP', '→ :80', 'LAN only']);
    expect(within(entry).getByRole('link', { name: 'site' })).toHaveAttribute('href', '/servers/dep-1');
    // Which entry nodes answer is said only when not all of them do.
    expect(screen.queryByText(/Answered by/)).toBeNull();
  });

  it('groups a domain\'s routes under its name, one row per entry port', async () => {
    stubFetch(() =>
      overview({
        entryPorts: ['9000'],
        routes: [
          route(),
          route({ id: 'r2', entryPort: 443, protocol: 'https' }),
          route({ id: 'r3', deploymentId: 'dep-2', serverName: 'api', containerPort: 3000, entryPort: 9000 }),
          route({ id: 'r4', domain: 'wiki.example.com' }),
        ],
      })
    );
    renderPage();
    await screen.findByText('shop.example.com');
    await openGroup('shop.example.com');
    const shop = screen.getByRole('list', { name: 'Where shop.example.com goes' });
    // Sorted by server, so one server's ports sit together.
    const [api, http, https] = within(shop).getAllByRole('listitem');
    expect(within(http).getByRole('link', { name: ':80 HTTP' })).toHaveAttribute('href', 'http://shop.example.com/');
    expect(within(https).getByRole('link', { name: ':443 HTTPS' })).toHaveAttribute('href', 'https://shop.example.com/');
    expect(within(api).getByRole('link', { name: ':9000 HTTP' })).toHaveAttribute('href', 'http://shop.example.com:9000/');
    expect(api).toHaveTextContent('api');
    expect(api).toHaveTextContent('→ :3000');
    expect(screen.getByText('wiki.example.com', { selector: '.domain-group__name' })).toBeInTheDocument();
    // The cluster-wide list of entry ports is gone: a port is opened by the route that uses it.
    expect(screen.queryByRole('region', { name: 'Entry ports' })).toBeNull();
  });

  it('tells the router to forward the ports the routes use too', async () => {
    stubFetch(() => overview({ entryPorts: ['9000', '7777/udp'] }));
    renderPage();
    await userEvent.hover(await screen.findByRole('button', { name: 'Where to point DNS' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent("your router's ports 80, 443, 7777/udp and 9000");
  });

  it('adds 25565 to the router\'s ports once a domain carries Minecraft', async () => {
    stubFetch(() => overview({ routes: [route(), route({ id: 'r2', entryPort: 25565, protocol: 'minecraft', containerPort: 25565 })] }));
    renderPage();
    await userEvent.hover(await screen.findByRole('button', { name: 'Where to point DNS' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent("your router's ports 80, 443 and 25565");
  });

  it('warns when no node is an entry node, and says why a domain is not answered', async () => {
    stubFetch(() => overview({ nodes: [node({ role: 'internal' })], routes: [route({ entryNodeIds: [], problem: 'no node is an entry node yet — make one on the Proxy tab' })] }));
    renderPage();
    expect(await screen.findByText(/No node is an entry node yet, so no domain is answered/)).toBeInTheDocument();
    await openGroup('shop.example.com');
    expect(screen.getByText(/Nothing answers: no node is an entry node yet/)).toBeInTheDocument();
  });

  it('makes a node an entry node, with the address typed', async () => {
    const calls = stubFetch((path, init) => (init?.method === 'PATCH' ? { ...node(), sync: OK } : routed(path, init)));
    renderPage();
    const gpu = await openNode('gpu');
    expect(within(gpu).getByText('no address yet')).toBeInTheDocument();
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
    const box = await openNode('box');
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
    await openNode('box');
    const field = screen.getByLabelText('Address override for box');
    expect(screen.getByText(/Reached at/)).toHaveTextContent('(typed in)');
    await userEvent.clear(field);
    await userEvent.click(screen.getByRole('button', { name: 'Use the detected address' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body))).toEqual({ address: null });
  });

  it('saves a node\'s LAN ranges typed one per line', async () => {
    const calls = stubFetch((path, init) => (init?.method === 'PATCH' ? { ...node(), sync: OK } : routed(path, init)));
    renderPage();
    const region = await openNode('box');
    await userEvent.click(within(region).getByText('LAN ranges'));
    const box = screen.getByLabelText('LAN ranges of box, one per line');
    await userEvent.clear(box);
    await userEvent.type(box, '10.1.0.0/16{enter}10.2.0.0/16');
    await userEvent.click(within(screen.getByRole('region', { name: 'Proxy on box' })).getByRole('button', { name: 'Save ranges' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === 'PATCH')!.init!.body))).toEqual({ lanRanges: ['10.1.0.0/16', '10.2.0.0/16'] });
  });

  it('shows what a node failed to take', async () => {
    stubFetch((path, init) => (init?.method === 'PATCH' ? { ...node(), sync: { ok: false, nodes: [{ id: 'node-1', name: 'box', ok: false, error: 'port 80 is taken' }] } } : routed(path, init)));
    renderPage();
    await openNode('box');
    await userEvent.selectOptions(screen.getByLabelText('Role of box'), 'internal');
    expect(await screen.findByText(/box did not take it: port 80 is taken/)).toBeInTheDocument();
  });

  it('shows each node as one line, its settings folded', async () => {
    stubFetch(() => overview({ nodes: [node({ agent: { reachable: true, status: { ...STATUS, ports: { http: 80, https: 443, forward: 8480, extra: [9000] } } } })] }));
    renderPage();
    const box = await screen.findByRole('region', { name: 'Proxy on box' });
    const line = box.querySelector('summary')!;
    expect(line.textContent?.replace(/\s+/g, ' ')).toContain('box · Entry · 192.168.0.229');
    expect(within(box).getByRole('status')).toHaveTextContent('Running on ports 80 (HTTP) and 443 (HTTPS), and 9000 · forwarding on 8480');
    expect(box.querySelector('details')).not.toHaveAttribute('open');
    await userEvent.click(line);
    expect(box.querySelector('details')).toHaveAttribute('open');
    // The long explanations sit behind a (?), not on the page.
    expect(within(box).getByRole('button', { name: 'Address help' })).toBeInTheDocument();
    expect(within(box).queryByText(/found again every few minutes/)).toBeNull();
  });

  it('keeps a node behind NAT warned on its line, unopened', async () => {
    stubFetch(() => overview({ nodes: [node({ connection: 'outbound' })] }));
    renderPage();
    const box = await screen.findByRole('region', { name: 'Proxy on box' });
    expect(within(box).getByRole('note')).toHaveTextContent(/Behind NAT/);
  });

  it('asks for a new domain\'s name, then its server, port and protocol, LAN only by default', async () => {
    const calls = stubFetch(routed);
    renderPage();
    const form = await screen.findByRole('form', { name: 'Add a domain' });
    await userEvent.type(within(form).getByLabelText('Domain'), 'wiki.example.com');
    await userEvent.click(within(form).getByRole('button', { name: 'Add domain' }));
    const where = screen.getByRole('form', { name: 'Where wiki.example.com goes' });
    await waitFor(() => expect(within(where).getByRole('option', { name: 'wiki' })).toBeInTheDocument());
    // Sorted by name.
    expect(within(within(where).getByLabelText('Server for wiki.example.com')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Server…', 'site', 'wiki']);
    expect(within(where).getByRole('button', { name: 'Add' })).toBeDisabled();
    await userEvent.selectOptions(within(where).getByLabelText('Server for wiki.example.com'), 'dep-2');
    await waitFor(() => expect(within(where).getByLabelText('Container port of wiki.example.com')).toHaveValue(3000));
    expect(within(where).getByRole('button', { name: 'Add' })).toBeDisabled();
    await userEvent.type(within(where).getByLabelText('Entry port of wiki.example.com'), '443');
    expect(within(where).getByLabelText('Protocol of wiki.example.com')).toHaveValue('https');
    await userEvent.click(within(where).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.init?.method === 'POST')!;
    expect(post.path).toContain('/deployments/dep-2/routes');
    expect(JSON.parse(String(post.init!.body))).toEqual({ domain: 'wiki.example.com', containerPort: 3000, lanOnly: true, entryPort: 443, protocol: 'https' });
  });

  it('opens a domain that exists already instead of adding it twice', async () => {
    stubFetch(routed);
    renderPage();
    const form = await screen.findByRole('form', { name: 'Add a domain' });
    await userEvent.type(within(form).getByLabelText('Domain'), 'Shop.example.com');
    await userEvent.click(within(form).getByRole('button', { name: 'Add domain' }));
    expect(screen.getByText(/already here — press \+ beside it/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add a port to shop.example.com' })).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Where shop.example.com goes' })).toBeNull();
  });

  it('filters the lines by server name, and opens what it finds', async () => {
    stubFetch(() =>
      overview({
        routes: [route(), route({ id: 'r2', deploymentId: 'dep-2', serverName: 'api', entryPort: 9000, containerPort: 3000 }), route({ id: 'r3', domain: 'wiki.example.com', deploymentId: 'dep-3', serverName: 'wiki' })],
      })
    );
    renderPage();
    await userEvent.type(await screen.findByLabelText('Filter by server'), 'AP');
    const shop = screen.getByRole('list', { name: 'Where shop.example.com goes' });
    expect(within(shop).getAllByRole('listitem')).toHaveLength(1);
    expect(within(shop).getByRole('listitem')).toHaveTextContent('api');
    expect(screen.getByRole('button', { name: 'Add a port to shop.example.com' })).toBeInTheDocument();
    expect(screen.queryByText('wiki.example.com')).toBeNull();
    await userEvent.clear(screen.getByLabelText('Filter by server'));
    await userEvent.type(screen.getByLabelText('Filter by server'), 'nothing');
    expect(screen.getByText(/No domain goes to a server matching/)).toBeInTheDocument();
  });

  it('adds a row for another entry port to any server, with the + beside the domain', async () => {
    const calls = stubFetch((path, init) =>
      init?.method === 'POST' ? { route: route({ id: 'r9', deploymentId: 'dep-2', entryPort: 9000, containerPort: 3000 }), sync: OK } : routed(path, init)
    );
    renderPage();
    await screen.findByText('shop.example.com');
    await openGroup('shop.example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add a port to shop.example.com' }));
    const form = screen.getByRole('form', { name: 'New port for shop.example.com' });
    // The new row starts as the domain's first route: its server, port and LAN setting.
    expect(within(form).getByLabelText('Server for shop.example.com')).toHaveValue('dep-1');
    expect(within(form).getByLabelText('Container port of shop.example.com')).toHaveValue(80);
    const entry = within(form).getByLabelText('Entry port of shop.example.com');
    await userEvent.clear(entry);
    await userEvent.type(entry, '9000');
    expect(within(form).getByText(/proxy restarts to open it/)).toBeInTheDocument();
    await userEvent.selectOptions(within(form).getByLabelText('Server for shop.example.com'), 'dep-2');
    const port = within(form).getByLabelText('Container port of shop.example.com');
    await userEvent.clear(port);
    await userEvent.type(port, '3000');
    await userEvent.click(within(form).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.init?.method === 'POST')!;
    expect(post.path).toContain('/deployments/dep-2/routes');
    expect(JSON.parse(String(post.init!.body))).toEqual({ domain: 'shop.example.com', containerPort: 3000, lanOnly: true, entryPort: 9000, protocol: 'http' });
  });

  it('leaves out the restart note for a port the routes already open', async () => {
    stubFetch((path, init) => (path.endsWith('/proxy') && !init?.method ? overview({ entryPorts: ['9000'], routes: [route(), route({ id: 'r3', domain: 'api.example.com', entryPort: 9000 })] }) : routed(path, init)));
    renderPage();
    await screen.findByText('shop.example.com');
    await openGroup('shop.example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add a port to shop.example.com' }));
    const form = screen.getByRole('form', { name: 'New port for shop.example.com' });
    await userEvent.clear(within(form).getByLabelText('Entry port of shop.example.com'));
    await userEvent.type(within(form).getByLabelText('Entry port of shop.example.com'), '9000');
    expect(within(form).queryByText(/proxy restarts/)).toBeNull();
  });

  it('says why the API refused a new row', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string, init?: RequestInit) =>
        Promise.resolve(
          init?.method === 'POST'
            ? ({ ok: false, status: 409, json: async () => ({ error: 'port 9100 on box is in use by earshot (not managed by NexusInfra)' }) } as Response)
            : ({ ok: true, status: 200, json: async () => routed(String(url), init) } as Response)
        )
      )
    );
    renderPage();
    await screen.findByText('shop.example.com');
    await openGroup('shop.example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add a port to shop.example.com' }));
    const form = screen.getByRole('form', { name: 'New port for shop.example.com' });
    await userEvent.clear(within(form).getByLabelText('Entry port of shop.example.com'));
    await userEvent.type(within(form).getByLabelText('Entry port of shop.example.com'), '9100');
    await userEvent.click(within(form).getByRole('button', { name: 'Add' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(/in use by earshot/);
  });

  it('changes a domain\'s port and who may reach it in its row, through its server', async () => {
    const calls = stubFetch((path, init) =>
      init?.method === 'PATCH' && path.includes('/routes/') ? { route: route({ containerPort: 8080, lanOnly: false }), sync: OK } : routed(path, init)
    );
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: `Change ${SHOP}` }));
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
    await userEvent.click(await screen.findByRole('button', { name: `Change ${SHOP}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(screen.getByRole('button', { name: `Change ${SHOP}` }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Container port of shop.example.com')).toBeNull();
    expect(calls.some((c) => c.init?.method === 'PATCH' && c.path.includes('/routes/'))).toBe(false);
  });

  it('asks before removing a route, and removes it through its server', async () => {
    const calls = stubFetch(routed);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: `Remove ${SHOP}` }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));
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
