import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { NewDeployment } from './NewDeployment';
import { EditionProvider } from '../edition';
import { DialogProvider } from '../components/Dialog';
import { resetDeploymentDefaults, setDeploymentDefaults } from '../prefs';
import { permissionsFor } from '../test/permissions';
import { fireEvent } from '@testing-library/react';
import { zipSync, strToU8 } from 'fflate';
import { clearPendingUpload, pendingUploadFor } from '../siteUpload';

// The catalogue the orchestrator serves (#231). The form renders itself from this,
// so a new egg needs no dashboard change — and these tests assert exactly that.
const MINECRAFT_EGG = {
  id: 'minecraft-java',
  name: 'Minecraft (Java Edition)',
  description: 'A Java Edition server built on itzg/minecraft-server.',
  dockerImage: 'itzg/minecraft-server',
  ports: { '25565': '25565' },
  dataPath: '/data',
  memoryVariable: 'MEMORY',
  variables: [
    { key: 'MEMORY', label: 'Java heap size', description: 'How much memory the server may actually use.', kind: 'string', default: '2G' },
    { key: 'TYPE', label: 'Server software', description: 'Which server software to run.', kind: 'choice', default: 'VANILLA', options: ['VANILLA', 'PAPER'] },
    { key: 'MAX_PLAYERS', label: 'Player slots', description: 'How many people may connect at once.', kind: 'integer', default: '20', min: 1, max: 200 },
    { key: 'ONLINE_MODE', label: 'Verify accounts with Mojang', description: 'Whether joining requires a paid account.', kind: 'boolean', default: 'true' },
  ],
};

// Filling the form and submitting should POST a deployment with the parsed
// ports/env and then navigate to the servers list.
function renderForm() {
  return render(
    <MemoryRouter initialEntries={['/new']}>
      <Routes>
        <Route path="/new" element={<NewDeployment />} />
        <Route path="/servers" element={<div>Servers page</div>} />
        <Route path="/servers/:id" element={<div>Server page</div>} />
      </Routes>
    </MemoryRouter>
  );
}

// The app catalogue as `GET /apps` serves it: versions already looked up.
const PHP_SITE = {
  id: 'php-site', name: 'PHP website', kind: 'website', category: 'web', logo: 'php', description: 'PHP with nginx.', image: 'webdevops/php-nginx', port: 80,
  database: { engines: ['mariadb', 'mysql', 'postgres'], required: false },
  versions: [
    { version: '8.6', tag: '8.6-alpine', support: 'active', eol: '2030-12-31' },
    { version: '8.5', tag: '8.5-alpine', support: 'active', eol: '2029-12-31' },
    { version: '8.3', tag: '8.3-alpine', support: 'security', eol: '2027-12-31' },
  ],
  defaultTag: '8.6-alpine',
};
const STATIC_SITE = {
  id: 'static-site', name: 'Static website', kind: 'website', category: 'web', logo: 'html5', description: 'HTML served by nginx.', image: 'nginx', port: 80,
  database: null, versions: [{ version: '1.31', tag: '1.31-alpine', support: 'unknown', eol: null }], defaultTag: '1.31-alpine',
};
const WORDPRESS = {
  id: 'wordpress', name: 'WordPress', kind: 'app', category: 'web', logo: 'wordpress', description: 'Blog.', image: 'wordpress', port: 80,
  database: { engines: ['mariadb', 'mysql'], required: true }, versions: [{ version: '7.1', tag: '7.1-apache', support: 'active', eol: null }], defaultTag: '7.1-apache',
};
const GITEA = {
  id: 'gitea', name: 'Gitea', kind: 'app', category: 'tools', logo: 'gitea', description: 'Git hosting.', image: 'gitea/gitea', port: 3000,
  database: { engines: ['mariadb', 'mysql', 'postgres'], required: false }, versions: [{ version: '28.4', tag: '28.4', support: 'unknown', eol: null }], defaultTag: '28.4',
};
const APPS = [STATIC_SITE, PHP_SITE, WORDPRESS, GITEA];

type Json = unknown;
/** Answers the wizard's reads; anything else is the create, which answers 201. */
function serve(
  fetchMock: ReturnType<typeof vi.fn>,
  over: { nodes?: Json; placement?: string | null; eggs?: Json; apps?: Json; create?: () => Response; hub?: (url: string) => Json; tags?: Json; registries?: Json; registryTags?: Json } = {}
) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    const path = String(url);
    const json = (body: Json, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body } as Response);
    if (init?.method === 'POST') return over.create ? Promise.resolve(over.create()) : json({ id: 'd1' }, 201);
    if (path.includes('/placement')) return json({ nodeId: over.placement ?? null });
    if (path.includes('/nodes')) return json(over.nodes ?? []);
    if (path.includes('/eggs')) return json(over.eggs ?? [MINECRAFT_EGG]);
    if (path.includes('/apps')) return json(over.apps ?? APPS);
    if (path.includes('/images/search')) return json(over.hub ? over.hub(path) : { reachable: true, results: [] });
    if (path.includes('/images/tags')) return json(over.tags ?? { reachable: true, tags: [] });
    if (path.includes('/registries/') && path.includes('/tags')) return json(over.registryTags ?? { reachable: true, unauthorized: false, tags: [] });
    if (path.endsWith('/registries')) return over.registries ? json(over.registries) : json({ error: 'forbidden' }, 403);
    return json({});
  });
}

const next = () => userEvent.click(screen.getByRole('button', { name: 'Next' }));
const back = () => userEvent.click(screen.getByRole('button', { name: 'Back' }));
const create = () => userEvent.click(screen.getByRole('button', { name: 'Create' }));
const sent = (fetchMock: ReturnType<typeof vi.fn>) => {
  const call = fetchMock.mock.calls.find(([u, o]) => String(u).includes('/deployments') && (o as RequestInit | undefined)?.method === 'POST');
  return call ? JSON.parse((call[1] as RequestInit).body as string) : undefined;
};

/** Step 2 for an application: open the picker and use what was typed as the image. */
async function pickOwnImage(image: string) {
  await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
  await userEvent.type(screen.getByLabelText('Search apps or type an image'), image);
  await userEvent.click(screen.getByRole('button', { name: `use “${image}” as the image` }));
}

/** From the start to the Resources step, deploying an image of your own. */
async function ownImageToResources(name = 'svc', image = 'nginx', port?: [string, string]) {
  await next();
  await pickOwnImage(image);
  await next();
  await userEvent.type(screen.getByLabelText('Name'), name);
  if (port) {
    await userEvent.type(screen.getByLabelText('Ports key 1'), port[0]);
    await userEvent.type(screen.getByLabelText('Ports value 1'), port[1]);
  }
  await next();
}

/** From the start to the game's options, with the egg catalogue loaded. */
async function toGame() {
  await userEvent.click(screen.getByRole('button', { name: /Game server/ }));
  await next();
  await screen.findByRole('button', { name: /Java Edition/ });
}

/** From the game's options to Resources. */
async function gameToResources(name = 'mc') {
  await next();
  await userEvent.type(screen.getByLabelText('Name'), name);
  await next();
}

