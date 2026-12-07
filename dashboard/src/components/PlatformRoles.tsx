import { useState } from 'react';
import { createRole, deleteRole, setDefaultRole, updateRole, type PermissionInfo, type PlatformRoleInfo, type RolesAnswer } from '../api';
import type { PlatformPermission } from '../platformAccess';
import { useToast } from './Toast';
import { useDialog } from './Dialog';
import { InfoHint } from './InfoHint';
import { DangerZone } from './DangerZone';
import { CANNOT_MAKE_DEFAULT, DEFAULT_ROLE_EFFECT, DEFAULT_ROLE_WARNING, accountCount, groupPermissions, permissionCount, permissionLock, replacementChoices, selectAllToggle, startingChoice, withBases } from '../rolesView';

// The Roles list on the Accounts page: one line per platform role — name, how
// many permissions, how many accounts — folded open to its permissions,
// grouped. What may be changed, and what a role can never hold, is the
// orchestrator's answer (`GET /roles`); the boxes you may not tick are greyed.

const message = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

export function PlatformRoles({ answer, mine, onChanged }: { answer: RolesAnswer; mine: PlatformPermission[]; onChanged: () => Promise<void> }) {
  const [creating, setCreating] = useState(false);
  return (
    <section style={{ marginTop: 28 }} aria-labelledby="roles-heading">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
        <h2 id="roles-heading" style={{ fontSize: '1.1rem', margin: 0, flex: 1 }}>
          Roles
          <InfoHint
            text="What each platform role may do to the panel. Owner and Admin hold everything; the others hold what is ticked. A change applies to every account with the role at once."
            label="Roles help"
          />
        </h2>
        {answer.canCreate && !creating && (
          <button className="btn btn--secondary btn--sm" data-ripple onClick={() => setCreating(true)}>
            New role
          </button>
        )}
      </div>
      {creating && <NewRole catalog={answer.permissions} mine={mine} onDone={() => setCreating(false)} onCreated={onChanged} />}
      <div className="card" style={{ padding: '4px 18px' }}>
        {answer.roles.map((role) => (
          <RoleLine key={role.slug} role={role} answer={answer} mine={mine} onChanged={onChanged} />
        ))}
      </div>
    </section>
  );
}

function RoleLine({ role, answer, mine, onChanged }: { role: PlatformRoleInfo; answer: RolesAnswer; mine: PlatformPermission[]; onChanged: () => Promise<void> }) {
  return (
    <details className="domain-group" data-testid={`role-${role.slug}`}>
      <summary className="domain-group__head account-line" aria-label={`${role.name}, ${permissionCount(role)}, ${accountCount(role.accounts)} — open`}>
        <span className="account-line__who">
          <span className="domain-group__name">{role.name}</span>
        </span>
        <span className="account-line__meta">
          {role.isDefault && <span className="badge badge--info" title="Every new account gets this role">Default</span>}
          {role.builtIn && <span className="badge">Built-in</span>}
          <span className="subtle domain-group__count">{permissionCount(role)}</span>
          <span className="subtle domain-group__count">{accountCount(role.accounts)}</span>
        </span>
      </summary>
      <div style={{ padding: '6px 0 16px 1em' }}>
        <RoleEditor role={role} answer={answer} mine={mine} onChanged={onChanged} />
      </div>
    </details>
  );
}

