import { TOKEN_KEY, getToken } from './api';

// Session helpers around the stored JWT. The token itself is read/written via
// this module so the rest of the app never touches localStorage directly.

/**
 * When the token stops working, in milliseconds, read from its `exp` claim —
 * decoded only, never verified: the server decides whether a token is good, this
 * only lets the panel stop showing pages it already knows will fail. Null when
 * the token carries no readable expiry; it is then treated as current.
 */
export function tokenExpiresAt(token: string): number | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** A token is present and not past its expiry. An expired one is dropped here. */
export function isAuthenticated(now = Date.now()): boolean {
  const token = getToken();
  if (!token) return false;
  const expiresAt = tokenExpiresAt(token);
  if (expiresAt !== null && expiresAt <= now) {
    logout();
    return false;
  }
  return true;
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

export function logout(): void {
  localStorage.removeItem(TOKEN_KEY);
}

/**
 * Where the login page sends someone back to: only a path on this panel.
 * `//evil.example` and `/\evil.example` are protocol-relative to a browser, so
 * they are refused with anything that is not a plain absolute path.
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  if (next.startsWith('/login')) return '/';
  return next;
}

/** The login page's address for a session that ended while on `path`. */
export function expiredLoginPath(path: string): string {
  const next = safeNext(path);
  return `/login?expired=1${next === '/' ? '' : `&next=${encodeURIComponent(next)}`}`;
}

/**
 * The server said this sign-in is over (`code: 'session_expired'` on a 401):
 * forget the token and open the login page, which says why and returns here
 * after signing in. A full page load on purpose — every page's state belonged
 * to the session that just ended.
 */
export function endExpiredSession(): void {
  logout();
  const { pathname, search } = window.location;
  if (pathname === '/login') return;
  window.location.assign(expiredLoginPath(pathname + search));
}