describe('NewDeployment — the wizard', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    serve(fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetDeploymentDefaults();
  });

  it('moves the dash along the dots and says which step it is', async () => {
    const { container } = renderForm();
    const dots = () => Array.from(container.querySelectorAll('.wz-dots i')).map((d) => d.className);
    expect(screen.getByText('Step 1 of 5 · Type')).toBeInTheDocument();
    expect(dots()).toEqual(['on', '', '', '', '']);
    await next();
    expect(screen.getByText('Step 2 of 5 · Source')).toBeInTheDocument();
    expect(dots()).toEqual(['done', 'on', '', '', '']);
    await back();
    expect(dots()).toEqual(['on', '', '', '', '']);
  });

  it('offers Application first, chosen, then Website and Game server', async () => {
    renderForm();
    const types = within(screen.getByRole('group', { name: 'Type' })).getAllByRole('button');
    expect(types.map((b) => b.textContent)).toEqual([expect.stringMatching(/^Application/), expect.stringMatching(/^Website/), expect.stringMatching(/^Game server/)]);
    expect(types[0]).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps the steps not shown out of reach', async () => {
    renderForm();
    // The Name field is on step 3: in the page, but hidden and inert until then.
    expect(screen.getByLabelText('Name').closest('section')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument();
  });

  it('will not move on without an image, and says so', async () => {
    renderForm();
    await next();
    await next();
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose an image first.');
    expect(screen.getByText('Step 2 of 5 · Source')).toBeInTheDocument();
  });

  it('will not move on without a name', async () => {
    renderForm();
    await next();
    await pickOwnImage('nginx');
    await next();
    await next();
    expect(await screen.findByRole('alert')).toHaveTextContent('Give it a name.');
  });

  describe('a port outside the node\'s range (#520)', () => {
    const refusal = () => ({ ok: false, status: 400, statusText: 'Bad Request', json: async () => ({ error: "port 7881 is outside this node's port range 8000–8050", code: 'port_outside_range', ports: [7881] }) }) as Response;
    const as = (role: string) => {
      let posts = 0;
      serve(fetchMock, { create: () => (++posts === 1 ? refusal() : ({ ok: true, status: 201, json: async () => ({ id: 'd1' }) } as Response)) });
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url: string, init?: RequestInit) =>
        String(url).endsWith('/me') ? Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 'u', email: 'a@b.c', platformRole: role, permissions: permissionsFor(role) }) } as Response) : base(url, init)
      );
    };
    const posted = () => fetchMock.mock.calls.filter(([u, o]) => String(u).includes('/deployments') && (o as RequestInit | undefined)?.method === 'POST').map(([, o]) => JSON.parse((o as RequestInit).body as string));
    const renderWithDialogs = () =>
      render(
        <DialogProvider>
          <MemoryRouter initialEntries={['/new']}>
            <Routes>
              <Route path="/new" element={<NewDeployment />} />
              <Route path="/servers" element={<div>Servers page</div>} />
            </Routes>
          </MemoryRouter>
        </DialogProvider>
      );

    it('lets an administrator continue anyway, sending the same server again with the override', async () => {
      as('admin');
      renderWithDialogs();
      await ownImageToResources('fluxer', 'nginx', ['7881', '7881']);
      await next();
      await create();
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Use port 7881 anyway?');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Continue anyway' }));
      expect(await screen.findByText('Servers page')).toBeInTheDocument();
      const [first, second] = posted();
      expect(first.allowPortsOutsideRange).toBeUndefined();
      expect(second).toEqual({ ...first, allowPortsOutsideRange: true });
    });

    it('keeps the ports and the form when an administrator says no', async () => {
      as('admin');
      renderWithDialogs();
      await ownImageToResources('fluxer', 'nginx', ['7881', '7881']);
      await next();
      await create();
      await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('outside this node');
      expect(posted()).toHaveLength(1);
    });

    it('tells anyone else that only an administrator can allow it, without asking', async () => {
      as('user');
      renderWithDialogs();
      await ownImageToResources('fluxer', 'nginx', ['7881', '7881']);
      await next();
      await create();
      expect(await screen.findByRole('alert')).toHaveTextContent('Only a platform administrator can allow a port outside the range.');
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('submits an image of your own with its ports, sized Medium, and navigates to servers', async () => {
    renderForm();
    await ownImageToResources('my-nginx', 'nginx', ['8080', '80']);
    await next();
    await create();

    expect(await screen.findByText('Servers page')).toBeInTheDocument();
    expect(sent(fetchMock)).toEqual({
      name: 'my-nginx',
      dockerImage: 'nginx',
      ports: { '8080': '80' },
      env: {},
      secretEnvKeys: [],
      type: 'app',
      // Nothing typed: nothing beyond what the image declares is kept (#324).
      persistPaths: [],
      autoRestart: true,
      resourceLimits: {
        // The Medium preset, in cores and MB.
        cpuCores: 2,
        ramMb: 4096,
        // No diskPercent: the control was never enforced and is gone (#276).
        swapPercent: 0,
        ioPriority: 'normal',
        restartPolicy: 'on-failure',
        oomKill: false,
      },
    });
  });

  it('sends environment variables pasted as a .env file, with the secret ones marked', async () => {
    renderForm();
    await next();
    await pickOwnImage('ghcr.io/fluxerapp/fluxer:2026.1204.133614');
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'chat');
    await userEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    screen.getByLabelText('Name 1').focus();
    await userEvent.paste('FLUXER_DOMAIN=chat.example.com\nFLUXER_EDGE_MODE=proxy\nFLUXER_EMAIL_SMTP_PASSWORD=s3cret');
    await next();
    await next();
    await create();
    await screen.findByText('Servers page');
    expect(sent(fetchMock)).toMatchObject({
      env: { FLUXER_DOMAIN: 'chat.example.com', FLUXER_EDGE_MODE: 'proxy', FLUXER_EMAIL_SMTP_PASSWORD: 's3cret' },
      secretEnvKeys: ['FLUXER_EMAIL_SMTP_PASSWORD'],
    });
  });

  it('will not leave Settings with a bad variable name', async () => {
    renderForm();
    await next();
    await pickOwnImage('nginx');
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'web');
    await userEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    await userEvent.type(screen.getByLabelText('Name 1'), '1BAD');
    await next();
    expect(screen.getByText('Fix the environment variables marked in red.')).toBeInTheDocument();
  });

  it('sends the directories an application keeps across restarts (#324)', async () => {
    renderForm();
    await next();
    await pickOwnImage('nginx');
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'web');
    await userEvent.type(screen.getByPlaceholderText('/data, /var/lib/app'), '/usr/share/nginx/html, /etc/nginx');
    await next();
    await next();
    await create();
    await screen.findByText('Servers page');
    expect(sent(fetchMock).persistPaths).toEqual(['/usr/share/nginx/html', '/etc/nginx']);
  });

  it('sends the size preset chosen', async () => {
    renderForm();
    await ownImageToResources();
    await userEvent.click(screen.getByRole('button', { name: /Large/ }));
    await next();
    expect(screen.getByText(/Large · 4 cores · 8 GB/)).toBeInTheDocument();
    await create();
    await screen.findByText('Servers page');
    expect(sent(fetchMock).resourceLimits).toMatchObject({ cpuCores: 4, ramMb: 8192 });
  });

  it('uses the sizes saved under Preferences', async () => {
    setDeploymentDefaults({ size: 'small', sizes: { small: { cores: 0.5, ramMb: 512 }, medium: { cores: 2, ramMb: 4096 }, large: { cores: 4, ramMb: 8192 } } });
    renderForm();
    await ownImageToResources();
    await next();
    await create();
    await screen.findByText('Servers page');
    expect(sent(fetchMock).resourceLimits).toMatchObject({ cpuCores: 0.5, ramMb: 512 });
  });

  it('jumps back from the review to change something, and returns', async () => {
    renderForm();
    await ownImageToResources('first');
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Edit name' }));
    expect(screen.getByText('Step 3 of 5 · Settings')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Name'), '-renamed');
    await next();
    await next();
    expect(screen.getByText('first-renamed')).toBeInTheDocument();
  });

  it('surfaces an API error and stays on the review', async () => {
    serve(fetchMock, { create: () => ({ ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({ error: 'No healthy node available' }) }) as Response });
    renderForm();
    await ownImageToResources();
    await next();
    await create();
    expect(await screen.findByRole('alert')).toHaveTextContent('No healthy node available');
    expect(screen.getByText('Step 5 of 5 · Review')).toBeInTheDocument();
  });

  it('does not promise a game port its node does not allow', async () => {
    serve(fetchMock, { placement: 'n1', nodes: [{ id: 'n1', name: 'box', portRangeStart: 8000, portRangeEnd: 8050 }] });
    renderForm();
    await toGame();
    await gameToResources();
    await next();
    expect(screen.queryByText('25565 (default)')).not.toBeInTheDocument();
    expect(screen.getByText('auto')).toBeInTheDocument();
  });

  it('no longer offers controls that go nowhere', async () => {
    renderForm();
    // Both were written to state and read by nothing (#255, #256).
    expect(screen.queryByText(/startup command/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/feature limits/i)).not.toBeInTheDocument();
  });
});

