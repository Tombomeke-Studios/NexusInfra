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
