import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Teams, teamNameProblem } from './Teams';
import { ToastProvider } from '../components/Toast';
import { DialogProvider } from '../components/Dialog';

// The Teams page is driven against a mocked fetch keyed by path, so the tests
// exercise the real component against realistic responses.

const ME = { id: 'user-lead', email: 'lead@example.com', displayName: 'Lead', platformRole: 'user', createdAt: '' };
const TEAM = { id: 'team-1', name: 'Platform', ownerId: ME.id, createdAt: '', memberCount: 1, serverCount: 1, yourRole: 'owner' };
const OTHER_TEAM = { id: 'team-2', name: 'Games', ownerId: ME.id, createdAt: '', memberCount: 0, serverCount: 0, yourRole: 'owner' };
const MEMBER = { id: 'm1', teamId: TEAM.id, userId: 'user-member', email: 'member@example.com', displayName: 'Member', role: 'operator', createdAt: '' };
const TEAM_SERVER = { id: 'dep-1', name: 'web', status: 'running', ownerId: ME.id };
const DETAIL = { ...TEAM, members: [MEMBER], servers: [TEAM_SERVER] };

/** A server as the deployment list returns it — only `role`, `teamId` and `name` matter here. */
const deployment = (id: string, name: string, teamId: string | null, role = 'owner') => ({ id, name, teamId, role, status: 'stopped' });

function renderTeams() {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <DialogProvider>
          <Teams />
        </DialogProvider>
      </ToastProvider>
    </MemoryRouter>
  );
}

