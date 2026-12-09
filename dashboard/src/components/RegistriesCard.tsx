import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { addRegistry, ApiError, listRegistries, removeRegistry, testRegistry, type RegistryList, type RegistryLogin } from '../api';
import { useToast } from './Toast';
import { useDialog } from './Dialog';
import { InfoHint } from './InfoHint';
import { formatRelative } from '../format';

// The panel's private registry logins (System page, `registries.manage`): one
// line per login — host, label, user, the last test, Test, Remove — and the
// add form behind a fold. The password or token goes one way: the API never
// sends it back. Community only; the API answers 404 on a hosted panel, and the
// card then shows nothing.

const message = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

const TEST_BADGE: Record<string, { label: string; className: string }> = {
  ok: { label: 'Works', className: 'badge--success' },
  unauthorized: { label: 'Refused', className: 'badge--danger' },
  unreachable: { label: 'Not reached', className: 'badge--warning' },
};

/** What the line's badge says about the last test, and the details behind it. */
export function testBadge(login: Pick<RegistryLogin, 'lastTestResult' | 'lastTestMessage' | 'lastTestedAt'>): { label: string; className: string; title: string } {
  const known = login.lastTestResult ? TEST_BADGE[login.lastTestResult] : undefined;
  if (!known) return { label: 'Not tested', className: '', title: 'Not tested yet' };
  return { ...known, title: `${login.lastTestMessage ?? known.label}${login.lastTestedAt ? ` (${new Date(login.lastTestedAt).toLocaleString()})` : ''}` };
}

