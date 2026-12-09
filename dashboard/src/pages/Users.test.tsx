import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Users } from './Users';
import { ToastProvider } from '../components/Toast';
import { DialogProvider } from '../components/Dialog';
import { permissionsFor } from '../test/permissions';

// `GET /users` and `POST /users` shipped with accounts (#174) and no page called
// them, so onboarding a second person in the community edition — where people do
// not register themselves — meant curl (#222).

// The caller: an owner, so every role may be created. `allowed`/`assignableRoles`
// are the orchestrator's rank rules, answered per row.
const ADMIN = {
  id: 'u1',
  email: 'root@example.com',
  displayName: 'Root',
  platformRole: 'owner',
  permissions: permissionsFor('owner'),
  creatableRoles: ['owner', 'admin', 'user'],
  createdAt: new Date().toISOString(),
};
const LIST = [
  { ...ADMIN, allowed: ['password', 'edit'], assignableRoles: [] },
  { id: 'u2', email: 'ada@example.com', displayName: 'Ada', platformRole: 'user', createdAt: new Date().toISOString(), allowed: ['password', 'edit', 'role', 'disable', 'delete'], assignableRoles: ['owner', 'admin'] },
];

function renderUsers() {
  render(
    <MemoryRouter>
      <ToastProvider>
        <DialogProvider>
          <Users />
        </DialogProvider>
      </ToastProvider>
    </MemoryRouter>
  );
}

