import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  listUsers,
  listRoles,
  createUser,
  deleteUser,
  getCurrentUser,
  resetUserPassword,
  updateUser,
  ApiError,
  type AccountRow,
  type CurrentUser,
  type PlatformRole,
  type PlatformRoleInfo,
  type RolesAnswer,
} from '../api';
import { useToast } from '../components/Toast';
import { useDialog } from '../components/Dialog';
import { InfoHint } from '../components/InfoHint';
import { DangerAction, DangerZone } from '../components/DangerZone';
import { formatRelative } from '../format';
import { Loading } from '../components/Loading';
import { hasPermission } from '../platformAccess';
import { PlatformRoles } from '../components/PlatformRoles';
import { canOwnServers, permissionCount, roleName, startingChoice } from '../rolesView';

// Accounts (#222) — who can sign in, and what an administrator may do to each.
//
// One line per account, its changes folded behind it. What may be done to an
// account is the orchestrator's rank rules, answered per row (`allowed`,
// `assignableRoles`): an owner's account is touched only by that owner, an
// admin's only by an owner. The page offers what those say and nothing more —
// cosmetic, since the API answers 403 regardless.

const ROLE_HELP: Record<string, string> = {
  user: 'Can deploy and manage their own servers, and anything shared with them.',
  observer: 'Sees every server, node and account, and changes nothing — no files, console or secret values, and no servers of their own.',
  admin: 'Everything a user can, plus managing nodes and the accounts of users and observers.',
  owner: 'Full control of the installation, including administrators. There may be several; owners cannot change each other.',
};

const ROLE_ORDER: PlatformRole[] = ['user', 'observer', 'admin', 'owner'];

/**
 * `slugs` in the order the panel offers them — the built-ins least to most,
 * then the custom roles as the role list has them.
 */
function orderRoles(slugs: readonly string[], roles: readonly PlatformRoleInfo[] | null): string[] {
  const custom = (roles ?? []).map((r) => r.slug).filter((s) => !ROLE_ORDER.includes(s));
  const rest = slugs.filter((s) => !ROLE_ORDER.includes(s) && !custom.includes(s));
  return [...ROLE_ORDER, ...custom, ...rest].filter((s) => slugs.includes(s));
}

/**
 * What a role means. Owner and admin never change, so their words hold; any
 * other role's permissions can be edited, so it says how much it holds and
 * the Roles list below says what.
 */
function roleHelp(slug: string, roles: readonly PlatformRoleInfo[] | null): string {
  const role = roles?.find((r) => r.slug === slug);
  if (!role) return ROLE_HELP[slug] ?? 'A role that no longer exists holds nothing.';
  if (role.locked) return ROLE_HELP[slug] ?? permissionCount(role);
  return `${role.name}: ${permissionCount(role).toLowerCase()} — see Roles below.`;
}

const message = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

export function Users() {
  const [users, setUsers] = useState<AccountRow[] | null>(null);
  const [me, setMe] = useState<CurrentUser | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // The role list (`GET /roles`): names for the badges and pickers, and the Roles section.
  const [roleAnswer, setRoleAnswer] = useState<RolesAnswer | null>(null);

  const load = useCallback(async () => {
    const roles = listRoles().then(
      (answer) => setRoleAnswer(answer && Array.isArray(answer.roles) ? answer : null),
      () => setRoleAnswer(null)
    );
    try {
      setUsers(await listUsers());
      setLoadError(null);
    } catch (e) {
      setLoadError(
        e instanceof ApiError && e.status === 403 ? 'Only platform administrators can manage accounts.' : message(e, 'Could not load accounts')
      );
      setUsers([]);
    }
    await roles;
  }, []);

  useEffect(() => {
    void load();
    void getCurrentUser().then(setMe).catch(() => undefined);
  }, [load]);

  const manages = hasPermission(me, 'accounts.manage');
  const roles = roleAnswer?.roles ?? null;
  // A change to a role can change what the caller may do, too.
  const reloadAll = useCallback(async () => {
    await load();
    await getCurrentUser().then(setMe).catch(() => undefined);
  }, [load]);

  return (
    <div className="page page--medium">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap', marginBottom: 6 }}>
        <h1 style={{ fontSize: '1.4rem', margin: 0, flex: 1 }}>Accounts</h1>
        {manages && !creating && (
          <button className="btn btn--primary btn--sm" data-ripple onClick={() => setCreating(true)}>
            New account
          </button>
        )}
      </div>
      <p className="subtle" style={{ marginBottom: 20, fontSize: '.88rem' }}>
        Everyone who can sign in to this panel. In the community edition this is the only way in.
      </p>

      {loadError && <p role="alert" className="alert alert--error" style={{ marginBottom: 16 }}>{loadError}</p>}

      {manages && creating && (
        <CreateAccount
          roles={me?.creatableRoles ?? []}
          defaultRole={me?.defaultRole}
          roleList={roles}
          onDone={() => setCreating(false)}
          onCreated={load}
        />
      )}

      <div className="card" style={{ padding: '4px 18px' }}>
        {users === null ? (
          <Loading />
        ) : users.length === 0 ? (
          <div className="empty">No accounts to show.</div>
        ) : (
          users.map((u) => <AccountLine key={u.id} account={u} me={me} others={users} roles={roles} onChanged={load} />)
        )}
      </div>

      {roleAnswer && <PlatformRoles answer={roleAnswer} mine={me?.permissions ?? []} onChanged={reloadAll} />}
    </div>
  );
}

