import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, login, register, requestPasswordReset } from '../api';
import { safeNext, setToken } from '../session';
import { useEdition } from '../edition';
import { IconHexagon } from '../components/Icons';
import { ThemeToggle } from '../components/ThemeToggle';

// Login screen — ported from the redesign (NexusInfra.dc.html): aurora backdrop
// (App-level), a card with a floaty brand, and a ripple on the primary button.
// Nothing follows the pointer (#449).
export function Login({ mode = 'sign-in' }: { mode?: 'sign-in' | 'register' }) {
  const registering = mode === 'register';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  // Only after the password has been accepted; see onSubmit (#229).
  const [needsCode, setNeedsCode] = useState(false);
  const [code, setCode] = useState('');
  const [keepSignedIn, setKeepSignedIn] = useState(false);
  // How many days this panel lets a browser skip the code; 0 = not offered. The
  // server says so when it asks for the code.
  const [rememberDays, setRememberDays] = useState(0);
  const [rememberDevice, setRememberDevice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  // Sent here because the session ran out (`RequireAuth`, or the API client on a
  // `session_expired` 401): say so, and go back to where they were afterwards.
  const [params] = useSearchParams();
  const expired = params.get('expired') === '1';
  const next = safeNext(params.get('next'));
  const { isHosted, passwordResetByEmail } = useEdition();
  // "Forgot your password?" (#344): a link by email where the installation can
  // send one, otherwise who to ask — never a dead end.
  const [forgot, setForgot] = useState(false);
  const [resetNote, setResetNote] = useState<string | null>(null);

  const onForgot = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setResetNote((await requestPasswordReset(email)).message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not ask for a reset link');
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { token } = registering ? await register(email, password) : await login(email, password, code || undefined, { keepSignedIn, rememberDevice });
      setToken(token);
      navigate(registering ? '/' : next, { replace: true });
    } catch (err) {
      // The server says a code is needed only once the password is right (#229),
      // so this is the moment to ask for one rather than showing the field to
      // everybody up front.
      if (err instanceof ApiError && err.body?.totpRequired === true) {
        setNeedsCode(true);
        setRememberDays(typeof err.body.rememberDays === 'number' ? err.body.rememberDays : 0);
        setError(code ? 'That code is not valid — try the next one your app shows' : null);
      } else {
        setError(err instanceof Error ? err.message : registering ? 'Could not create the account' : 'Login failed');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
      <div style={{ width: '100%', maxWidth: 392, animation: 'rise 520ms var(--ease-out) both' }}>
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 14 }}>
          <ThemeToggle />
        </div>

        <div className="card" style={{ overflow: 'hidden' }}>
          <div style={{ padding: '28px 26px' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 9,
                fontWeight: 700,
                color: 'var(--color-primary)',
                marginBottom: 18,
                fontSize: '1.05rem',
              }}
            >
              <span style={{ display: 'inline-flex', animation: 'floaty 4s ease-in-out infinite' }}>
                <IconHexagon size={22} />
              </span>
              NexusInfra
            </span>

            <h1 style={{ fontSize: '1.4rem' }}>{registering ? 'Create your account' : 'Sign in'}</h1>
            <p style={{ color: 'var(--color-text-muted)', margin: '4px 0 22px' }}>Server management panel</p>

            {expired && !registering && !error && (
              <p role="status" className="alert alert--warning" style={{ marginBottom: 'var(--space-4)' }}>
                Your session has expired — sign in again.
              </p>
            )}

            <form onSubmit={onSubmit}>
              <label className="field">
                <span className="field__label">Email</span>
                <input
                  className="input"
                  aria-label="Email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="username"
                />
              </label>

              <label className="field">
                <span className="field__label">Password</span>
                <span className="input-wrap">
                  <input
                    className="input"
                    aria-label="Password"
                    type={showPw ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete={registering ? 'new-password' : 'current-password'}
                  />
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm input-affix"
                    onClick={() => setShowPw((v) => !v)}
                    aria-label={showPw ? 'Hide password' : 'Show password'}
                  >
                    {showPw ? 'Hide' : 'Show'}
                  </button>
                </span>
              </label>

              {!registering && (
                <label className="check-line">
                  <input type="checkbox" checked={keepSignedIn} onChange={(e) => setKeepSignedIn(e.target.checked)} />
                  Keep me signed in for 7 days
                </label>
              )}

              {needsCode && !registering && (
                <label className="field" style={{ display: 'block' }}>
                  <span className="field__label">Two-factor code</span>
                  <input
                    className="input"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    autoFocus
                    autoComplete="one-time-code"
                    inputMode="text"
                    placeholder="123456 or a recovery code"
                    aria-label="Two-factor code"
                  />
                  <span className="field__hint">From your authenticator app — or one of the recovery codes you saved.</span>
                </label>
              )}

              {needsCode && !registering && rememberDays > 0 && (
                <label className="check-line">
                  <input type="checkbox" checked={rememberDevice} onChange={(e) => setRememberDevice(e.target.checked)} />
                  Remember this device for {rememberDays} {rememberDays === 1 ? 'day' : 'days'}
                </label>
              )}

              {error && (
                <p role="alert" className="alert alert--error" style={{ marginBottom: 'var(--space-4)' }}>
                  {error}
                </p>
              )}

              <button type="submit" className="btn btn--primary btn--block" data-ripple data-burst="primary" disabled={busy}>
                {busy && <span className="spinner" />}
                {busy ? (registering ? 'Creating account…' : 'Signing in…') : registering ? 'Create account' : 'Sign in'}
              </button>
            </form>

            {!registering && !forgot && (
              <p style={{ marginTop: 14, fontSize: '0.82rem' }}>
                <button type="button" className="link-button" onClick={() => { setForgot(true); setError(null); }}>
                  Forgot your password?
                </button>
              </p>
            )}

            {!registering && forgot && (
              <section aria-label="Reset your password" style={{ marginTop: 18, paddingTop: 16, borderTop: '1px solid var(--color-border)' }}>
                {passwordResetByEmail ? (
                  resetNote ? (
                    <p role="status" className="alert alert--success" style={{ fontSize: '0.86rem' }}>
                      {resetNote} Check your inbox — the link works once, for 30 minutes.
                    </p>
                  ) : (
                    <form onSubmit={onForgot}>
                      <p className="subtle" style={{ fontSize: '0.84rem', marginTop: 0 }}>
                        We'll email a link to choose a new password to the address above.
                      </p>
                      <button type="submit" className="btn btn--block" disabled={busy || !email.includes('@')}>
                        {busy ? 'Sending…' : 'Email me a reset link'}
                      </button>
                    </form>
                  )
                ) : (
                  <p className="subtle" style={{ fontSize: '0.84rem', margin: 0 }}>
                    This panel does not send email. Ask one of its administrators to reset your password — they can do it
                    from the Accounts page.
                  </p>
                )}
                <p style={{ marginTop: 10, fontSize: '0.82rem' }}>
                  <button type="button" className="link-button" onClick={() => { setForgot(false); setResetNote(null); }}>
                    Back to sign in
                  </button>
                </p>
              </section>
            )}

            {/* Only the hosted edition lets people sign themselves up; on a
                self-hosted panel an administrator creates the accounts. */}
            {isHosted && (
              <p className="subtle" style={{ marginTop: 16, fontSize: '0.82rem' }}>
                {registering ? (
                  <>
                    Already have an account? <Link to="/login">Sign in</Link>
                  </>
                ) : (
                  <>
                    No account yet? <Link to="/register">Create one</Link>
                  </>
                )}
              </p>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}