function RoleEditor({ role, answer, mine, onChanged }: { role: PlatformRoleInfo; answer: RolesAnswer; mine: PlatformPermission[]; onChanged: () => Promise<void> }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [name, setName] = useState(role.name);
  const [picked, setPicked] = useState<PlatformPermission[]>(role.permissions);
  const choices = replacementChoices(answer.roles, role.slug, mine);
  const [replacement, setReplacement] = useState(startingChoice(choices.map((r) => r.slug), answer.defaultRole));
  const [busy, setBusy] = useState(false);

  if (role.locked) {
    return (
      <p className="subtle" style={{ margin: 0, fontSize: '.88rem' }}>
        {role.name} always holds every permission, including ones added later, and cannot be changed.
        {role.slug === 'owner' ? ' Only an owner may change an admin or make someone an owner.' : ' Admins cannot change owners or other admins.'}
        {' '}It is never the role new accounts get.
      </p>
    );
  }

  const changed = name.trim() !== role.name || picked.length !== role.permissions.length || picked.some((p) => !role.permissions.includes(p));

  const run = async (work: () => Promise<void>, failed: string) => {
    setBusy(true);
    try {
      await work();
    } catch (e) {
      toast(message(e, failed), 'error', 'Roles');
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      await updateRole(role.slug, { ...(name.trim() !== role.name ? { name: name.trim() } : {}), permissions: picked });
      toast(`${name.trim()} is changed`, 'success', 'Roles');
      await onChanged();
    }, 'Could not change that role');

  const makeDefault = async () => {
    const ok = await confirm({
      title: `Make ${role.name} the default role?`,
      message: `${DEFAULT_ROLE_EFFECT} Accounts that exist keep their role.`,
      confirmLabel: 'Make default',
      danger: true,
    });
    if (!ok) return;
    await run(async () => {
      await setDefaultRole(role.slug);
      toast(`New accounts now get ${role.name}`, 'success', 'Roles');
      await onChanged();
    }, 'Could not make that role the default');
  };
  const offersDefault = !role.isDefault && mine.includes('roles.manage');

  const remove = async () => {
    const moving = role.accounts > 0;
    const to = answer.roles.find((r) => r.slug === replacement)?.name ?? replacement;
    const ok = await confirm({
      title: `Delete the ${role.name} role?`,
      message: moving ? `Its ${accountCount(role.accounts)} move to ${to}.` : 'No account has it.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    await run(async () => {
      await deleteRole(role.slug, moving ? replacement : undefined);
      toast(`${role.name} is deleted`, 'success', 'Roles');
      await onChanged();
    }, 'Could not delete that role');
  };

  return (
    <>
      {role.editable && !role.builtIn && (
        <div className="field" style={{ maxWidth: 320 }}>
          <label className="field__label" htmlFor={`role-name-${role.slug}`}>Name</label>
          <input id={`role-name-${role.slug}`} className="input" value={name} maxLength={32} onChange={(e) => setName(e.target.value)} />
        </div>
      )}
      {role.editable && role.isDefault && (
        <p className="alert alert--warning" style={{ marginBottom: 12, fontSize: '.85rem' }}>
          {DEFAULT_ROLE_WARNING}
        </p>
      )}
      {!role.editable && (
        <p className="subtle" style={{ margin: '0 0 8px', fontSize: '.85rem' }}>
          You can only change a role whose permissions you all hold.
        </p>
      )}
      <PermissionPicker catalog={answer.permissions} picked={picked} onChange={setPicked} lockOf={(p) => permissionLock(role, p, mine)} idPrefix={role.slug} />
      {role.editable && (
        <button className="btn btn--primary btn--sm" data-ripple onClick={() => void save()} disabled={busy || !changed || !name.trim()}>
          Save
        </button>
      )}
      {role.isDefault && role.editable && !role.builtIn && (
        <p className="subtle" style={{ margin: '10px 0 0', fontSize: '.85rem' }}>
          Make another role the default before deleting this one.
        </p>
      )}
      {(offersDefault || role.deletable) && (
        <DangerZone>
          {offersDefault && (
            <div className="danger-zone__row">
              <div style={{ flex: 1 }}>
                <strong>Make this the default role</strong>
                <p className="subtle">
                  {DEFAULT_ROLE_EFFECT} Accounts that exist keep their role.
                  {!role.canMakeDefault && <> <InfoHint text={CANNOT_MAKE_DEFAULT} label="Why this cannot be the default" /></>}
                </p>
              </div>
              <button className="btn btn--danger btn--sm" data-ripple onClick={() => void makeDefault()} disabled={busy || !role.canMakeDefault}>
                Make default
              </button>
            </div>
          )}
          {role.deletable && (
            <div className="danger-zone__row">
              <div style={{ flex: 1 }}>
                <strong>Delete this role</strong>
                {role.accounts > 0 ? (
                  <>
                    <p className="subtle">Its {accountCount(role.accounts)} move to:</p>
                    <select className="input" aria-label="Move its accounts to" value={replacement} onChange={(e) => setReplacement(e.target.value)} style={{ maxWidth: 260 }}>
                      {choices.map((r) => (
                        <option key={r.slug} value={r.slug}>{r.name}</option>
                      ))}
                    </select>
                  </>
                ) : (
                  <p className="subtle">No account has it.</p>
                )}
              </div>
              <button className="btn btn--danger btn--sm" data-ripple onClick={() => void remove()} disabled={busy || (role.accounts > 0 && !replacement)}>
                Delete
              </button>
            </div>
          )}
        </DangerZone>
      )}
    </>
  );
}