/** The new-account form, opened from the page's button. */
function CreateAccount({
  roles,
  defaultRole,
  roleList,
  onDone,
  onCreated,
}: {
  roles: PlatformRole[];
  /** The role new accounts get (`/me`): the form starts on it when the caller may give it. */
  defaultRole: PlatformRole | undefined;
  roleList: PlatformRoleInfo[] | null;
  onDone: () => void;
  onCreated: () => Promise<void>;
}) {
  const { toast } = useToast();
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [platformRole, setPlatformRole] = useState<PlatformRole>(() => startingChoice(orderRoles(roles, roleList), defaultRole));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      // No role to pick (an older orchestrator): the server gives its default.
      const created = await createUser({ email: email.trim(), password, displayName: displayName.trim() || undefined, platformRole: platformRole || undefined });
      toast(`${created.email} can now sign in`, 'success', 'Accounts');
      await onCreated();
      onDone();
    } catch (err) {
      setError(message(err, 'Could not create the account'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ padding: 20, marginBottom: 18 }}>
      <strong style={{ display: 'block', fontSize: '.95rem', marginBottom: 14 }}>
        New account
        <InfoHint text="The person signs in with this email and password. Tell them to change the password from their Account page once they are in — you will have seen it." label="New account help" />
      </strong>
      <form onSubmit={onSubmit}>
        <div className="field">
          <label className="field__label" htmlFor="new-email">Email</label>
          <input id="new-email" className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="teammate@example.com" required />
        </div>
        <div className="field">
          <label className="field__label" htmlFor="new-name">Display name <span className="subtle" style={{ fontWeight: 400 }}>(optional)</span></label>
          <input id="new-name" className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Ada" />
        </div>
        <div className="field">
          <label className="field__label" htmlFor="new-pass">Initial password</label>
          <input id="new-pass" className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} />
        </div>
        {roles.length > 1 && (
          <div className="field">
            <span className="field__label">
              Platform role
              <InfoHint text={roleHelp(platformRole, roleList)} label="Platform role help" />
            </span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {orderRoles(roles, roleList).map((r) => (
                <button
                  key={r}
                  type="button"
                  data-ripple
                  onClick={() => setPlatformRole(r)}
                  className={`opt${platformRole === r ? ' is-active' : ''}`}
                  style={{ textTransform: 'capitalize' }}
                  aria-pressed={platformRole === r}
                >
                  {roleName(roleList, r)}
                </button>
              ))}
            </div>
          </div>
        )}

        {error && <p role="alert" className="alert alert--error" style={{ marginBottom: 14 }}>{error}</p>}

        <div style={{ display: 'flex', gap: 8 }}>
          <button type="submit" className="btn btn--primary" data-ripple data-burst="success" disabled={busy}>
            {busy && <span className="spinner" />}
            {busy ? 'Creating…' : 'Create account'}
          </button>
          <button type="button" className="btn btn--secondary" data-ripple onClick={onDone} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}