describe('Users', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({ ok: true, status: 200, json: async () => (String(url).includes('/me') ? ADMIN : LIST) } as Response)
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('lists the accounts with their platform role', async () => {
    renderUsers();
    expect(await screen.findByText('ada@example.com')).toBeInTheDocument();
    expect(screen.getByText('root@example.com')).toBeInTheDocument();
    expect(within(screen.getByTestId('account-ada@example.com')).getByText('user', { selector: '.badge' })).toBeInTheDocument();
  });

  it('creates an account with the chosen role', async () => {
    renderUsers();
    await screen.findByText('ada@example.com');

    await userEvent.click(screen.getByRole('button', { name: 'New account' }));
    await userEvent.type(screen.getByLabelText('Email', { selector: '#new-email' }), 'new@example.com');
    await userEvent.type(screen.getByLabelText(/initial password/i), 'first-password');
    await userEvent.click(screen.getByRole('button', { name: 'admin' }));
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));

    const call = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/users') && o?.method === 'POST');
    expect(call).toBeDefined();
    expect(JSON.parse(call![1].body as string)).toMatchObject({
      email: 'new@example.com',
      password: 'first-password',
      platformRole: 'admin',
    });
  });

  it('offers an administrator only what the rank rules let them do', async () => {
    const admin = { ...ADMIN, platformRole: 'admin', permissions: permissionsFor('admin'), creatableRoles: ['observer', 'user'] };
    const rows = [
      { ...admin, allowed: ['password', 'edit'], assignableRoles: [] },
      { id: 'u3', email: 'peer@example.com', displayName: 'Peer', platformRole: 'admin', createdAt: new Date().toISOString(), allowed: [], assignableRoles: [] },
    ];
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({ ok: true, status: 200, json: async () => (String(url).includes('/me') ? admin : rows) } as Response)
    );
    renderUsers();
    await screen.findByText('peer@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'New account' }));
    expect(screen.queryByRole('button', { name: 'admin' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'observer' })).toBeInTheDocument();
    // Another admin's account: one plain line, nothing to open.
    const peer = screen.getByTestId('account-peer@example.com');
    expect(peer.tagName).not.toBe('DETAILS');
    expect(within(peer).queryByRole('button')).not.toBeInTheDocument();
  });

  it('explains a 403 rather than showing an empty list', async () => {
    fetchMock.mockImplementation((url: string) =>
      String(url).includes('/me')
        ? Promise.resolve({ ok: true, status: 200, json: async () => ADMIN } as Response)
        : Promise.resolve({ ok: false, status: 403, statusText: 'Forbidden', json: async () => ({}) } as Response)
    );
    renderUsers();

    expect(await screen.findByRole('alert')).toHaveTextContent(/only platform administrators/i);
  });
  it('resets a password and warns that it signs the account out', async () => {
    renderUsers();
    await screen.findByText('ada@example.com');

    await userEvent.click(screen.getByRole('button', { name: 'Reset the password for ada@example.com' }));
    // The in-app dialog (#299), driven as a person would: the warning is part of
    // the dialog now rather than a sentence squeezed into an OS prompt.
    expect(await screen.findByText(/signed out everywhere/i)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('New password'), 'a-fresh-start');
    await userEvent.type(screen.getByLabelText('Confirm new password'), 'a-fresh-start');
    await userEvent.click(screen.getByRole('button', { name: 'Reset password' }));

    const call = fetchMock.mock.calls.find(([u, o]) => String(u).includes('/users/u2/password') && o?.method === 'POST');
    expect(call).toBeDefined();
    expect(JSON.parse(call![1].body as string)).toEqual({ newPassword: 'a-fresh-start' });
  });

  // The new password used to be typed into a plain, visible, single text field.
  it('asks for the new password twice, masked, and refuses a mismatch', async () => {
    renderUsers();
    await screen.findByText('ada@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Reset the password for ada@example.com' }));

    const first = await screen.findByLabelText('New password');
    const second = screen.getByLabelText('Confirm new password');
    expect(first).toHaveAttribute('type', 'password');
    expect(second).toHaveAttribute('type', 'password');
    expect(first).toHaveAttribute('autocomplete', 'new-password');

    await userEvent.type(first, 'a-fresh-start');
    await userEvent.type(second, 'a-fresh-stort');
    expect(screen.getByRole('alert')).toHaveTextContent(/do not match/i);
    expect(screen.getByRole('button', { name: 'Reset password' })).toBeDisabled();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/password'))).toBe(false);
  });

  it('does nothing when the dialog is cancelled', async () => {
    renderUsers();
    await screen.findByText('ada@example.com');

    await userEvent.click(screen.getByRole('button', { name: 'Reset the password for ada@example.com' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/password'))).toBe(false);
  });

  it('refuses a password the API would refuse, while the field is still on screen', async () => {
    renderUsers();
    await screen.findByText('ada@example.com');

    await userEvent.click(screen.getByRole('button', { name: 'Reset the password for ada@example.com' }));
    await userEvent.type(await screen.findByLabelText('New password'), 'short');

    expect(await screen.findByRole('alert')).toHaveTextContent(/at least 8 characters/i);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/password'))).toBe(false);
  });

  it('shows no form or folds to an observer, who may only look', async () => {
    const observer = { ...ADMIN, platformRole: 'observer', permissions: permissionsFor('observer'), creatableRoles: undefined };
    const rows = LIST.map((r) => ({ ...r, allowed: [], assignableRoles: [] }));
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({ ok: true, status: 200, json: async () => (String(url).includes('/me') ? observer : rows) } as Response)
    );
    renderUsers();
    await screen.findByText('ada@example.com');
    expect(screen.queryByRole('button', { name: 'New account' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('changes a role and a name in one save', async () => {
    renderUsers();
    const row = within(await screen.findByTestId('account-ada@example.com'));
    await userEvent.clear(row.getByLabelText('Display name'));
    await userEvent.type(row.getByLabelText('Display name'), 'Ada Lovelace');
    await userEvent.selectOptions(row.getByRole('combobox'), 'admin');
    await userEvent.click(row.getByRole('button', { name: 'Save' }));

    const call = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/users/u2') && o?.method === 'PATCH');
    expect(JSON.parse(call![1].body as string)).toEqual({ displayName: 'Ada Lovelace', platformRole: 'admin' });
  });

  it('disables an account after a warning', async () => {
    renderUsers();
    const row = within(await screen.findByTestId('account-ada@example.com'));
    await userEvent.click(row.getByRole('button', { name: 'Disable' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/servers keep running/i)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'Disable' }));

    const call = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/users/u2') && o?.method === 'PATCH');
    expect(JSON.parse(call![1].body as string)).toEqual({ disabled: true });
  });

  it('asks who gets the servers of an account that owns some, then hands them over', async () => {
    const bob = { id: 'u4', email: 'bob@example.com', displayName: 'Bob', platformRole: 'user', createdAt: new Date().toISOString(), allowed: ['delete'], assignableRoles: [] };
    const rows = [...LIST, bob];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes('/me')) return Promise.resolve({ ok: true, status: 200, json: async () => ADMIN } as Response);
      if (init?.method === 'DELETE') {
        const body = JSON.parse(String(init.body));
        return Promise.resolve(
          body.newOwnerId
            ? ({ ok: true, status: 200, json: async () => ({ serversMoved: 2, teamsMoved: 0 }) } as Response)
            : ({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ error: 'choose who gets them', servers: 2, teams: 0 }) } as Response)
        );
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => rows } as Response);
    });
    renderUsers();
    const row = within(await screen.findByTestId('account-ada@example.com'));
    await userEvent.click(row.getByRole('button', { name: 'Delete' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));

    expect(await row.findByText(/2 servers go to/)).toBeInTheDocument();
    const handOver = row.getByRole('button', { name: 'Hand over and delete' });
    expect(handOver).toBeDisabled();
    await userEvent.selectOptions(row.getByLabelText('New owner'), 'u4');
    await userEvent.click(handOver);

    const calls = fetchMock.mock.calls.filter(([u, o]) => String(u).endsWith('/users/u2') && o?.method === 'DELETE');
    expect(calls.map(([, o]) => JSON.parse(String(o.body)))).toEqual([{}, { newOwnerId: 'u4' }]);
  });
});

