import { describe, it, expect, beforeEach } from 'vitest';
import { TOKEN_KEY, getToken } from './api';
import { fakeJwt } from './test/fakeJwt';
import { expiredLoginPath, isAuthenticated, safeNext, tokenExpiresAt } from './session';

describe('session', () => {
  beforeEach(() => localStorage.clear());

  it('reads when a token expires, and nothing from a token it cannot read', () => {
    expect(tokenExpiresAt(fakeJwt({ sub: 'u', exp: 1_700_000_000 }))).toBe(1_700_000_000_000);
    expect(tokenExpiresAt(fakeJwt({ sub: 'u' }))).toBeNull();
    expect(tokenExpiresAt('tok-xyz')).toBeNull();
    expect(tokenExpiresAt('a.%%%.c')).toBeNull();
  });

  it('counts an expired token as signed out, and forgets it', () => {
    const now = 1_700_000_000_000;
    localStorage.setItem(TOKEN_KEY, fakeJwt({ exp: now / 1000 + 60 }));
    expect(isAuthenticated(now)).toBe(true);
    expect(isAuthenticated(now + 61_000)).toBe(false);
    expect(getToken()).toBeNull();
  });

  it('keeps a token whose expiry it cannot read — the server decides', () => {
    localStorage.setItem(TOKEN_KEY, 'tok-xyz');
    expect(isAuthenticated()).toBe(true);
  });

  it('only ever returns to a path on this panel', () => {
    expect(safeNext('/servers/abc?tab=files')).toBe('/servers/abc?tab=files');
    expect(safeNext(null)).toBe('/');
    expect(safeNext('https://evil.example')).toBe('/');
    expect(safeNext('//evil.example')).toBe('/');
    expect(safeNext('/\\evil.example')).toBe('/');
    expect(safeNext('/login?next=/x')).toBe('/');
  });

  it('builds the login address for an expired session', () => {
    expect(expiredLoginPath('/')).toBe('/login?expired=1');
    expect(expiredLoginPath('/proxy')).toBe('/login?expired=1&next=%2Fproxy');
  });
});
