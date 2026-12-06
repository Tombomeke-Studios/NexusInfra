import { useEffect } from 'react';
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { getToken } from '../api';
import { expiredLoginPath, isAuthenticated, logout, tokenExpiresAt } from '../session';

// Route guard: renders the nested routes only while a token is present and not
// past its expiry, otherwise redirects to the login page. A tab left open goes
// there by itself the moment its session runs out, rather than waiting for the
// next request to fail; a session ended on the server (signed out elsewhere) is
// caught by the API client on that next request.
export function RequireAuth() {
  const location = useLocation();
  const navigate = useNavigate();
  const here = location.pathname + location.search;
  const token = getToken();

  useEffect(() => {
    if (!token) return;
    const expiresAt = tokenExpiresAt(token);
    if (expiresAt === null) return;
    // setTimeout holds at most ~24.8 days; a session never lasts that long.
    const timer = window.setTimeout(() => {
      logout();
      navigate(expiredLoginPath(here), { replace: true });
    }, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [token, here, navigate]);

  if (isAuthenticated()) return <Outlet />;
  // A token that was there but ran out says so on the login page; no token at all
  // is simply not signed in.
  return <Navigate to={token ? expiredLoginPath(here) : '/login'} replace />;
}