export function RegistriesCard() {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [list, setList] = useState<RegistryList | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await listRegistries());
      setError(null);
    } catch (e) {
      // Hosted, or an older orchestrator: there is nothing to manage here.
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) setHidden(true);
      else setError(message(e, 'Could not load the registry logins'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (hidden) return null;

  const onTest = async (login: RegistryLogin) => {
    setBusy(login.id);
    try {
      const { test } = await testRegistry(login.id);
      toast(`${login.label}: ${test.message}`, test.result === 'ok' ? 'success' : 'error', 'Registries');
      await load();
    } catch (e) {
      toast(message(e, 'Could not test the login'), 'error', 'Registries');
    } finally {
      setBusy(null);
    }
  };

  const onRemove = async (login: RegistryLogin) => {
    const users = login.servers ?? [];
    const ok = await confirm({
      title: `Remove the login for ${login.host}?`,
      message: users.length
        ? `${users.length === 1 ? '1 server pulls' : `${users.length} servers pull`} with it: ${users.map((u) => u.name).join(', ')}. They keep running, but the login is taken off them, so their next pull from ${login.host} is without a login.`
        : 'No server pulls with it.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    setBusy(login.id);
    try {
      await removeRegistry(login.id);
      toast(`The login for ${login.host} is removed`, 'success', 'Registries');
      await load();
    } catch (e) {
      toast(message(e, 'Could not remove the login'), 'error', 'Registries');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="card" style={{ padding: '18px 22px', marginBottom: 22 }} aria-labelledby="registries-title">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <h2 id="registries-title" style={{ fontSize: '1rem', margin: 0, flex: 1 }}>
          Registries
          <InfoHint
            label="Registries help"
            text="Logins for private container registries (GHCR, GitLab, Harbor, a registry on your LAN). A server whose image lives there pulls it with the login attached to it. The password or token is stored encrypted and never shown again."
          />
        </h2>
        {list?.available && !adding && (
          <button className="btn btn--ghost btn--sm" onClick={() => setAdding(true)}>
            Add login
          </button>
        )}
      </div>

      {error && <p role="alert" className="alert alert--error" style={{ marginTop: 10 }}>{error}</p>}
      {list && !list.available && (
        <p role="status" className="alert alert--warning" style={{ marginTop: 10 }}>
          {list.problem ?? 'Registry logins are off.'}
        </p>
      )}
      {adding && <AddLogin onDone={() => setAdding(false)} onAdded={load} />}

      {list && list.items.length === 0 && list.available && !adding && (
        <p className="subtle" style={{ margin: '8px 0 0', fontSize: '.86rem' }}>No logins yet. Public images need none.</p>
      )}
      {list && list.items.length > 0 && (
        <div style={{ marginTop: 8 }}>
          {list.items.map((login) => {
            const badge = testBadge(login);
            return (
              <div key={login.id} className="domain-group" data-testid={`registry-${login.host}`}>
                <div className="domain-group__head account-line account-line--plain" style={{ paddingLeft: 0 }}>
                  <span className="account-line__who">
                    <span className="mono domain-group__name">{login.host}</span>
                    <span title={`Added by ${login.createdBy ?? '—'}${login.updatedBy ? `, changed by ${login.updatedBy}` : ''}`}>{login.label}</span>
                    <span className="subtle account-line__email">{login.username}</span>
                  </span>
                  <span className="account-line__meta">
                    <span className={`badge ${badge.className}`} title={badge.title}>{badge.label}</span>
                    <span className="subtle domain-group__count" title={login.lastUsedAt ? `Last pulled with ${new Date(login.lastUsedAt).toLocaleString()}` : 'Not used yet'}>
                      {login.servers?.length ? `${login.servers.length} server${login.servers.length === 1 ? '' : 's'} · ` : ''}
                      {login.lastUsedAt ? `used ${formatRelative(login.lastUsedAt)}` : 'unused'}
                    </span>
                    <button className="btn btn--ghost btn--sm" disabled={busy !== null || !list.available} onClick={() => void onTest(login)}>
                      {busy === login.id ? '…' : 'Test'}
                    </button>
                    <button className="btn btn--ghost btn--sm btn--danger" disabled={busy !== null} onClick={() => void onRemove(login)} aria-label={`Remove the login for ${login.host}`}>
                      Remove
                    </button>
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function AddLogin({ onDone, onAdded }: { onDone: () => void; onAdded: () => Promise<void> }) {
  const { toast } = useToast();
  const [host, setHost] = useState('');
  const [username, setUsername] = useState('');
  const [secret, setSecret] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { credential, test } = await addRegistry({ host: host.trim(), username: username.trim(), secret, label: label.trim() || undefined });
      toast(
        test.result === 'ok' ? `The login for ${credential.host} works and is saved` : `Saved, but not checked: ${test.message}`,
        test.result === 'ok' ? 'success' : 'error',
        'Registries'
      );
      setSecret('');
      await onAdded();
      onDone();
    } catch (err) {
      setError(message(err, 'Could not add the login'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={onSubmit} style={{ margin: '12px 0 4px' }} aria-label="Add a registry login">
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input className="input" style={{ flex: '2 1 180px' }} aria-label="Registry" placeholder="Registry, e.g. ghcr.io" value={host} onChange={(e) => setHost(e.target.value)} required />
        <input className="input" style={{ flex: '1 1 130px' }} aria-label="Username" placeholder="Username" autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} required />
        <input className="input" style={{ flex: '2 1 180px' }} aria-label="Password or token" placeholder="Password or token" type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} required />
        <input className="input" style={{ flex: '1 1 120px' }} aria-label="Label (optional)" placeholder="Label (optional)" value={label} onChange={(e) => setLabel(e.target.value)} />
      </div>
      {error && <p role="alert" className="alert alert--error" style={{ margin: '8px 0 0' }}>{error}</p>}
      {/* Wraps: on a phone the hint goes under the buttons instead of squeezing them. */}
      <div style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn btn--primary btn--sm" style={{ flex: 'none' }} type="submit" disabled={busy}>
          {busy ? 'Testing…' : 'Test and save'}
        </button>
        <button className="btn btn--ghost btn--sm" style={{ flex: 'none' }} type="button" onClick={onDone} disabled={busy}>
          Cancel
        </button>
        <span className="subtle" style={{ fontSize: '.8rem', flex: '1 1 220px' }}>Tested against the registry first; a refused login is not saved.</span>
      </div>
    </form>
  );
}