/** One account: a scannable line, and — for what the caller may change — its settings folded behind it. */
function AccountLine({
  account,
  me,
  others,
  roles,
  onChanged,
}: {
  account: AccountRow;
  me: CurrentUser | null;
  others: AccountRow[];
  roles: PlatformRoleInfo[] | null;
  onChanged: () => Promise<void>;
}) {
  const allowed = account.allowed ?? [];
  const you = account.id === me?.id;

  const line = (
    <>
      <span className="account-line__who">
        <span className="domain-group__name">
          {account.displayName}
          {you && <span className="subtle" style={{ fontWeight: 400, fontSize: '.8rem' }}> — you</span>}
        </span>
        <span className="mono subtle account-line__email">{account.email}</span>
      </span>
      <span className="account-line__meta">
        {account.disabled && <span className="badge badge--danger">Disabled</span>}
        {account.twoFactorEnabled && <span className="badge" title="Signs in with a second factor">2FA</span>}
        <span className={`badge${account.platformRole === 'user' ? '' : ' badge--info'}`} style={{ textTransform: 'capitalize' }}>{roleName(roles, account.platformRole)}</span>
        <span className="subtle domain-group__count" title={`Created ${new Date(account.createdAt).toLocaleString()}`}>{formatRelative(account.createdAt)}</span>
      </span>
    </>
  );

  // Nothing this caller may change: a plain line, no fold to open onto nothing.
  if (allowed.length === 0) {
    return (
      <div className="domain-group" data-testid={`account-${account.email}`}>
        <div className="domain-group__head account-line account-line--plain">{line}</div>
      </div>
    );
  }

  return (
    <details className="domain-group" data-testid={`account-${account.email}`}>
      <summary className="domain-group__head account-line" aria-label={`${account.displayName}, ${account.email} — open to change`}>
        {line}
      </summary>
      <div style={{ padding: '6px 0 16px 1em' }}>
        <AccountSettings account={account} others={others} roles={roles} onChanged={onChanged} />
      </div>
    </details>
  );
}

