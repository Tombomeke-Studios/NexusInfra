import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from './routes';
import { setToken, logout } from './session';
import { markIntroSeen } from './prefs';
import { permissionsFor } from './test/permissions';

// Shell behaviour: unauthenticated users are bounced to /login; authenticated
// users see the nav and the routed page.
function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
    </MemoryRouter>
  );
}

describe('app shell', () => {
  // Routed pages fetch on mount; stub fetch so their async state updates settle.
  beforeEach(() => {
    logout();
    markIntroSeen(); // keep the first-run intro out of the shell assertions
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => [] } as Response));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('redirects unauthenticated users to the login page', () => {
    renderAt('/');
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('renders the nav shell when authenticated', () => {
    setToken('tok');
    renderAt('/');
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New Deployment' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Servers' })).toBeInTheDocument();
  });

  it('takes you to the Overview from the NexusInfra brand', async () => {
    setToken('tok');
    renderAt('/teams');
    const brand = screen.getByRole('link', { name: 'NexusInfra' });
    expect(brand).toHaveAttribute('href', '/');
    await userEvent.click(brand);
    expect(screen.getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
  });

  // #247: on a phone the nav folds behind a Menu button. jsdom applies no media
  // queries, so this covers the state and what it tells assistive technology.
  it('opens and closes the menu, and says which it is', async () => {
    setToken('tok');
    renderAt('/servers');
    const toggle = screen.getByRole('button', { name: 'Menu' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAttribute('aria-controls', 'app-menu');

    await userEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Close' })).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById('app-menu')).toHaveClass('is-open');

    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Menu' })).toHaveAttribute('aria-expanded', 'false');

    // Choosing a page closes it too.
    await userEvent.click(screen.getByRole('button', { name: 'Menu' }));
    await userEvent.click(screen.getByRole('link', { name: 'Teams' }));
    expect(screen.getByRole('button', { name: 'Menu' })).toHaveAttribute('aria-expanded', 'false');
  });

  // The phone menu is two lists: the pages, then the bar's own actions under a
  // divider. jsdom applies no CSS, so this covers the grouping the layout hangs
  // on; the alignment itself was checked in a real browser at phone size.
  it('keeps the account actions apart from the page links', async () => {
    setToken('tok');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: async () =>
            url.endsWith('/me')
              ? { id: 'u1', email: 'liam@example.com', displayName: 'LiamS', platformRole: 'user', createdAt: '' }
              : [],
        } as Response),
      ),
    );
    renderAt('/servers');

    const account = await screen.findByRole('link', { name: /LiamS/ });
    const group = account.closest('.appbar__account');
    expect(group).not.toBeNull();
    expect(account).toHaveTextContent('liam@example.com');
    for (const name of [/switch to (light|dark) theme/i, 'Open the intro tour', 'Sign out']) {
      expect(group).toContainElement(screen.getByRole('button', { name }));
    }
    expect(screen.getByRole('navigation', { name: 'Primary' })).not.toContainElement(account);
  });

  it('shows each link only to an account whose permissions allow it', async () => {
    const as = (platformRole: string) => {
      setToken('tok');
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation((url: string) =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: async () =>
              url.endsWith('/me') ? { id: 'u1', email: 'a@example.com', displayName: 'A', platformRole, permissions: permissionsFor(platformRole), createdAt: '' } : [],
          } as Response)
        )
      );
      return renderAt('/servers');
    };

    const observer = as('observer');
    expect(await screen.findByRole('link', { name: 'Accounts' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'System' })).toBeInTheDocument();
    // Sees everything, creates nothing.
    expect(screen.queryByRole('link', { name: 'New Deployment' })).not.toBeInTheDocument();
    observer.unmount();

    as('user');
    expect(await screen.findByRole('link', { name: 'New Deployment' })).toBeInTheDocument();
    await screen.findByRole('link', { name: /A/ });
    expect(screen.queryByRole('link', { name: 'Accounts' })).not.toBeInTheDocument();
  });

  it('routes to the servers page', () => {
    setToken('tok');
    renderAt('/servers');
    expect(screen.getByRole('heading', { name: 'Servers' })).toBeInTheDocument();
  });
});
