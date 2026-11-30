import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  getCurrentUser,
  getTeam,
  listAllDeployments,
  listTeams,
  removeTeamMember,
  renameTeam,
  setServerTeam,
  updateTeamMemberRole,
  TEAM_NAME_MAX,
  type CurrentUser,
  type DeploymentView,
  type SubuserRole,
  type Team,
  type TeamDetail,
  type TeamServer,
} from '../api';
import { InfoHint } from '../components/InfoHint';
import { StatusBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { useDialog } from '../components/Dialog';
import { usePointerProximity } from '../proximity';

// Teams (#177) — sharing at the level of a group rather than one server at a
// time. The server-side rules this page reflects: only the team owner may
// rename the team or change its membership, anyone may leave, a server is
// added or removed by whoever owns it, and deleting a team detaches its servers
// instead of deleting them. Hiding a control here only avoids offering an action
// the API would refuse; the API is the control.

const ROLES: SubuserRole[] = ['viewer', 'operator', 'admin'];

const ROLE_SUMMARY: Record<string, string> = {
  admin: 'Manage every team server — everything but deleting one',
  operator: 'Start, stop, restart and use the console',
  viewer: 'Read-only — status, logs and usage',
};

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const count = (n: number | undefined, noun: string) => `${n ?? 0} ${noun}${n === 1 ? '' : 's'}`;

/** Why a typed team name would be refused, or null. Mirrors the API's rule. */
export function teamNameProblem(raw: string): string | null {
  const name = raw.trim();
  if (!name) return 'A name is required';
  if (Array.from(name).length > TEAM_NAME_MAX) return `At most ${TEAM_NAME_MAX} characters`;
  return null;
}

export function Teams() {
  const { toast } = useToast();
  const { confirm, prompt } = useDialog();
  const [me, setMe] = useState<CurrentUser | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [selected, setSelected] = useState<TeamDetail | null>(null);
  // Servers the caller can see — the "add a server" choices come from these.
  const [servers, setServers] = useState<DeploymentView[]>([]);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<SubuserRole>('operator');
  const [serverToAdd, setServerToAdd] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The danger zone reddens as the pointer nears its button (see components.css).
  const dangerZone = usePointerProximity('.btn--danger', 'danger-proximity');

  const loadTeams = useCallback(async () => {
    try {
      const list = await listTeams();
      setTeams(list);
      setError(null);
      return list;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load teams');
      return [];
    }
  }, []);

  const loadServers = useCallback(async () => {
    try {
      setServers(await listAllDeployments());
    } catch {
      // Only the add-a-server choices depend on this; the page works without it.
      setServers([]);
    }
  }, []);

  const openTeam = useCallback(async (id: string) => {
    try {
      setSelected(await getTeam(id));
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed to open team', 'error', 'Teams');
    }
  }, [toast]);

  useEffect(() => {
    void getCurrentUser().then(setMe).catch(() => undefined);
    void loadServers();
    void loadTeams().then((list) => {
      if (list.length) void openTeam(list[0].id);
    });
  }, [loadTeams, loadServers, openTeam]);

  /** After anything that changes a team: its detail, the list's counts, and the server choices. */
  const refresh = async (teamId: string) => {
    await Promise.all([openTeam(teamId), loadTeams(), loadServers()]);
  };

  const isOwner = !!selected && !!me && selected.ownerId === me.id;
  const isPlatformAdmin = me?.platformRole === 'admin' || me?.platformRole === 'owner';
  const nameProblem = name.trim() ? teamNameProblem(name) : null;

  // A server can be added by whoever owns it (the API asks for ownership), and
  // a server sits in one team at a time — so one in another team is offered as
  // a move, and one already here is not offered at all.
  const addable = selected ? servers.filter((d) => d.role === 'owner' && d.teamId !== selected.id) : [];
  const teamName = (id: string) => teams.find((t) => t.id === id)?.name ?? 'another team';
  const canRemove = (s: TeamServer) => !!me && (s.ownerId === me.id || isPlatformAdmin);

  const create = async () => {
    if (teamNameProblem(name)) return;
    setBusy(true);
    try {
      const team = await createTeam(name.trim());
      toast(`Team "${team.name}" created`, 'success', 'Teams');
      setName('');
      await loadTeams();
      await openTeam(team.id);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not create the team', 'error', 'Teams');
    } finally {
      setBusy(false);
    }
  };

  const rename = async () => {
    if (!selected) return;
    const next = await prompt({
      title: `Rename “${selected.name}”`,
      label: 'Team name',
      initialValue: selected.name,
      confirmLabel: 'Rename',
      validate: teamNameProblem,
    });
    if (next === null || next.trim() === selected.name) return;
    try {
      const team = await renameTeam(selected.id, next.trim());
      toast(`Team renamed to "${team.name}"`, 'success', 'Teams');
      await refresh(selected.id);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not rename the team', 'error', 'Teams');
    }
  };

  const invite = async () => {
    if (!selected || !email.trim()) return;
    setBusy(true);
    try {
      await addTeamMember(selected.id, email.trim(), role);
      toast(`${email.trim()} added to ${selected.name}`, 'success', 'Teams');
      setEmail('');
      await refresh(selected.id);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not add that person', 'error', 'Teams');
    } finally {
      setBusy(false);
    }
  };

  const changeRole = async (userId: string, r: SubuserRole) => {
    if (!selected) return;
    try {
      await updateTeamMemberRole(selected.id, userId, r);
      await openTeam(selected.id);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not change the role', 'error', 'Teams');
    }
  };

  const remove = async (userId: string, label: string) => {
    if (!selected) return;
    const leaving = userId === me?.id;
    const ok = await confirm({
      title: leaving ? `Leave ${selected.name}?` : `Remove ${label} from ${selected.name}?`,
      message: leaving
        ? 'You lose access to every server shared with this team. The owner can add you back.'
        : 'They lose access to every server shared with this team. Anything shared with them directly is untouched.',
      confirmLabel: leaving ? 'Leave team' : 'Remove',
      danger: true,
    });
    if (!ok) return;
    try {
      await removeTeamMember(selected.id, userId);
      toast(leaving ? `You left ${selected.name}` : `${label} removed`, 'error', 'Teams');
      if (leaving) {
        setSelected(null);
        const list = await loadTeams();
        if (list.length) await openTeam(list[0].id);
      } else {
        await refresh(selected.id);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not remove that person', 'error', 'Teams');
    }
  };

  const addServer = async () => {
    if (!selected) return;
    const server = addable.find((d) => d.id === serverToAdd);
    if (!server) return;
    if (server.teamId) {
      const from = teamName(server.teamId);
      const ok = await confirm({
        title: `Move ${server.name} to ${selected.name}?`,
        message: `It is shared with ${from} now. A server is in one team at a time, so ${from}'s members lose the access that team gave them.`,
        confirmLabel: 'Move server',
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      await setServerTeam(server.id, selected.id);
      toast(`${server.name} shared with ${selected.name}`, 'success', 'Teams');
      setServerToAdd('');
      await refresh(selected.id);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not add the server', 'error', 'Teams');
    } finally {
      setBusy(false);
    }
  };

  const removeServer = async (server: TeamServer) => {
    if (!selected) return;
    const ok = await confirm({
      title: `Stop sharing ${server.name} with ${selected.name}?`,
      message: 'The team’s members lose the access it gave them. The server itself is untouched, and anything shared with someone directly stays.',
      confirmLabel: 'Stop sharing',
      danger: true,
    });
    if (!ok) return;
    try {
      await setServerTeam(server.id, null);
      toast(`${server.name} is no longer shared with ${selected.name}`, 'success', 'Teams');
      await refresh(selected.id);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not remove the server', 'error', 'Teams');
    }
  };

  const destroy = async () => {
    if (!selected) return;
    const ok = await confirm({
      title: `Delete the team “${selected.name}”?`,
      message: 'Its servers stay where they are — they are simply no longer shared with the team, and everyone in it loses the access it granted.',
      confirmLabel: 'Delete team',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteTeam(selected.id);
      toast(`Team "${selected.name}" deleted`, 'error', 'Teams');
      setSelected(null);
      const list = await loadTeams();
      if (list.length) await openTeam(list[0].id);
      void loadServers();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not delete the team', 'error', 'Teams');
    }
  };

  // The member rows, without the caller's own: leaving has its own place, in
  // the danger zone, rather than an ✕ beside your name.
  const myMembership = selected?.members.find((m) => m.userId === me?.id);

  return (
    <section className="page page--medium">
      <header style={{ marginBottom: 18 }}>
        <h1>
          Teams
          <InfoHint
            text="A team shares every server attached to it with everyone in it, so you don't have to invite each person to each server. Servers stay owned by whoever created them. Deleting a team never deletes servers."
            label="Teams help"
          />
        </h1>
        <p className="subtle">Share servers with a group instead of one person at a time.</p>
      </header>

      {error && <p role="alert" className="alert alert--error" style={{ marginBottom: 12 }}>{error}</p>}

      <div className="card" style={{ padding: 14, marginBottom: 16, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label style={{ flex: '1 1 220px', minWidth: 0 }}>
          <span className="field__label" style={{ fontSize: '.78rem' }}>New team name</span>
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Platform"
            autoComplete="off"
            aria-invalid={nameProblem ? true : undefined}
            onKeyDown={(e) => e.key === 'Enter' && void create()}
          />
          {nameProblem && (
            <span role="alert" className="field__hint" style={{ color: 'var(--color-danger)' }}>
              {nameProblem}
            </span>
          )}
        </label>
        <button className="btn btn--primary btn--sm" data-ripple data-burst="primary" onClick={create} disabled={busy || !name.trim() || !!nameProblem} style={{ minHeight: 40 }}>
          Create team
        </button>
      </div>

      {teams.length > 0 && (
        <ul className="card team-list" aria-label="Your teams">
          {teams.map((t) => {
            const active = selected?.id === t.id;
            return (
              <li key={t.id}>
                <button type="button" className={`team-list__item${active ? ' is-active' : ''}`} aria-current={active ? 'true' : undefined} onClick={() => void openTeam(t.id)}>
                  {/* Name above its figures, so a long name is not squeezed on a phone. */}
                  <span className="team-list__text">
                    <span className="team-list__name">{t.name}</span>
                    <span className="team-list__meta">
                      {count(t.memberCount, 'member')} · {count(t.serverCount, 'server')}
                    </span>
                  </span>
                  {t.yourRole && <span className={`badge ${t.yourRole === 'owner' ? 'badge--info' : 'badge--neutral'}`}>{capitalize(t.yourRole)}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {teams.length === 0 && <div className="empty">No teams yet — create one to share servers with a group.</div>}

      {selected && (
        <article aria-labelledby="team-heading" className="team-detail">
          <div className="team-detail__head">
            <div style={{ minWidth: 0 }}>
              <h2 id="team-heading" className="team-detail__name">{selected.name}</h2>
              <span className="subtle" style={{ fontSize: '.8rem' }}>
                {isOwner ? 'You own this team' : 'You are a member'}
                {!isOwner && myMembership && ` · ${capitalize(myMembership.role)} on its servers`}
              </span>
            </div>
            {isOwner && (
              <button className="btn btn--secondary btn--sm" data-ripple onClick={rename}>
                Rename
              </button>
            )}
          </div>

          <h3 className="team-detail__section">Members</h3>
          {/* Only the owner can change who is in the team. */}
          {isOwner && (
            <div className="card" style={{ padding: 14, marginBottom: 10, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <label style={{ flex: '1 1 200px', minWidth: 0 }}>
                <span className="field__label" style={{ fontSize: '.78rem' }}>
                  Email
                  <InfoHint text="They need an account already — a team grants access to every server it holds, so it isn't left waiting on an address nobody has signed up with." label="Member email help" />
                </span>
                <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="teammate@example.com" onKeyDown={(e) => e.key === 'Enter' && void invite()} />
              </label>
              <div>
                <span className="field__label" style={{ fontSize: '.78rem' }}>Role</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  {ROLES.map((r) => (
                    <button key={r} type="button" data-ripple onClick={() => setRole(r)} className={`opt${role === r ? ' is-active' : ''}`} style={{ textTransform: 'capitalize' }}>
                      {r}
                    </button>
                  ))}
                </div>
              </div>
              <button className="btn btn--primary btn--sm" data-ripple data-burst="primary" onClick={invite} disabled={busy || !email.trim()} style={{ minHeight: 40 }}>
                Add member
              </button>
            </div>
          )}

          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            {selected.members.map((m) => (
              <div key={m.id} className="team-row">
                <span className="team-row__avatar">{(m.displayName || m.email)[0]?.toUpperCase()}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="team-row__title">
                    {m.displayName}
                    {m.userId === me?.id && <span className="subtle" style={{ fontWeight: 400 }}> (you)</span>}
                  </div>
                  <div className="subtle" style={{ fontSize: '.78rem' }}>{ROLE_SUMMARY[m.role] ?? m.role}</div>
                </div>
                {isOwner ? (
                  <select className="select" value={m.role} onChange={(e) => void changeRole(m.userId, e.target.value as SubuserRole)} aria-label={`Role for ${m.displayName}`} style={{ width: 'auto', minHeight: 32, padding: '0 8px', fontSize: '.78rem' }}>
                    {ROLES.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                ) : (
                  <span className="subtle" style={{ fontSize: '.78rem' }}>{m.role}</span>
                )}
                {isOwner && (
                  <button className="icon-btn" data-ripple aria-label={`Remove ${m.displayName}`} onClick={() => void remove(m.userId, m.displayName)}>
                    ✕
                  </button>
                )}
              </div>
            ))}
            {selected.members.length === 0 && <div className="empty">{isOwner ? 'Just you so far — add someone by email.' : 'No other members.'}</div>}
          </div>

          <h3 className="team-detail__section">Servers</h3>
          {addable.length > 0 && (
            <div className="card" style={{ padding: 14, marginBottom: 10, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <label style={{ flex: '1 1 240px', minWidth: 0 }}>
                <span className="field__label" style={{ fontSize: '.78rem' }}>
                  Add a server
                  <InfoHint text="Only servers you own are listed. A server is in one team at a time — picking one from another team moves it here." label="Add server help" />
                </span>
                <select className="select" value={serverToAdd} onChange={(e) => setServerToAdd(e.target.value)} aria-label="Server to add">
                  <option value="">Choose a server…</option>
                  {addable.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                      {d.teamId ? ` — now in ${teamName(d.teamId)}` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <button className="btn btn--primary btn--sm" data-ripple onClick={addServer} disabled={busy || !serverToAdd} style={{ minHeight: 40 }}>
                Add server
              </button>
            </div>
          )}

          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            {selected.servers.map((s) => (
              <div key={s.id} className="team-row">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Link to={`/servers/${s.id}`} className="team-row__title team-row__link">{s.name}</Link>
                  {s.ownerId === me?.id && <span className="subtle" style={{ fontSize: '.78rem' }}> · yours</span>}
                </div>
                <StatusBadge status={s.status} />
                {canRemove(s) && (
                  <button className="icon-btn" data-ripple aria-label={`Stop sharing ${s.name} with this team`} onClick={() => void removeServer(s)}>
                    ✕
                  </button>
                )}
              </div>
            ))}
            {selected.servers.length === 0 && (
              <div className="empty">No servers shared with this team yet{addable.length ? ' — add one above.' : '. A server can be added by whoever owns it.'}</div>
            )}
          </div>

          {/* Kept apart from the everyday controls, so the one action nobody
              should take by accident is never next to the team's name. */}
          {(isOwner || myMembership) && (
            <section ref={dangerZone} className="danger-zone" aria-labelledby="danger-heading">
              <h3 id="danger-heading" className="danger-zone__title">Danger zone</h3>
              {isOwner ? (
                <div className="danger-zone__row">
                  <div>
                    <strong>Delete this team</strong>
                    <p className="subtle">Its servers are detached, never deleted. Everyone in it loses the access it gave them.</p>
                  </div>
                  <button className="btn btn--danger btn--sm" data-ripple onClick={destroy}>
                    Delete team
                  </button>
                </div>
              ) : (
                <div className="danger-zone__row">
                  <div>
                    <strong>Leave this team</strong>
                    <p className="subtle">You lose access to every server shared with it. The owner can add you back.</p>
                  </div>
                  <button className="btn btn--danger btn--sm" data-ripple onClick={() => me && void remove(me.id, me.displayName)}>
                    Leave team
                  </button>
                </div>
              )}
            </section>
          )}
        </article>
      )}
    </section>
  );
}