describe('NewDeployment — Add to group', () => {
  const fetchMock = vi.fn();
  const GROUP = { id: 'g1', name: 'Fluxer', userId: 'u1', nodeId: 'n2', createdAt: '', status: 'running', run: null, members: [{ id: 'm1', name: 'Cache', serviceName: 'cache', startAfter: [], status: 'running', health: 'healthy', hasHealthcheck: true, ports: {}, nodeId: 'n2' }], allowed: { start: true, stop: true, restart: true, edit: true, delete: true } };
  const NODES = [
    { id: 'n1', name: 'emptiest', health: 'healthy' },
    { id: 'n2', name: 'group-box', health: 'healthy' },
  ];
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    serve(fetchMock, { nodes: NODES, placement: 'n1' });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      String(url).endsWith('/groups') && !init?.method ? Promise.resolve({ ok: true, status: 200, json: async () => [GROUP] } as Response) : base(url, init)
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const renderAt = (path: string) =>
    render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/new" element={<NewDeployment />} />
          <Route path="/groups/:id" element={<div>Group page</div>} />
        </Routes>
      </MemoryRouter>
    );

  it("puts the server on the group's node under a hostname, and opens the group after", async () => {
    renderAt('/new?group=g1');
    await next();
    await pickOwnImage('postgres:17');
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'Main DB');
    expect(await screen.findByRole('combobox', { name: 'Group' })).toHaveValue('g1');
    expect(screen.getByRole('textbox', { name: 'Hostname in the group' })).toHaveValue('main-db');
    await userEvent.clear(screen.getByRole('textbox', { name: 'Hostname in the group' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Hostname in the group' }), 'db');
    await next();
    expect(screen.getByText(/On group-box, the node of Fluxer/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose a node' })).not.toBeInTheDocument();
    await next();
    await create();
    expect(await screen.findByText('Group page')).toBeInTheDocument();
    expect(sent(fetchMock)).toMatchObject({ name: 'Main DB', nodeId: 'n2', groupId: 'g1', serviceName: 'db', startAfter: [] });
  });

  it("picks when it starts from the group's servers", async () => {
    renderAt('/new');
    await next();
    await pickOwnImage('nginx');
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'web');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Group' }), 'g1');
    const starts = screen.getByRole('combobox', { name: 'Starts' });
    expect(starts).toHaveValue('');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(expect.arrayContaining(['Right away', 'After cache starts', 'After cache is healthy']));
    await userEvent.selectOptions(starts, 'After cache is healthy');
    // Only one other server in the group: nothing more to wait for.
    expect(screen.queryByRole('button', { name: '+ and after…' })).not.toBeInTheDocument();
    await next();
    await next();
    await create();
    expect(sent(fetchMock)).toMatchObject({ groupId: 'g1', serviceName: 'web', startAfter: [{ service: 'cache', condition: 'healthy' }] });
  });

  it('sends no group when none is chosen', async () => {
    renderAt('/new');
    await next();
    await pickOwnImage('nginx');
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'web');
    await screen.findByRole('combobox', { name: 'Group' });
    await next();
    await next();
    await create();
    expect(sent(fetchMock)).not.toHaveProperty('groupId');
  });
});

describe('NewDeployment — websites and apps from the catalogue', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    serve(fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetDeploymentDefaults();
  });

  it('makes a PHP website with the version and database chosen, and no image of its own', async () => {
    renderForm();
    await userEvent.click(screen.getByRole('button', { name: /Website/ }));
    await next();
    expect(await screen.findByRole('button', { name: /PHP website/ })).toHaveAttribute('aria-pressed', 'true');
    // The versions the orchestrator looked up, newest first.
    expect(screen.getByRole('button', { name: '8.6' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: '8.5' }));
    await userEvent.click(screen.getByRole('switch', { name: 'Add a database' }));
    await userEvent.click(screen.getByRole('button', { name: /PostgreSQL/ }));
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'site');
    await next();
    await next();
    expect(screen.getByText(/PostgreSQL, reachable from this server only/)).toBeInTheDocument();
    await create();
    await screen.findByText('Servers page');

    const body = sent(fetchMock);
    expect(body).toMatchObject({ name: 'site', appId: 'php-site', appVersion: '8.5-alpine', hostPort: 'auto', database: { engine: 'postgres' } });
    // The recipe is the server's: no image, environment or ports from the panel.
    expect(body.dockerImage).toBeUndefined();
    expect(body.env).toBeUndefined();
  });

  describe('website files', () => {
    const withRoots = [
      { ...STATIC_SITE, webRoot: { path: '/usr/share/nginx/html' } },
      { ...PHP_SITE, webRoot: { path: '/app' } },
      WORDPRESS,
      GITEA,
    ];
    beforeEach(() => {
      serve(fetchMock, { apps: withRoots });
      clearPendingUpload('d1');
    });

    it('takes a .zip on the Source step and uploads it from the new server\'s page', async () => {
      renderForm();
      await userEvent.click(screen.getByRole('button', { name: /Website/ }));
      await next();
      await userEvent.click(await screen.findByRole('button', { name: /Static website/ }));
      const zip = new File([zipSync({ 'site/index.html': strToU8('<h1>hi</h1>') })], 'site.zip');
      fireEvent.change(screen.getByTestId('site-zip-input'), { target: { files: [zip] } });
      expect(await screen.findByText(/1 file, 11 B, uploaded to/)).toBeInTheDocument();
      await next();
      await userEvent.type(screen.getByLabelText('Name'), 'web');
      await next();
      await next();
      expect(screen.getByRole('button', { name: 'Edit files' })).toBeInTheDocument();
      await create();
      await screen.findByText('Server page');
      const pending = pendingUploadFor('d1');
      expect(pending).toMatchObject({ webRoot: '/usr/share/nginx/html', clear: true });
      expect(pending!.site.files.map((f) => f.path)).toEqual(['index.html']);
      // Files are the panel's to send: nothing about them goes in the create.
      expect(JSON.stringify(sent(fetchMock))).not.toContain('index.html');
    });

    it('gives an empty PHP site a placeholder page, never clearing', async () => {
      renderForm();
      await userEvent.click(screen.getByRole('button', { name: /Website/ }));
      await next();
      await screen.findByRole('button', { name: 'Choose .zip' });
      await next();
      await userEvent.type(screen.getByLabelText('Name'), 'site');
      await next();
      await next();
      await create();
      await screen.findByText('Server page');
      expect(pendingUploadFor('d1')).toMatchObject({ webRoot: '/app', clear: false, site: { label: 'placeholder' } });
    });

    it('offers no files line for an app without a web root', async () => {
      renderForm();
      await next();
      await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
      await userEvent.click(await screen.findByRole('button', { name: /WordPress/ }));
      expect(screen.queryByRole('button', { name: 'Choose .zip' })).not.toBeInTheDocument();
    });
  });

  it('sends no database unless one is asked for, and a chosen port as a number', async () => {
    renderForm();
    await userEvent.click(screen.getByRole('button', { name: /Website/ }));
    await next();
    await userEvent.click(await screen.findByRole('button', { name: /Static website/ }));
    // A static site has no database to offer.
    expect(screen.queryByRole('switch', { name: 'Add a database' })).not.toBeInTheDocument();
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'docs');
    const port = screen.getByLabelText('Host port');
    await userEvent.clear(port);
    await userEvent.type(port, '8081');
    await next();
    await next();
    await create();
    await screen.findByText('Servers page');
    const body = sent(fetchMock);
    expect(body).toMatchObject({ appId: 'static-site', appVersion: '1.31-alpine', hostPort: 8081 });
    expect(body.database).toBeUndefined();
  });

  describe('with the reverse proxy running', () => {
    const proxyServe = (routes: Json = [], addRoute: () => Json = () => ({ route: {}, sync: { ok: true, nodes: [] } }), role = 'entry') => {
      serve(fetchMock, { placement: 'n1', nodes: [{ id: 'n1', name: 'box', portRangeStart: null, portRangeEnd: null }] });
      const rest = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        const path = String(url);
        const json = (body: Json, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body } as Response);
        if (path.endsWith('/me')) return json({ id: 'u', email: 'a@b.c', platformRole: 'owner', permissions: permissionsFor('owner') });
        if (path.endsWith('/proxy')) return json({ nodes: [{ id: 'n1', name: 'box', role }, { id: 'n2', name: 'web', role: 'entry' }], routes });
        if (path.endsWith('/routes')) {
          const answer = addRoute() as { error?: string };
          return json(answer, answer.error ? 400 : 201);
        }
        return rest(url, init);
      });
    };
    const toSettings = async () => {
      renderForm();
      await userEvent.click(screen.getByRole('button', { name: /Website/ }));
      await next();
      await userEvent.click(await screen.findByRole('button', { name: /Static website/ }));
      await next();
      await userEvent.type(screen.getByLabelText('Name'), 'docs');
    };

    it('reaches a website by a domain and publishes no port', async () => {
      proxyServe();
      await toSettings();
      expect(screen.queryByLabelText('Host port')).not.toBeInTheDocument();
      await next();
      expect(screen.getByText('Give it a domain, or choose a port instead.')).toBeInTheDocument();
      await userEvent.type(screen.getByLabelText('Domain'), 'docs.example.com');
      await next();
      await next();
      await create();
      await screen.findByText('Servers page');
      expect(sent(fetchMock)).toMatchObject({ appId: 'static-site', hostPort: 'none' });
      // A website answers on :80 HTTP and :443 HTTPS.
      const routes = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/deployments/d1/routes')).map(([, init]) => JSON.parse(init.body));
      expect(routes).toEqual([
        { domain: 'docs.example.com', containerPort: 80, lanOnly: true, entryPort: 80, protocol: 'http' },
        { domain: 'docs.example.com', containerPort: 80, lanOnly: true, entryPort: 443, protocol: 'https' },
      ]);
    });

    it('lets a Minecraft server be joined by name, without a port', async () => {
      proxyServe();
      const rest = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url: string, init?: RequestInit) =>
        String(url).includes('/eggs') ? Promise.resolve({ ok: true, status: 200, json: async () => [{ ...MINECRAFT_EGG, query: { protocol: 'minecraft', port: '25565' } }] } as Response) : rest(url, init)
      );
      renderForm();
      await toGame();
      await next();
      await userEvent.type(screen.getByLabelText('Name'), 'mc');
      await userEvent.type(screen.getByLabelText('Domain'), 'mc.example.com');
      await next();
      await next();
      await create();
      await screen.findByText('Servers page');
      expect(sent(fetchMock)).toMatchObject({ eggId: 'minecraft-java', hostPort: 'none' });
      const routes = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/deployments/d1/routes')).map(([, init]) => JSON.parse(init.body));
      expect(routes).toEqual([{ domain: 'mc.example.com', containerPort: 25565, lanOnly: true, entryPort: 25565, protocol: 'minecraft' }]);
    });

    it('still publishes a port when that is chosen, and adds no domain', async () => {
      proxyServe();
      await toSettings();
      await userEvent.click(screen.getByRole('button', { name: 'A port on the node' }));
      await userEvent.clear(screen.getByLabelText('Host port'));
      await userEvent.type(screen.getByLabelText('Host port'), '8081');
      await next();
      await next();
      await create();
      await screen.findByText('Servers page');
      expect(sent(fetchMock)).toMatchObject({ hostPort: 8081 });
      expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/routes'))).toBe(false);
    });

    it('refuses a domain whose web ports another server has', async () => {
      proxyServe([{ domain: 'docs.example.com', entryPort: 443, protocol: 'https', serverName: 'old docs' }]);
      await toSettings();
      await userEvent.type(screen.getByLabelText('Domain'), 'Docs.example.com');
      await next();
      expect(screen.getByText('docs.example.com already goes to old docs on :443.')).toBeInTheDocument();
    });

    it('lets a website share a name with a game on another port', async () => {
      proxyServe([{ domain: 'docs.example.com', entryPort: 25565, protocol: 'minecraft', serverName: 'mc' }]);
      await toSettings();
      await userEvent.type(screen.getByLabelText('Domain'), 'docs.example.com');
      await next();
      expect(screen.queryByText(/already goes to/)).not.toBeInTheDocument();
    });

    it('offers no domain for a node whose proxy is off', async () => {
      proxyServe([], undefined, 'off');
      await toSettings();
      expect(screen.getByLabelText('Host port')).toBeInTheDocument();
      expect(screen.queryByLabelText('Domain')).not.toBeInTheDocument();
    });
  });

  it('refuses a port that is not one', async () => {
    renderForm();
    await userEvent.click(screen.getByRole('button', { name: /Website/ }));
    await next();
    await screen.findByRole('button', { name: /PHP website/ });
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'x');
    const port = screen.getByLabelText('Host port');
    await userEvent.clear(port);
    await userEvent.type(port, '99999');
    await next();
    expect(await screen.findByRole('alert')).toHaveTextContent(/number from 1 to 65535/);
  });

  it('says at Settings, not at the end, that a node without a port range cannot pick one', async () => {
    serve(fetchMock, { placement: 'n1', nodes: [box({ name: 'node-local', ramTotalMb: 8000, portRangeStart: null, portRangeEnd: null })] });
    renderForm();
    await userEvent.click(screen.getByRole('button', { name: /Website/ }));
    await next();
    await screen.findByRole('button', { name: /PHP website/ });
    await next();
    expect(screen.getByText(/node-local has no port range/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Name', { exact: true }), 'site');
    await next();
    expect(await screen.findByRole('alert')).toHaveTextContent('node-local has no port range to take a free port from');
    expect(screen.getByText('Step 3 of 5 · Settings')).toBeInTheDocument();
    // A port of its own is fine.
    const port = screen.getByLabelText('Host port');
    await userEvent.clear(port);
    await userEvent.type(port, '8081');
    await next();
    expect(screen.getByText('Step 4 of 5 · Resources')).toBeInTheDocument();
  });

  it('picks an app from the picker by search and filter, logo and all', async () => {
    const { container } = renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    const picker = screen.getByRole('dialog', { name: 'Choose image' });
    // Websites have their own step; the picker lists apps.
    expect(screen.queryByRole('button', { name: /PHP website/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Tools' }));
    expect(screen.queryByRole('button', { name: /WordPress/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'All' }));
    await userEvent.type(screen.getByLabelText('Search apps or type an image'), 'word');
    expect(picker.querySelectorAll('.wz-app')).toHaveLength(1);
    // The official logo, bundled: an inline SVG on the brand colour.
    expect(picker.querySelector('.wz-app .app-logo svg path')).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /WordPress/ }));
    expect(container.querySelector('.wz-picker')).not.toHaveClass('is-open');
    expect(container.querySelector('.wz-line .mono')).toHaveTextContent('wordpress:7.1-apache');
  });

  it('gives an app that needs a database one without asking', async () => {
    renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    await userEvent.click(screen.getByRole('button', { name: /WordPress/ }));
    expect(screen.getByText('WordPress comes with its own database')).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Add a database' })).not.toBeInTheDocument();
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'blog');
    await next();
    await next();
    await create();
    await screen.findByText('Servers page');
    expect(sent(fetchMock)).toMatchObject({ appId: 'wordpress', appVersion: '7.1-apache', database: { engine: 'mariadb' } });
  });

  it('searches Docker Hub when no popular app matches, community images only when ticked', async () => {
    const hubUrls: string[] = [];
    serve(fetchMock, {
      hub: (url) => {
        hubUrls.push(url);
        const results = [{ name: 'jellyfin/jellyfin', description: 'The Free Software Media Browser', source: 'open-source', stars: 1611, pulls: '100M+' }];
        if (url.includes('community=true')) results.push({ name: 'someone/jellyfin', description: '', source: 'community', stars: 1, pulls: null } as never);
        return { reachable: true, results };
      },
      tags: { reachable: true, tags: ['latest', '10.11.4', '10.10'] },
    });
    const { container } = renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    await userEvent.type(screen.getByLabelText('Search apps or type an image'), 'Jellyfin');
    const hub = await screen.findByRole('region', { name: 'Docker Hub' });
    expect(await within(hub).findByRole('button', { name: /jellyfin\/jellyfin/ })).toHaveTextContent('Open source');
    // Asked once, after typing stopped — not once per letter.
    expect(hubUrls).toEqual(['/api/images/search?q=jellyfin']);
    expect(within(hub).queryByRole('button', { name: /someone\/jellyfin/ })).not.toBeInTheDocument();

    await userEvent.click(within(hub).getByRole('checkbox', { name: 'Show community images' }));
    expect(await within(hub).findByRole('button', { name: /someone\/jellyfin/ })).toHaveTextContent('Community');
    expect(within(hub).getByText(/published by anyone/)).toBeInTheDocument();

    await userEvent.click(within(hub).getByRole('button', { name: /jellyfin\/jellyfin/ }));
    expect(container.querySelector('.wz-picker')).not.toHaveClass('is-open');
    const tag = await screen.findByRole('combobox', { name: 'Tag' });
    expect(tag).toHaveValue('latest');
    await userEvent.selectOptions(tag, '10.11.4');
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'media');
    await next();
    await next();
    await create();
    await screen.findByText('Servers page');
    expect(sent(fetchMock)).toMatchObject({ name: 'media', dockerImage: 'jellyfin/jellyfin:10.11.4', type: 'app' });
  });

  it('takes the newest tag when the image has no latest, and lets one be typed when Docker Hub gives none', async () => {
    serve(fetchMock, {
      hub: () => ({ reachable: true, results: [{ name: 'org/app', description: '', source: 'verified', stars: null, pulls: null }] }),
      tags: { reachable: true, tags: ['2.1', '2.0'] },
    });
    renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    await userEvent.type(screen.getByLabelText('Search apps or type an image'), 'orgapp');
    await userEvent.click(await screen.findByRole('button', { name: /org\/app/ }));
    expect(await screen.findByRole('combobox', { name: 'Tag' })).toHaveValue('2.1');
  });

  it('says when Docker Hub cannot be reached, and still offers the typed name', async () => {
    serve(fetchMock, { hub: () => ({ reachable: false, results: [] }) });
    renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    await userEvent.type(screen.getByLabelText('Search apps or type an image'), 'nothing-here');
    expect(await screen.findByText(/Docker Hub cannot be reached/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'use “nothing-here” as the image' })).toBeInTheDocument();
  });

  it('adds an image from another registry', async () => {
    renderForm();
    await next();
    // On the step itself, not inside the search.
    await userEvent.click(screen.getByRole('button', { name: 'Or add another image' }));
    const form = screen.getByRole('form', { name: 'Add another image' });
    await userEvent.selectOptions(within(form).getByLabelText('Registry'), 'other');
    await userEvent.type(within(form).getByLabelText('Registry address'), 'myregistry');
    await userEvent.type(within(form).getByLabelText('Image'), 'team/app');
    // Docker would pull that from a Docker Hub account called myregistry.
    expect(within(form).getByText(/Docker Hub account/)).toBeInTheDocument();
    await userEvent.type(within(form).getByLabelText('Registry address'), '.lan:5000');
    await userEvent.type(within(form).getByLabelText('Tag'), '1.4');
    expect(within(form).getByText('myregistry.lan:5000/team/app:1.4')).toBeInTheDocument();
    await userEvent.click(within(form).getByRole('button', { name: 'Use this image' }));
    expect(screen.getByText('Your own image')).toBeInTheDocument();
    expect(document.querySelector('.wz-line .mono')).toHaveTextContent('myregistry.lan:5000/team/app:1.4');
  });

  it('offers the login for a private registry, picks the only one, lists its tags and sends it', async () => {
    serve(fetchMock, {
      registries: { available: true, problem: null, items: [{ id: 'r1', label: 'GHCR', host: 'ghcr.io' }, { id: 'r2', label: 'LAN', host: 'registry.lan' }] },
      registryTags: { reachable: true, unauthorized: false, tags: ['latest', '2.0'] },
    });
    renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Or add another image' }));
    const form = screen.getByRole('form', { name: 'Add another image' });
    await userEvent.type(within(form).getByLabelText('Image'), 'me/app');
    const login = await within(form).findByLabelText('Registry login');
    expect(login).toHaveValue('r1');
    expect(within(login).queryByText('LAN')).not.toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/registries/r1/tags?image=ghcr.io%2Fme%2Fapp'))).toBe(true));
    expect(await within(form).findByTestId('registry-tags')).toBeInTheDocument();
    await userEvent.click(within(form).getByRole('button', { name: 'Use this image' }));
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'priv');
    await next();
    await next();
    await create();
    await screen.findByText('Servers page');
    expect(sent(fetchMock)).toMatchObject({ dockerImage: 'ghcr.io/me/app:latest', registryCredentialId: 'r1' });
  });

  it('offers the login for a private image typed in the search too, and points to the System page when none fits', async () => {
    serve(fetchMock, {
      registries: { available: true, problem: null, items: [{ id: 'r1', label: 'GHCR', host: 'ghcr.io' }] },
    });
    renderForm();
    await next();
    await pickOwnImage('quay.io/me/app');
    expect(screen.queryByLabelText('Registry login')).not.toBeInTheDocument();
    expect(screen.getByText(/A private image on quay.io\? Its login is added on the System page/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Change' }));
    await userEvent.clear(screen.getByLabelText('Search apps or type an image'));
    await userEvent.type(screen.getByLabelText('Search apps or type an image'), 'ghcr.io/me/app');
    await userEvent.click(screen.getByRole('button', { name: 'use “ghcr.io/me/app” as the image' }));
    expect(await screen.findByLabelText('Registry login')).toHaveValue('r1');
    expect(screen.queryByText(/Its login is added on the System page/)).not.toBeInTheDocument();
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'priv');
    await next();
    await next();
    await create();
    await screen.findByText('Servers page');
    expect(sent(fetchMock)).toMatchObject({ dockerImage: 'ghcr.io/me/app', registryCredentialId: 'r1' });
  });

  it('shows no login field to someone who may not attach logins', async () => {
    renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Or add another image' }));
    const form = screen.getByRole('form', { name: 'Add another image' });
    await userEvent.type(within(form).getByLabelText('Image'), 'me/app');
    expect(within(form).queryByLabelText('Registry login')).not.toBeInTheDocument();
  });

  it('never puts a form inside the wizard\'s form', async () => {
    // A submit from a nested form does not bubble, so React never saw it: the
    // browser submitted for real and the reload started the wizard over.
    const { container } = renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Or add another image' }));
    expect(container.querySelectorAll('form form')).toHaveLength(0);
  });

  it('uses the image on Enter in a field, staying on the Source step', async () => {
    renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Or add another image' }));
    const form = screen.getByRole('form', { name: 'Add another image' });
    await userEvent.type(within(form).getByLabelText('Image'), 'fluxerapp/fluxer{Enter}');
    expect(screen.getByText('Your own image')).toBeInTheDocument();
    expect(document.querySelector('.wz-line .mono')).toHaveTextContent('ghcr.io/fluxerapp/fluxer:latest');
    expect(screen.getByText(/Step 2 of 5/)).toBeInTheDocument();
  });

  it('fills every field from a whole reference pasted into Image', async () => {
    renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Or add another image' }));
    const form = screen.getByRole('form', { name: 'Add another image' });
    await userEvent.selectOptions(within(form).getByLabelText('Registry'), 'docker-hub');
    within(form).getByLabelText('Image').focus();
    await userEvent.paste('ghcr.io/fluxerapp/fluxer:2026.1204.133614');
    expect(within(form).getByLabelText('Registry')).toHaveValue('ghcr');
    expect(within(form).getByLabelText('Image')).toHaveValue('fluxerapp/fluxer');
    expect(within(form).getByLabelText('Tag')).toHaveValue('2026.1204.133614');
    expect(within(form).getByText('ghcr.io/fluxerapp/fluxer:2026.1204.133614')).toBeInTheDocument();

    // An address no entry knows becomes "Another registry…" with that address.
    await userEvent.clear(within(form).getByLabelText('Image'));
    await userEvent.paste('registry.lan:5000/team/app:1.4');
    expect(within(form).getByLabelText('Registry')).toHaveValue('other');
    expect(within(form).getByLabelText('Registry address')).toHaveValue('registry.lan:5000');
    expect(within(form).getByText('registry.lan:5000/team/app:1.4')).toBeInTheDocument();
  });

  it('offers another image beside Choose image, not inside the search', async () => {
    const { container } = renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    const picker = screen.getByRole('dialog', { name: 'Choose image' });
    expect(within(picker).queryByRole('button', { name: 'Or add another image' })).not.toBeInTheDocument();
    await userEvent.click(within(picker).getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Or add another image' }));
    const form = screen.getByRole('form', { name: 'Add another image' });
    await userEvent.type(within(form).getByLabelText('Image'), 'org/app');
    await userEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(container.querySelector('.wz-picker')).not.toHaveClass('is-open');
    expect(screen.getByText('No image chosen')).toBeInTheDocument();
    // Opening it again starts empty, and Choose image still opens the search.
    await userEvent.click(screen.getByRole('button', { name: 'Or add another image' }));
    expect(within(screen.getByRole('form', { name: 'Add another image' })).getByLabelText('Image')).toHaveValue('');
    await userEvent.click(within(screen.getByRole('form', { name: 'Add another image' })).getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    expect(screen.getByLabelText('Search apps or type an image')).toBeInTheDocument();
  });

  it('closes the picker on Cancel, choosing nothing', async () => {
    const { container } = renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(container.querySelector('.wz-picker')).not.toHaveClass('is-open');
    expect(screen.getByText('No image chosen')).toBeInTheDocument();
  });

  it('closes the picker on Back, staying on the step', async () => {
    const { container } = renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    await back();
    expect(container.querySelector('.wz-picker')).not.toHaveClass('is-open');
    expect(screen.getByText('Step 2 of 5 · Source')).toBeInTheDocument();
  });

  it('closes the picker on the phone\u2019s back button instead of leaving the page', async () => {
    const { container } = renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    // Opening it adds an entry of its own for back to take away.
    expect(window.history.state).toMatchObject({ wizardPicker: true });
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(container.querySelector('.wz-picker')).not.toHaveClass('is-open');
    expect(screen.getByText('Step 2 of 5 · Source')).toBeInTheDocument();
  });

  it('offers no free-form environment rows for a catalogue app', async () => {
    renderForm();
    await next();
    await userEvent.click(screen.getByRole('button', { name: 'Choose image' }));
    await userEvent.click(screen.getByRole('button', { name: /Gitea/ }));
    await next();
    expect(screen.queryByLabelText('Environment key 1')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Ports key 1')).not.toBeInTheDocument();
  });

  it('previews the hardware against what other servers hold', async () => {
    serve(fetchMock, { nodes: [NODE_WITH_CAPACITY], placement: 'n1' });
    renderForm();
    await ownImageToResources();
    // Medium (2 cores, 4 GB) on top of 2 cores and 2 GB committed of 8 and 8.
    expect(await screen.findByText('4 cores of 8 left')).toBeInTheDocument();
    expect(screen.getByText('2 GB of 8 GB left')).toBeInTheDocument();
    expect(screen.getByText(/On home-box, the emptiest healthy node/)).toBeInTheDocument();
  });
});

// 8 GB / 8 cores, mostly "used" by page cache, with 2 GB committed elsewhere.
const NODE_WITH_CAPACITY = {
  id: 'n1',
  name: 'home-box',
  health: 'healthy',
  cpuPercent: 4,
  cpuCores: 8,
  ramUsedMb: 7000,
  ramTotalMb: 8192,
  diskUsedGb: null,
  diskTotalGb: null,
  lastHeartbeat: new Date().toISOString(),
  capacity: {
    ramTotalMb: 8192,
    ramCommittedMb: 2048,
    ramUsedMb: 7000,
    ramAvailableMb: 6144,
    cpuCoresTotal: 8,
    cpuCoresCommitted: 2,
    cpuUsedPercent: 4,
    cpuCoresAvailable: 6,
    overCommitted: false,
  },
};

const box = (over: Record<string, unknown>) => ({ id: 'n1', health: 'healthy', cpuPercent: 10, ramUsedMb: 1000, diskUsedGb: null, diskTotalGb: null, lastHeartbeat: new Date().toISOString(), ...over });

// The custom limits, the Java heap and placement — set as a percentage of the
// node, the way the form started before the size presets.
describe('NewDeployment — custom limits, heap and placement', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    serve(fetchMock);
    setDeploymentDefaults({ size: 'custom' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetDeploymentDefaults();
  });

  it('deploys from an egg by id, letting the server derive the image', async () => {
    renderForm();
    await toGame();
    await gameToResources();
    await next();
    await create();

    expect(await screen.findByText('Servers page')).toBeInTheDocument();
    const body = sent(fetchMock);
    // The recipe lives on the server: the panel sends which egg, not which image.
    expect(body.eggId).toBe('minecraft-java');
    expect(body.dockerImage).toBeUndefined();
  });

  it('renders a field per egg variable and sends the answers', async () => {
    renderForm();
    await toGame();
    // The fields come from the catalogue, not from anything hardcoded here.
    await userEvent.click(screen.getByRole('button', { name: 'PAPER' }));
    const slots = screen.getByRole('spinbutton');
    await userEvent.clear(slots);
    await userEvent.type(slots, '40');
    await gameToResources();
    await next();
    await create();

    expect(await screen.findByText('Servers page')).toBeInTheDocument();
    expect(sent(fetchMock).eggValues).toMatchObject({ TYPE: 'PAPER', MAX_PLAYERS: '40' });
  });

  // A password the API makes up when left blank (#388): the field says so, and
  // an untouched one is not sent, which is what asks for the generated value.
  it('leaves a generated password blank, saying it will be made up', async () => {
    const VALHEIM = {
      id: 'valheim', name: 'Valheim', description: '', dockerImage: 'img', ports: { '2456': '2456/udp' }, dataPath: '/config',
      variables: [{ key: 'SERVER_PASS', label: 'Password', description: 'Required to join.', kind: 'string', default: '', generate: 'password', minLength: 5 }],
    };
    serve(fetchMock, { eggs: [VALHEIM] });
    renderForm();
    await userEvent.click(screen.getByRole('button', { name: /Game server/ }));
    await next();
    const field = await screen.findByPlaceholderText('Generated if left blank');
    expect(field).toHaveValue('');
    await gameToResources('vh');
    await next();
    await create();

    expect(await screen.findByText('Servers page')).toBeInTheDocument();
    expect(sent(fetchMock).eggValues?.SERVER_PASS).toBeUndefined();
  });

  it('offers no free-form environment rows for an egg', async () => {
    // The egg owns its environment; arbitrary rows would defeat validating it.
    renderForm();
    await toGame();
    await next();
    expect(screen.queryByLabelText('Environment key 1')).not.toBeInTheDocument();
  });

  // The Placement control let you pin a server to a node and then never sent the
  // choice — the orchestrator always picked the emptiest one, so a deliberate pin
  // was silently overruled (#254).
  it('sends the pinned node when placement is not Auto', async () => {
    serve(fetchMock, { placement: 'n1', nodes: [box({ id: 'node-rack', name: 'rack-1', ramTotalMb: 8000 })] });
    renderForm();
    await ownImageToResources('pinned');
    await userEvent.click(screen.getByRole('button', { name: 'Choose a node' }));
    await userEvent.click(await screen.findByRole('button', { name: /rack-1/ }));
    expect(screen.getByText(/Pinned to rack-1/)).toBeInTheDocument();
    await next();
    await create();

    expect(await screen.findByText('Servers page')).toBeInTheDocument();
    expect(sent(fetchMock).nodeId).toBe('node-rack');
  });

  it('sends no node when placement is left on Auto', async () => {
    renderForm();
    await ownImageToResources('auto');
    await next();
    await create();
    expect(await screen.findByText('Servers page')).toBeInTheDocument();
    expect(sent(fetchMock)).not.toHaveProperty('nodeId');
  });

  // The container cap and the heap control the same physical RAM (#271). Since
  // #308 the heap is derived from the cap instead of being asked for separately,
  // so the defaults cannot collide — and the warning only concerns a heap
  // somebody chose themselves.
  it('derives the heap from the limit instead of colliding with it', async () => {
    // 4 GB node: 50% is a 2048 MB cap, and the egg's default heap is 2G — the
    // collision the defaults used to produce.
    serve(fetchMock, { placement: 'n1', nodes: [box({ name: 'small-box', ramTotalMb: 4096 })] });
    renderForm();
    await toGame();
    await gameToResources();

    expect(await screen.findByText(/1536 MB/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // And it is not asked for twice: no heap field unless you take it over.
    expect(screen.queryByRole('textbox', { name: /Java heap size/i })).not.toBeInTheDocument();
  });

  // A percentage of a node that has not reported its memory is still a limit —
  // it just cannot be turned into megabytes, so neither can a heap (#381).
  it('says why no heap can be worked out from a percentage of an unknown node', async () => {
    serve(fetchMock, { placement: 'n1', nodes: [box({ name: 'fresh-box', cpuPercent: null, ramUsedMb: null, ramTotalMb: null })] });
    renderForm();
    await toGame();
    await gameToResources();

    expect(await screen.findByText(/fresh-box has not reported its memory yet/)).toBeInTheDocument();
    expect(screen.queryByText(/no memory limit to derive one from/)).not.toBeInTheDocument();
    // In MB the cap needs no node, and the heap follows it.
    await userEvent.click(screen.getByRole('button', { name: 'RAM limit in MB' }));
    expect(await screen.findByText(/1536 MB/)).toBeInTheDocument();
  });

  it('sends no heap, which is what asks the API to derive one', async () => {
    serve(fetchMock, { placement: 'n1', nodes: [box({ name: 'small-box', ramTotalMb: 4096 })] });
    renderForm();
    await toGame();
    await gameToResources();
    await next();
    await create();
    await screen.findByText('Servers page');
    // Omitted, not blank: the egg reads blank as "use my default", the fixed 2G this replaced.
    expect(sent(fetchMock).eggValues.MEMORY).toBeUndefined();
  });

  it('hands the heap back when somebody asks for it, warning if it will not fit', async () => {
    serve(fetchMock, { placement: 'n1', nodes: [box({ name: 'small-box', ramTotalMb: 4096 })] });
    renderForm();
    await toGame();
    await gameToResources();
    await userEvent.click(screen.getByRole('checkbox', { name: /set the heap myself/i }));

    const field = await screen.findByRole('textbox', { name: /Java heap size/i });
    await userEvent.clear(field);
    await userEvent.type(field, '2G');

    const warning = await screen.findByRole('alert');
    expect(warning).toHaveTextContent(/2048 MB heap will not fit a 2048 MB limit/);
    expect(warning).toHaveTextContent(/Java claims the whole heap up front/);
  });

  it('shows the memory limit in MB for the chosen node', async () => {
    serve(fetchMock, { placement: 'n1', nodes: [box({ name: 'big-box', ramTotalMb: 32768 })] });
    renderForm();
    await ownImageToResources();
    // 50% of 32 GB — meaningless as "50%", actionable as "16384 MB".
    expect(await screen.findByText(/16384 MB on big-box/)).toBeInTheDocument();
  });

  // Setting limits in the unit you are actually thinking in (#275), against
  // capacity that reflects what is committed rather than what is momentarily used.
  describe('resource units and capacity', () => {
    async function toResourcesWithCapacity() {
      serve(fetchMock, { placement: 'n1', nodes: [NODE_WITH_CAPACITY] });
      renderForm();
      await ownImageToResources();
      await screen.findByText(/MB uncommitted on home-box/);
    }

    it('reports what is uncommitted, not what is unused', async () => {
      await toResourcesWithCapacity();
      expect(screen.getByText(/6144 MB of 8192 MB uncommitted on home-box/)).toBeInTheDocument();
      expect(screen.getByText(/6 of 8 cores uncommitted on home-box/)).toBeInTheDocument();
    });

    it('sends an absolute memory limit when MB is chosen', async () => {
      await toResourcesWithCapacity();
      await userEvent.click(screen.getByRole('button', { name: 'RAM limit in MB' }));
      const field = screen.getByLabelText('RAM limit');
      await userEvent.clear(field);
      await userEvent.type(field, '6144');
      await next();
      await create();

      expect(await screen.findByText('Servers page')).toBeInTheDocument();
      const limits = sent(fetchMock).resourceLimits;
      expect(limits.ramMb).toBe(6144);
      // Only one unit is sent; sending both would be ambiguous.
      expect(limits.ramPercent).toBeUndefined();
    });

    it('sends an absolute core count when cores is chosen', async () => {
      await toResourcesWithCapacity();
      await userEvent.click(screen.getByRole('button', { name: 'CPU limit in cores' }));
      const field = screen.getByLabelText('CPU limit');
      await userEvent.clear(field);
      await userEvent.type(field, '4');
      await next();
      await create();

      expect(await screen.findByText('Servers page')).toBeInTheDocument();
      const limits = sent(fetchMock).resourceLimits;
      expect(limits.cpuCores).toBe(4);
      expect(limits.cpuPercent).toBeUndefined();
    });

    it('converts the value when the unit is switched rather than resetting it', async () => {
      await toResourcesWithCapacity();
      // The form starts at 50% of an 8192 MB node.
      await userEvent.click(screen.getByRole('button', { name: 'RAM limit in MB' }));
      expect(screen.getByLabelText('RAM limit')).toHaveValue(4096);
      // And back again, unchanged.
      await userEvent.click(screen.getByRole('button', { name: 'RAM limit in %' }));
      expect(screen.getByLabelText('RAM limit percent')).toHaveValue('50');
    });

    it('warns when the request exceeds what the node has left', async () => {
      await toResourcesWithCapacity();
      await userEvent.click(screen.getByRole('button', { name: 'RAM limit in MB' }));
      const field = screen.getByLabelText('RAM limit');
      await userEvent.clear(field);
      await userEvent.type(field, '8000'); // more than the 6144 uncommitted
      expect(await screen.findByRole('alert')).toHaveTextContent(/More than this node has left/);
    });
  });
});

// ── NeoForge and the version selector (#311) ─────────────────────────────────

describe('NewDeployment egg options', () => {
  const fetchMock = vi.fn();

  /** The catalogue as the orchestrator serves it: version options already filled in. */
  const EGG_WITH_VERSIONS = {
    ...MINECRAFT_EGG,
    variables: [
      {
        key: 'TYPE',
        label: 'Server software',
        description: 'Which server software to run.',
        kind: 'choice',
        default: 'VANILLA',
        options: ['VANILLA', 'PAPER', 'FABRIC', 'FORGE', 'NEOFORGE', 'QUILT'],
      },
      {
        key: 'VERSION',
        label: 'Game version',
        description: 'Which Minecraft version to run.',
        kind: 'version',
        optionsSource: 'minecraft-versions',
        default: 'LATEST',
        options: ['LATEST', 'SNAPSHOT', '26.2', '1.21.11', '1.20.1'],
      },
      {
        key: 'NEOFORGE_VERSION',
        label: 'NeoForge build',
        description: 'Which NeoForge build to install.',
        kind: 'string',
        default: 'latest',
        showWhen: { key: 'TYPE', equals: ['NEOFORGE'] },
      },
      { key: 'MEMORY', label: 'Java heap size', description: 'Heap.', kind: 'string', default: '2G' },
    ],
  };

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    serve(fetchMock, { placement: 'n1', eggs: [EGG_WITH_VERSIONS], nodes: [box({ name: 'box', ramTotalMb: 16384 })] });
  });
  afterEach(() => vi.unstubAllGlobals());

  const openGameForm = async () => {
    renderForm();
    await toGame();
  };

  it('offers NeoForge as server software', async () => {
    await openGameForm();
    expect(screen.getByRole('button', { name: 'NEOFORGE' })).toBeInTheDocument();
  });

  it('picks the version from a list rather than a text field', async () => {
    await openGameForm();
    const select = screen.getByRole('combobox', { name: /game version/i });
    expect(select).toHaveValue('LATEST');
    // The list the orchestrator resolved, not one baked into the panel.
    expect(screen.getByRole('option', { name: '26.2' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '1.20.1' })).toBeInTheDocument();
    await userEvent.selectOptions(select, '1.21.11');
    expect(select).toHaveValue('1.21.11');
  });

  it('still lets a version be typed, since the list can be stale or offline', async () => {
    await openGameForm();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: /game version/i }), '__other__');
    const typed = await screen.findByRole('textbox', { name: /game version/i });
    await userEvent.type(typed, '1.21.11-rc1');
    expect(typed).toHaveValue('1.21.11-rc1');
  });

  it('asks for the NeoForge build only once NeoForge is chosen', async () => {
    await openGameForm();
    expect(screen.queryByRole('textbox', { name: /neoforge build/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'NEOFORGE' }));
    expect(await screen.findByRole('textbox', { name: /neoforge build/i })).toBeInTheDocument();
    // And it goes away again when the software changes back.
    await userEvent.click(screen.getByRole('button', { name: 'PAPER' }));
    expect(screen.queryByRole('textbox', { name: /neoforge build/i })).not.toBeInTheDocument();
  });

  it('sends the chosen software and version', async () => {
    await openGameForm();
    await userEvent.click(screen.getByRole('button', { name: 'NEOFORGE' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: /game version/i }), '1.21.11');
    await gameToResources('modded');
    await next();
    await create();
    await screen.findByText('Servers page');
    expect(sent(fetchMock).eggValues).toMatchObject({ TYPE: 'NEOFORGE', VERSION: '1.21.11' });
  });
});

