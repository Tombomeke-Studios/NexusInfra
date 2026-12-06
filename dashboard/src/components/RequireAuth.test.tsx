import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { RequireAuth } from './RequireAuth';
import { TOKEN_KEY, getToken } from '../api';
import { fakeJwt } from '../test/fakeJwt';

function LoginProbe() {
  const { search } = useLocation();
  return <div>Login page {search}</div>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<LoginProbe />} />
        <Route element={<RequireAuth />}>
          <Route path="/servers" element={<div>Servers page</div>} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

describe('RequireAuth', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.useRealTimers());

  it('sends someone without a token to the login page, with no expiry note', () => {
    renderAt('/servers');
    expect(screen.getByText('Login page')).toBeInTheDocument();
  });

  it('sends an expired session to the login page, saying so and where to return', () => {
    localStorage.setItem(TOKEN_KEY, fakeJwt({ exp: Math.floor(Date.now() / 1000) - 10 }));
    renderAt('/servers');
    expect(screen.getByText('Login page ?expired=1&next=%2Fservers')).toBeInTheDocument();
    expect(getToken()).toBeNull();
  });

  it('moves an open page to the login page the moment the session runs out', () => {
    vi.useFakeTimers();
    localStorage.setItem(TOKEN_KEY, fakeJwt({ exp: Math.floor(Date.now() / 1000) + 30 }));
    renderAt('/servers');
    expect(screen.getByText('Servers page')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(31_000);
    });
    expect(screen.getByText('Login page ?expired=1&next=%2Fservers')).toBeInTheDocument();
    expect(getToken()).toBeNull();
  });
});