describe('Teams', () => {
  const fetchMock = vi.fn();

  /**
   * Answer by path, so the component's real call sequence is exercised. The
   * longest matching key wins, so '/teams/team-1' is not answered as '/teams'.
   */
  function routes(handlers: Record<string, unknown>, meId = ME.id) {
    fetchMock.mockImplementation((url: string) => {
      const path = String(url);
      const key = Object.keys(handlers)
        .filter((k) => path.includes(k))
        .sort((a, b) => b.length - a.length)[0];
      const fallback = path.includes('/deployments') ? { items: [], total: 0, limit: 200, offset: 0 } : path.includes('/me') ? { ...ME, id: meId } : {};
      const body = key ? handlers[key] : fallback;
      return Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
    });
  }

  const page = (items: unknown[]) => ({ items, total: items.length, limit: 200, offset: 0 });
  /** The requests sent with a given method to a path containing `part`. */
  const sent = (method: string, part: string) =>
    fetchMock.mock.calls.filter(([url, init]) => String(url).includes(part) && (init as RequestInit | undefined)?.method === method);

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('invites people to join and lists them with their role', async () => {
    routes({ '/teams/team-1': DETAIL, '/teams': [TEAM] });
    renderTeams();

    expect(await screen.findByText('Member')).toBeInTheDocument();
    expect(screen.getByText(/Start, stop, restart/)).toBeInTheDocument();
  });

  it('prompts to create a team when there are none', async () => {
    routes({ '/teams': [] });
    renderTeams();

    expect(await screen.findByText(/No teams yet/)).toBeInTheDocument();
  });

  it('creates a team from the form', async () => {
    routes({ '/teams': [] });
    renderTeams();
    await screen.findByText(/No teams yet/);

    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      const answer = (body: unknown, status = 200) => Promise.resolve({ ok: true, status, json: async () => body } as Response);
      if (path.endsWith('/teams') && init?.method === 'POST') return answer(TEAM, 201);
      if (path.includes('/teams/team-1')) return answer({ ...TEAM, members: [], servers: [] });
      if (path.includes('/teams')) return answer([TEAM]);
      if (path.includes('/deployments')) return answer(page([]));
      return answer(ME);
    });

    await userEvent.type(screen.getByLabelText('New team name'), 'Platform');
    await userEvent.click(screen.getByRole('button', { name: 'Create team' }));

    await waitFor(() => expect(screen.getByText('You own this team')).toBeInTheDocument());
  });

  it('will not create a team whose name is too long, and says why', async () => {
    routes({ '/teams': [] });
    renderTeams();
    await screen.findByText(/No teams yet/);

    await userEvent.type(screen.getByLabelText('New team name'), 'x'.repeat(65));
    expect(screen.getByRole('alert')).toHaveTextContent('At most 64 characters');
    expect(screen.getByRole('button', { name: 'Create team' })).toBeDisabled();
  });

  describe('the list of teams', () => {
    it('shows each team with its members, servers and your role', async () => {
      const asMember = { ...OTHER_TEAM, memberCount: 3, serverCount: 2, yourRole: 'viewer' };
      routes({ '/teams/team-1': DETAIL, '/teams': [TEAM, asMember] });
      renderTeams();

      const list = await screen.findByRole('list', { name: 'Your teams' });
      const [first, second] = within(list).getAllByRole('button');
      expect(first).toHaveTextContent(/Platform.*1 member · 1 server.*Owner/);
      expect(second).toHaveTextContent(/Games.*3 members · 2 servers.*Viewer/);
    });

    it('marks the team that is open', async () => {
      routes({ '/teams/team-1': DETAIL, '/teams': [TEAM, OTHER_TEAM] });
      renderTeams();

      await screen.findByRole('heading', { name: 'Platform' });
      expect(screen.getByRole('button', { name: /^Platform/ })).toHaveAttribute('aria-current', 'true');
      expect(screen.getByRole('button', { name: /^Games/ })).not.toHaveAttribute('aria-current');
    });
  });

  describe('renaming', () => {
    it('lets the owner rename the team, starting from its current name', async () => {
      routes({ '/teams/team-1': DETAIL, '/teams': [TEAM] });
      renderTeams();

      await userEvent.click(await screen.findByRole('button', { name: 'Rename' }));
      const field = await screen.findByLabelText('Team name');
      expect(field).toHaveValue('Platform');
      await userEvent.clear(field);
      await userEvent.type(field, 'Platform Ops');
      await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Rename' }));

      await waitFor(() => expect(sent('PATCH', '/teams/team-1')).toHaveLength(1));
      expect(JSON.parse(String((sent('PATCH', '/teams/team-1')[0][1] as RequestInit).body))).toEqual({ name: 'Platform Ops' });
    });

    it('is not offered to a member', async () => {
      routes({ '/teams/team-1': DETAIL, '/teams': [TEAM] }, 'user-member');
      renderTeams();

      await screen.findByText('You are a member', { exact: false });
      expect(screen.queryByRole('button', { name: 'Rename' })).not.toBeInTheDocument();
    });
  });

  describe('servers', () => {
    it('lists the team’s servers, each linking to its page', async () => {
      routes({ '/teams/team-1': DETAIL, '/teams': [TEAM] });
      renderTeams();

      const link = await screen.findByRole('link', { name: 'web' });
      expect(link).toHaveAttribute('href', '/servers/dep-1');
      expect(screen.getByText('running')).toBeInTheDocument();
    });

    it('lets the server’s owner stop sharing it, after confirming', async () => {
      routes({ '/teams/team-1': DETAIL, '/teams': [TEAM] });
      renderTeams();

      await userEvent.click(await screen.findByRole('button', { name: 'Stop sharing web with this team' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Stop sharing' }));

      await waitFor(() => expect(sent('PATCH', '/deployments/dep-1/team')).toHaveLength(1));
      expect(JSON.parse(String((sent('PATCH', '/deployments/dep-1/team')[0][1] as RequestInit).body))).toEqual({ teamId: null });
    });

    it('does not offer to remove a server someone else owns', async () => {
      // The API asks for ownership of the server to detach it.
      const theirs = { ...TEAM_SERVER, ownerId: 'user-someone-else' };
      routes({ '/teams/team-1': { ...DETAIL, servers: [theirs] }, '/teams': [TEAM] }, 'user-member');
      renderTeams();

      await screen.findByRole('link', { name: 'web' });
      expect(screen.queryByRole('button', { name: /Stop sharing web/ })).not.toBeInTheDocument();
    });

    it('adds a server you own to the team', async () => {
      routes({
        '/teams/team-1': DETAIL,
        '/teams': [TEAM],
        '/deployments': page([deployment('dep-2', 'minecraft', null), deployment('dep-3', 'shared-with-me', null, 'operator')]),
      });
      renderTeams();

      const select = await screen.findByLabelText('Server to add');
      // Only servers the caller owns are offered — the API would refuse the rest.
      expect(within(select).queryByRole('option', { name: /shared-with-me/ })).not.toBeInTheDocument();
      await userEvent.selectOptions(select, 'dep-2');
      await userEvent.click(screen.getByRole('button', { name: 'Add server' }));

      await waitFor(() => expect(sent('PATCH', '/deployments/dep-2/team')).toHaveLength(1));
      expect(JSON.parse(String((sent('PATCH', '/deployments/dep-2/team')[0][1] as RequestInit).body))).toEqual({ teamId: 'team-1' });
    });

    it('asks before moving a server out of another team', async () => {
      routes({
        '/teams/team-1': DETAIL,
        '/teams': [TEAM, OTHER_TEAM],
        '/deployments': page([deployment('dep-2', 'minecraft', 'team-2')]),
      });
      renderTeams();

      const select = await screen.findByLabelText('Server to add');
      expect(within(select).getByRole('option', { name: 'minecraft — now in Games' })).toBeInTheDocument();
      await userEvent.selectOptions(select, 'dep-2');
      await userEvent.click(screen.getByRole('button', { name: 'Add server' }));

      expect(await screen.findByRole('heading', { name: 'Move minecraft to Platform?' })).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(sent('PATCH', '/deployments/dep-2/team')).toHaveLength(0);
    });

    it('does not offer a server that is already in this team', async () => {
      routes({ '/teams/team-1': DETAIL, '/teams': [TEAM], '/deployments': page([deployment('dep-1', 'web', 'team-1')]) });
      renderTeams();

      await screen.findByRole('link', { name: 'web' });
      expect(screen.queryByLabelText('Server to add')).not.toBeInTheDocument();
    });
  });

  it('offers membership controls to the team owner', async () => {
    routes({ '/teams/team-1': DETAIL, '/teams': [TEAM] });
    renderTeams();

    expect(await screen.findByRole('button', { name: 'Add member' })).toBeInTheDocument();
    expect(screen.getByLabelText('Role for Member')).toBeInTheDocument();
  });

  it('keeps Delete team in a separate danger zone, not beside the name', async () => {
    routes({ '/teams/team-1': DETAIL, '/teams': [TEAM] });
    renderTeams();

    const zone = await screen.findByRole('region', { name: 'Danger zone' });
    expect(within(zone).getByRole('button', { name: 'Delete team' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Delete team' })).toHaveLength(1);
  });

  it('hides membership controls from a member who does not own the team', async () => {
    // The API enforces this as well — hiding the controls only avoids offering
    // an action that would be refused.
    routes({ '/teams/team-1': DETAIL, '/teams': [TEAM] }, 'user-member');
    renderTeams();

    expect(await screen.findByText('You are a member', { exact: false })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add member' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete team' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Role for Member')).not.toBeInTheDocument();
  });

  it('lets a member leave from the danger zone, but not remove anyone else', async () => {
    const other = { ...MEMBER, id: 'm2', userId: 'user-other', displayName: 'Other', email: 'other@example.com' };
    routes({ '/teams/team-1': { ...DETAIL, members: [MEMBER, other] }, '/teams': [TEAM] }, 'user-member');
    renderTeams();

    const zone = await screen.findByRole('region', { name: 'Danger zone' });
    await userEvent.click(within(zone).getByRole('button', { name: 'Leave team' }));
    expect(await screen.findByRole('heading', { name: 'Leave Platform?' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Other' })).not.toBeInTheDocument();
  });
});

describe('teamNameProblem', () => {
  it('accepts a name and ignores surrounding spaces', () => {
    expect(teamNameProblem('  Platform  ')).toBeNull();
  });

  it('requires a name', () => {
    expect(teamNameProblem('   ')).toBe('A name is required');
  });

  it('caps the length in characters, as the API does', () => {
    expect(teamNameProblem('🚀'.repeat(64))).toBeNull();
    expect(teamNameProblem('🚀'.repeat(65))).toBe('At most 64 characters');
  });
});