function AccountSettings({
  account,
  others,
  roles: roleList,
  onChanged,
}: {
  account: AccountRow;
  others: AccountRow[];
  roles: PlatformRoleInfo[] | null;
  onChanged: () => Promise<void>;
}) {
  const { toast } = useToast();
  const { prompt, confirm } = useDialog();
  const allowed = account.allowed ?? [];
  const [name, setName] = useState(account.displayName);
  const [email, setEmail] = useState(account.email);
  const [role, setRole] = useState<PlatformRole>(account.platformRole);
  const [busy, setBusy] = useState(false);
  // Set when the API said this account owns servers or teams: who gets them.
  const [handover, setHandover] = useState<{ servers: number; teams: number } | null>(null);
  const [heir, setHeir] = useState('');

  const run = async (work: () => Promise<void>, failed: string) => {
    setBusy(true);
    try {
      await work();
    } catch (e) {
      toast(message(e, failed), 'error', 'Accounts');
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      const patch: Parameters<typeof updateUser>[1] = {};
      if (name.trim() !== account.displayName) patch.displayName = name;
      if (email.trim().toLowerCase() !== account.email) patch.email = email.trim();
      if (role !== account.platformRole) patch.platformRole = role;
      if (Object.keys(patch).length === 0) return;
      await updateUser(account.id, patch);
      toast(`${account.email} is changed`, 'success', 'Accounts');
      await onChanged();
    }, 'Could not change that account');

  // Resetting a password is how somebody gets back in when they have forgotten
  // theirs; there is no mail server to assume in the community edition (#226).
  const resetPassword = async () => {
    const next = await prompt({
      title: `Reset the password for ${account.email}`,
      message: 'They are signed out everywhere and should change it once they are back in. Tell it to them yourself — the panel has no mail server to send it through.',
      label: 'New password',
      confirmFieldLabel: 'Confirm new password',
      confirmLabel: 'Reset password',
      secret: true,
      validate: (value) => (value.length >= 8 ? null : 'At least 8 characters'),
    });
    if (next === null) return;
    await run(async () => {
      await resetUserPassword(account.id, next);
      toast(`${account.email} can sign in with the new password`, 'success', 'Accounts');
    }, 'Could not reset that password');
  };

  const toggleDisabled = async () => {
    const disabling = !account.disabled;
    if (
      disabling &&
      !(await confirm({
        title: `Disable ${account.email}?`,
        message: 'They are signed out at once and cannot sign in, use API tokens or SFTP until enabled again. Their servers keep running.',
        confirmLabel: 'Disable',
        danger: true,
      }))
    )
      return;
    await run(async () => {
      await updateUser(account.id, { disabled: disabling });
      toast(disabling ? `${account.email} is disabled` : `${account.email} can sign in again`, 'success', 'Accounts');
      await onChanged();
    }, 'Could not change that account');
  };

  const remove = async (newOwnerId?: string) => {
    if (
      !newOwnerId &&
      !(await confirm({
        title: `Delete ${account.email}?`,
        message: 'The account, its sessions, API tokens and notification channels are gone for good.',
        confirmLabel: 'Delete',
        danger: true,
      }))
    )
      return;
    setBusy(true);
    try {
      const done = await deleteUser(account.id, newOwnerId);
      const moved = done.serversMoved + done.teamsMoved;
      toast(moved ? `${account.email} is deleted; their servers and teams moved` : `${account.email} is deleted`, 'success', 'Accounts');
      await onChanged();
    } catch (e) {
      // It owns something: ask who gets it, here, before anything is deleted.
      if (e instanceof ApiError && e.status === 409 && e.body) {
        setHandover({ servers: Number(e.body.servers ?? 0), teams: Number(e.body.teams ?? 0) });
      } else {
        toast(message(e, 'Could not delete that account'), 'error', 'Accounts');
      }
    } finally {
      setBusy(false);
    }
  };

  const heirs = others.filter((o) => o.id !== account.id && canOwnServers(roleList, o.platformRole) && !o.disabled);
  const roles = [account.platformRole, ...(account.assignableRoles ?? [])];
  const what = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

  return (
    <>
      {allowed.includes('edit') && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0 12px' }}>
          <div className="field">
            <label className="field__label" htmlFor={`name-${account.id}`}>Display name</label>
            <input id={`name-${account.id}`} className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field">
            <label className="field__label" htmlFor={`email-${account.id}`}>
              Email
              <InfoHint text="Their sign-in address. Shares on servers and email notifications move with it." label="Email help" />
            </label>
            <input id={`email-${account.id}`} className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
        </div>
      )}
      {allowed.includes('role') && (
        <div className="field">
          <label className="field__label" htmlFor={`role-${account.id}`}>
            Platform role
            <InfoHint text={roleHelp(role, roleList)} label="Platform role help" />
          </label>
          <select id={`role-${account.id}`} className="input" value={role} onChange={(e) => setRole(e.target.value as PlatformRole)} style={{ maxWidth: 220, textTransform: 'capitalize' }}>
            {orderRoles(roles, roleList).map((r) => (
              <option key={r} value={r}>{roleName(roleList, r)}</option>
            ))}
          </select>
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
        {(allowed.includes('edit') || allowed.includes('role')) && (
          <button className="btn btn--primary btn--sm" data-ripple onClick={() => void save()} disabled={busy}>
            Save
          </button>
        )}
        {allowed.includes('password') && (
          <button className="btn btn--secondary btn--sm" data-ripple onClick={() => void resetPassword()} disabled={busy} aria-label={`Reset the password for ${account.email}`}>
            Reset password
          </button>
        )}
        {allowed.includes('disable') && (
          <button className="btn btn--secondary btn--sm" data-ripple onClick={() => void toggleDisabled()} disabled={busy}>
            {account.disabled ? 'Enable' : 'Disable'}
          </button>
        )}
      </div>

      {allowed.includes('delete') && (
        <DangerZone>
          {handover ? (
            <div className="danger-zone__row">
              <div style={{ flex: 1 }}>
                <strong>Who gets what {account.displayName} owns?</strong>
                <p className="subtle">
                  {[handover.servers ? what(handover.servers, 'server') : '', handover.teams ? what(handover.teams, 'team') : ''].filter(Boolean).join(' and ')} go to:
                </p>
                <select className="input" aria-label="New owner" value={heir} onChange={(e) => setHeir(e.target.value)} style={{ maxWidth: 320 }}>
                  <option value="">Choose an account…</option>
                  {heirs.map((o) => (
                    <option key={o.id} value={o.id}>{o.displayName} — {o.email}</option>
                  ))}
                </select>
              </div>
              <button className="btn btn--danger btn--sm" data-ripple disabled={!heir || busy} onClick={() => void remove(heir)}>
                Hand over and delete
              </button>
            </div>
          ) : (
            <DangerAction
              title="Delete this account"
              description="Gone for good. If they own servers or teams, you choose who gets them first."
              label="Delete"
              onClick={() => void remove()}
            />
          )}
        </DangerZone>
      )}
    </>
  );
}
