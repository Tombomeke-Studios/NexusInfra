import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RegistriesCard, testBadge } from './RegistriesCard';
import { ToastProvider } from './Toast';
import { DialogProvider } from './Dialog';

const LOGIN = {
  id: 'r1',
  label: 'GitHub',
  host: 'ghcr.io',
  username: 'bot',
  hasSecret: true,
  createdBy: 'Liam',
  updatedBy: null,
  lastTestedAt: '2026-12-08T10:00:00.000Z',
  lastTestResult: 'ok',
  lastTestMessage: 'the registry accepted the login',
  lastUsedAt: null,
};

function renderCard(list: unknown, answer: (url: string, init?: RequestInit) => { status?: number; body: unknown } = () => ({ body: {} })) {
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const isList = String(url).endsWith('/registries') && (!init?.method || init.method === 'GET');
    const { status = 200, body } = isList ? { body: list } : answer(String(url), init);
    return Promise.resolve({ ok: status < 300, status, json: async () => body } as Response);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(
    <ToastProvider>
      <DialogProvider>
        <RegistriesCard />
      </DialogProvider>
    </ToastProvider>
  );
  return fetchMock;
}

describe('RegistriesCard', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows one line per login, never a password, and tests one on demand', async () => {
    const fetchMock = renderCard({ available: true, problem: null, items: [LOGIN] }, () => ({ body: { credential: LOGIN, test: { result: 'ok', message: 'the registry accepted the login' } } }));
    const line = await screen.findByTestId('registry-ghcr.io');
    expect(within(line).getByText('GitHub')).toBeInTheDocument();
    expect(within(line).getByText('bot')).toBeInTheDocument();
    expect(within(line).getByText('Works')).toBeInTheDocument();
    await userEvent.click(within(line).getByRole('button', { name: 'Test' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, o]) => String(u).endsWith('/registries/r1/test') && o?.method === 'POST')).toBe(true));
  });

  it('adds a login behind a fold, sending the password once', async () => {
    const fetchMock = renderCard({ available: true, problem: null, items: [] }, () => ({ status: 201, body: { credential: LOGIN, test: { result: 'ok', message: 'ok' } } }));
    expect(await screen.findByText(/No logins yet/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Password or token')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Add login' }));
    await userEvent.type(screen.getByLabelText('Registry'), 'ghcr.io');
    await userEvent.type(screen.getByLabelText('Username'), 'bot');
    await userEvent.type(screen.getByLabelText('Password or token'), 'fake-token');
    await userEvent.click(screen.getByRole('button', { name: 'Test and save' }));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([u, o]) => String(u).endsWith('/registries') && o?.method === 'POST');
      expect(JSON.parse(String(post![1]!.body))).toEqual({ host: 'ghcr.io', username: 'bot', secret: 'fake-token' });
    });
  });

  it('shows the refusal when the registry clearly refuses the login', async () => {
    renderCard({ available: true, problem: null, items: [] }, () => ({ status: 400, body: { error: 'Not saved: the registry refused this username and password.' } }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add login' }));
    await userEvent.type(screen.getByLabelText('Registry'), 'ghcr.io');
    await userEvent.type(screen.getByLabelText('Username'), 'bot');
    await userEvent.type(screen.getByLabelText('Password or token'), 'wrong');
    await userEvent.click(screen.getByRole('button', { name: 'Test and save' }));
    expect(await screen.findByText(/Not saved: the registry refused/)).toBeInTheDocument();
  });

  it('names the servers that use a login before removing it', async () => {
    const fetchMock = renderCard({ available: true, problem: null, items: [{ ...LOGIN, servers: [{ deploymentId: 'd1', name: 'web' }] }] }, () => ({ status: 204, body: {} }));
    const line = await screen.findByTestId('registry-ghcr.io');
    expect(within(line).getByText(/1 server/)).toBeInTheDocument();
    await userEvent.click(within(line).getByRole('button', { name: 'Remove the login for ghcr.io' }));
    expect(await screen.findByText(/1 server pulls with it: web\. They keep running/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, o]) => String(u).endsWith('/registries/r1') && o?.method === 'DELETE')).toBe(true));
  });

  it('says why nothing can be added without SECRETS_KEY', async () => {
    renderCard({ available: false, problem: 'SECRETS_KEY is not set, so the panel cannot store registry logins.', items: [] });
    expect(await screen.findByText(/SECRETS_KEY is not set/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add login' })).not.toBeInTheDocument();
  });

  it('shows nothing on a panel that does not offer registry logins', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) } as Response));
    const { container } = render(<RegistriesCard />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});

describe('testBadge', () => {
  it('says what the last test found, and never claims an untested login works', () => {
    expect(testBadge({ lastTestResult: null, lastTestMessage: null, lastTestedAt: null }).label).toBe('Not tested');
    expect(testBadge({ lastTestResult: 'unauthorized', lastTestMessage: 'refused', lastTestedAt: null })).toMatchObject({ label: 'Refused', title: 'refused' });
    expect(testBadge({ lastTestResult: 'unreachable', lastTestMessage: 'could not reach', lastTestedAt: null }).label).toBe('Not reached');
  });
});