// Custom platform roles: the Roles list under the accounts, and the roles'
// names wherever an account's role is shown or picked.
describe('Users — roles', () => {
  const fetchMock = vi.fn();
  const CATALOG = [
    { id: 'servers.create', group: 'servers', label: 'Create servers of their own' },
    { id: 'nodes.view', group: 'nodes', label: 'See nodes whole' },
    { id: 'nodes.stats', group: 'nodes', label: 'Node stats', requires: 'nodes.view' },
    { id: 'accounts.view', group: 'accounts', label: 'See the accounts' },
    { id: 'billing.admin', group: 'other', label: 'Billing administration' },
  ];
  const role = (slug: string, name: string, permissions: string[], extra: object = {}) => ({
    slug,
    name,
    builtIn: ['owner', 'admin', 'observer', 'user'].includes(slug),
    locked: slug === 'owner' || slug === 'admin',
    permissions,
    accounts: 0,
    editable: !['owner', 'admin'].includes(slug),
    deletable: false,
    forbidden: [],
    isDefault: slug === 'user',
    canMakeDefault: false,
    ...extra,
  });
  const ROLES = {
    permissions: CATALOG,
    roles: [
      role('owner', 'Owner', CATALOG.map((c) => c.id), { accounts: 1 }),
      role('admin', 'Admin', CATALOG.map((c) => c.id)),
      role('observer', 'Observer', ['nodes.view', 'accounts.view']),
      role('user', 'User', ['servers.create'], { accounts: 1 }),
      role('support', 'Support desk', ['accounts.view'], { accounts: 2, deletable: true }),
    ],
    canCreate: true,
    defaultRole: 'user',
  };
  const ROWS = [
    { ...ADMIN, allowed: ['password', 'edit'], assignableRoles: [] },
    { id: 'u2', email: 'ada@example.com', displayName: 'Ada', platformRole: 'support', createdAt: new Date().toISOString(), allowed: ['role'], assignableRoles: ['user', 'observer', 'admin'] },
  ];

  function answer(me: object = ADMIN, roles: object = ROLES) {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      const json = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
      if (u.includes('/me')) return json(me);
      if (u.includes('/roles') && init?.method === 'DELETE') return json({ accountsMoved: 2 });
      if (u.includes('/roles') && init?.method) return json({ ...ROLES.roles[4], name: 'Made' });
      if (u.includes('/roles')) return json(roles);
      return json(ROWS);
    });
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    answer();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('lists every role on one line: name, permissions, accounts', async () => {
    renderUsers();
    const support = within(await screen.findByTestId('role-support'));
    expect(support.getByText('Support desk')).toBeInTheDocument();
    expect(support.getByText('1 permission')).toBeInTheDocument();
    expect(support.getByText('2 accounts')).toBeInTheDocument();
    expect(within(screen.getByTestId('role-owner')).getByText('All permissions')).toBeInTheDocument();
    expect(within(screen.getByTestId('role-owner')).getByText(/always holds every permission/)).toBeInTheDocument();
    expect(within(screen.getByTestId('role-owner')).queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it("shows an account's custom role by name and lists custom roles in its role picker", async () => {
    renderUsers();
    const row = within(await screen.findByTestId('account-ada@example.com'));
    expect(row.getByText('Support desk', { selector: '.badge' })).toBeInTheDocument();
    const options = row.getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['User', 'Observer', 'Admin', 'Support desk']);
  });

  it('warns when the default role is edited, and saves the permissions ticked', async () => {
    renderUsers();
    const user = within(await screen.findByTestId('role-user'));
    expect(user.getByText(/Every new account gets this role/)).toBeInTheDocument();
    await userEvent.click(user.getByLabelText('See nodes whole'));
    await userEvent.click(user.getByRole('button', { name: 'Save' }));
    const call = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/roles/user') && o?.method === 'PATCH');
    expect(JSON.parse(call![1].body as string)).toEqual({ permissions: ['servers.create', 'nodes.view'] });
  });

  it('marks the default role on its line, and the warning moves with it', async () => {
    answer(ADMIN, {
      ...ROLES,
      defaultRole: 'support',
      roles: ROLES.roles.map((r) => ({ ...r, isDefault: r.slug === 'support' })),
    });
    renderUsers();
    const support = within(await screen.findByTestId('role-support'));
    expect(support.getByText('Default', { selector: '.badge' })).toBeInTheDocument();
    expect(support.getByText(/Every new account gets this role/)).toBeInTheDocument();
    expect(support.getByText(/Make another role the default before deleting/)).toBeInTheDocument();
    const user = within(screen.getByTestId('role-user'));
    expect(user.queryByText('Default', { selector: '.badge' })).not.toBeInTheDocument();
    expect(user.queryByText(/Every new account gets this role/)).not.toBeInTheDocument();
  });

  it('makes a role the default for new accounts, and only where the server allows it', async () => {
    answer(ADMIN, { ...ROLES, roles: ROLES.roles.map((r) => (r.slug === 'observer' ? { ...r, canMakeDefault: true } : r)) });
    renderUsers();
    const observer = within(await screen.findByTestId('role-observer'));
    await userEvent.click(observer.getByRole('button', { name: 'Make default' }));
    // Nothing happens before the confirmation, which says what it does.
    expect(fetchMock.mock.calls.some(([u, o]) => String(u).endsWith('/roles/default') && o?.method === 'PUT')).toBe(false);
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/Every account created from now on gets this role/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'Make default' }));
    const call = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/roles/default') && o?.method === 'PUT');
    expect(JSON.parse(call![1].body as string)).toEqual({ slug: 'observer' });

    expect(within(screen.getByTestId('role-support')).getByRole('button', { name: 'Make default' })).toBeDisabled();
    expect(within(screen.getByTestId('role-support')).getByRole('button', { name: /Why this cannot be the default/ })).toBeInTheDocument();
    // Not offered on the default itself, on Owner and Admin, or to someone who does not manage roles.
    expect(within(screen.getByTestId('role-user')).queryByRole('button', { name: 'Make default' })).not.toBeInTheDocument();
    expect(within(screen.getByTestId('role-owner')).queryByRole('button', { name: 'Make default' })).not.toBeInTheDocument();
  });

  it('hides the default action from someone who does not manage roles', async () => {
    const watcher = { ...ADMIN, platformRole: 'observer', permissions: ['accounts.view'], creatableRoles: undefined };
    answer(watcher);
    renderUsers();
    const support = within(await screen.findByTestId('role-support'));
    expect(support.queryByRole('button', { name: 'Make default' })).not.toBeInTheDocument();
  });

  it('starts the new-account form on the default role the server names', async () => {
    answer({ ...ADMIN, creatableRoles: ['owner', 'admin', 'observer', 'user', 'support'], defaultRole: 'support' });
    renderUsers();
    await screen.findByTestId('role-support');
    await userEvent.click(screen.getByRole('button', { name: 'New account' }));
    expect(screen.getByRole('button', { name: 'Support desk' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'User' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('greys out the permissions you do not hold, and what a role can never get', async () => {
    const helpdesk = { ...ADMIN, platformRole: 'support', permissions: ['accounts.view', 'roles.manage'] };
    answer(helpdesk, {
      ...ROLES,
      roles: ROLES.roles.map((r) => (r.slug === 'user' ? { ...r, forbidden: ['billing.admin'] } : r)),
    });
    renderUsers();
    const support = within(await screen.findByTestId('role-support'));
    expect(support.getByLabelText('See the accounts')).toBeEnabled();
    expect(support.getByLabelText('See nodes whole')).toBeDisabled();
    expect(within(screen.getByTestId('role-user')).getByLabelText('Billing administration')).toBeDisabled();
  });

  it('selects all the boxes it may tick, skipping greyed ones, and clears a group', async () => {
    answer(ADMIN, { ...ROLES, roles: ROLES.roles.map((r) => (r.slug === 'user' ? { ...r, forbidden: ['billing.admin'] } : r)) });
    renderUsers();
    const user = within(await screen.findByTestId('role-user'));
    await userEvent.click(user.getByRole('button', { name: 'Select all: every permission' }));
    expect(user.getByLabelText('See nodes whole')).toBeChecked();
    expect(user.getByLabelText('Billing administration')).not.toBeChecked();
    expect(user.getByRole('button', { name: 'Clear all: every permission' })).toBeInTheDocument();
    await userEvent.click(user.getByRole('button', { name: 'Clear all: Servers' }));
    expect(user.getByLabelText('Create servers of their own')).not.toBeChecked();
    // The Other group's only box can never be ticked here: no button for it.
    expect(user.queryByRole('button', { name: /: Other$/ })).not.toBeInTheDocument();
    await userEvent.click(user.getByRole('button', { name: 'Save' }));
    const call = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/roles/user') && o?.method === 'PATCH');
    expect(JSON.parse(call![1].body as string)).toEqual({ permissions: ['nodes.view', 'nodes.stats', 'accounts.view'] });
  });

  it('ticks what a permission adds to, and unticks what adds to one taken away', async () => {
    renderUsers();
    const user = within(await screen.findByTestId('role-user'));
    await userEvent.click(user.getByLabelText('Node stats'));
    expect(user.getByLabelText('See nodes whole')).toBeChecked();
    await userEvent.click(user.getByLabelText('See nodes whole'));
    expect(user.getByLabelText('Node stats')).not.toBeChecked();
  });

  it('creates a role from a name and the permissions ticked', async () => {
    renderUsers();
    await screen.findByTestId('role-support');
    await userEvent.click(screen.getByRole('button', { name: 'New role' }));
    const form = within(screen.getByRole('group', { name: 'New role' }));
    await userEvent.type(form.getByLabelText('Name'), 'Auditors');
    await userEvent.click(form.getByLabelText('See nodes whole'));
    await userEvent.click(form.getByRole('button', { name: 'Create role' }));
    const call = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/roles') && o?.method === 'POST');
    expect(JSON.parse(call![1].body as string)).toEqual({ name: 'Auditors', permissions: ['nodes.view'] });
  });

  it('offers the default role first for where a deleted role\'s accounts go', async () => {
    answer(ADMIN, { ...ROLES, defaultRole: 'observer', roles: ROLES.roles.map((r) => ({ ...r, isDefault: r.slug === 'observer' })) });
    renderUsers();
    const support = within(await screen.findByTestId('role-support'));
    expect(support.getByLabelText('Move its accounts to')).toHaveValue('observer');
  });

  it('deletes a role in use after picking where its accounts go — the default role unless changed', async () => {
    renderUsers();
    const support = within(await screen.findByTestId('role-support'));
    const picker = support.getByLabelText('Move its accounts to');
    expect(picker).toHaveValue('user');
    await userEvent.selectOptions(picker, 'observer');
    await userEvent.click(support.getByRole('button', { name: 'Delete' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/2 accounts move to Observer/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'Delete' }));
    const call = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/roles/support') && o?.method === 'DELETE');
    expect(JSON.parse(call![1].body as string)).toEqual({ replacement: 'observer' });
  });
});