// #297: in the hosted edition the wizard shows the plan beside the size.
describe('NewDeployment — plan entitlements', () => {
  const plan = {
    entitlements: {
      planId: 'standard',
      planName: 'Standard',
      maxServers: 5,
      maxDatabases: 5,
      maxRamMb: 8192,
      maxBackupsPerServer: 10,
      charging: { basis: 'runtime-hours', pricePerHour: 0.02, currency: 'EUR', freeHoursPerMonth: 100, sizeFactor: { standardCpuPercent: 50, standardRamPercent: 50, minimum: 0.25 } },
    },
    usage: { servers: 1, databases: 0, ramMb: 1024, uncappedServers: 0 },
  };

  function serveEdition(edition: 'community' | 'hosted') {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const path = String(url);
      const json = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
      if (init?.method === 'POST') return json({ id: 'd1' });
      if (path.endsWith('/config')) return json({ edition });
      if (path.includes('/me/entitlements')) return json(plan);
      if (path.includes('/placement')) return json({ nodeId: null });
      if (path.includes('/nodes')) return json([]);
      if (path.includes('/eggs')) return json([]);
      if (path.includes('/apps')) return json(APPS);
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function renderWithEdition() {
    return render(
      <EditionProvider>
        <MemoryRouter initialEntries={['/new']}>
          <Routes>
            <Route path="/new" element={<NewDeployment />} />
          </Routes>
        </MemoryRouter>
      </EditionProvider>
    );
  }

  /** A website to the Resources step, where the plan is shown. */
  async function toResources() {
    await userEvent.click(screen.getByRole('button', { name: /Website/ }));
    await next();
    await screen.findByRole('button', { name: /PHP website/ });
    await next();
    await userEvent.type(screen.getByLabelText('Name'), 'site');
    await next();
  }

  afterEach(() => vi.unstubAllGlobals());

  it('shows the plan in the hosted edition', async () => {
    serveEdition('hosted');
    renderWithEdition();
    await toResources();
    expect(await screen.findByRole('region', { name: 'Your plan' })).toHaveTextContent('1 GB of 8 GB');
  });

  it('never asks for a plan in the community edition', async () => {
    const fetchMock = serveEdition('community');
    renderWithEdition();
    await toResources();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('region', { name: 'Your plan' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/me/entitlements'))).toBe(false);
  });
});