function NewRole({ catalog, mine, onDone, onCreated }: { catalog: PermissionInfo[]; mine: PlatformPermission[]; onDone: () => void; onCreated: () => Promise<void> }) {
  const { toast } = useToast();
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<PlatformPermission[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setError(null);
    setBusy(true);
    try {
      const made = await createRole({ name: name.trim(), permissions: picked });
      toast(`${made.name} can now be given to accounts`, 'success', 'Roles');
      await onCreated();
      onDone();
    } catch (e) {
      setError(message(e, 'Could not create the role'));
    } finally {
      setBusy(false);
    }
  };

  // Not a <form>: the Enter key in the name field should not create a role half-ticked.
  return (
    <div className="card" style={{ padding: 20, marginBottom: 14 }} role="group" aria-label="New role">
      <div className="field" style={{ maxWidth: 320 }}>
        <label className="field__label" htmlFor="new-role-name">Name</label>
        <input id="new-role-name" className="input" value={name} maxLength={32} onChange={(e) => setName(e.target.value)} placeholder="Support" />
      </div>
      <PermissionPicker catalog={catalog} picked={picked} onChange={setPicked} lockOf={(p) => permissionLock(null, p, mine)} idPrefix="new-role" />
      {error && <p role="alert" className="alert alert--error" style={{ marginBottom: 14 }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn btn--primary btn--sm" data-ripple onClick={() => void create()} disabled={busy || !name.trim()}>
          Create role
        </button>
        <button className="btn btn--secondary btn--sm" data-ripple onClick={onDone} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** The permissions as ticks, grouped; a box that may not change is greyed, with why on hover. */
function PermissionPicker({
  catalog,
  picked,
  onChange,
  lockOf,
  idPrefix,
}: {
  catalog: PermissionInfo[];
  picked: PlatformPermission[];
  onChange: (next: PlatformPermission[]) => void;
  lockOf: (p: PlatformPermission) => string | null;
  idPrefix: string;
}) {
  const toggle = (p: PlatformPermission, on: boolean) => onChange(withBases(catalog, picked, on ? [...picked, p] : picked.filter((x) => x !== p)));
  const labelOf = (id: PlatformPermission) => catalog.find((c) => c.id === id)?.label ?? id;
  // A small text button: tick every box it may, or clear them — the greyed ones stay as they are.
  const allButton = (within: PermissionInfo[], what: string) => {
    const all = selectAllToggle(catalog, within, picked, lockOf);
    return (
      all && (
        <button type="button" className="link-button role-perms__all" aria-label={`${all.label}: ${what}`} onClick={() => onChange(all.next)}>
          {all.label}
        </button>
      )
    );
  };
  const everything = allButton(catalog, 'every permission');
  return (
    <>
      {everything && <div className="role-perms__all-line">{everything}</div>}
      <div className="role-perms">
        {groupPermissions(catalog).map((g) => (
          <fieldset key={g.group} className="role-perms__group">
            <legend>
              {g.label}
              {allButton(g.permissions, g.label)}
            </legend>
            {g.permissions.map((p) => {
              const lock = lockOf(p.id);
              const id = `${idPrefix}-${p.id}`;
              // One that only adds to another sits under it, indented, and says so on hover.
              const adds = p.requires ? ` — adds to “${labelOf(p.requires)}”` : '';
              return (
                <label key={p.id} htmlFor={id} className={`role-perm${lock ? ' role-perm--locked' : ''}${p.requires ? ' role-perm--adds' : ''}`} title={lock ?? `${p.id}${adds}`}>
                  <input id={id} type="checkbox" checked={picked.includes(p.id)} disabled={Boolean(lock)} onChange={(e) => toggle(p.id, e.target.checked)} />
                  {p.label}
                </label>
              );
            })}
          </fieldset>
        ))}
      </div>
    </>
  );
}
