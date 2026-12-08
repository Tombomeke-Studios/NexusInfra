import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { getGroup, groupAction, type GroupAction, type GroupMember, type HealthStatus, type ServerGroup } from '../api';
import { inStartOrder, portsLabel, runLine, runningCount } from '../groupView';
import { StatusBadge } from './StatusBadge';
import { IconPlay, IconRestart, IconStop } from './Icons';
import { useToast } from './Toast';

// Container groups in the Servers list: one folded line per group —
// `▸ name · 3/4 running · node · [Start][Stop]` — opened to one indented line
// per member in start order (hostname, server, status, health, ports). The
// buttons follow the group's `allowed`, which the API works out from the
// caller's role on every member.

const GROUP_BADGE: Record<ServerGroup['status'], string> = {
  running: 'success',
  partial: 'warning',
  stopped: 'neutral',
  empty: 'neutral',
};

export function HealthBadge({ health }: { health: HealthStatus | null | undefined }) {
  if (!health) return null;
  const variant = health === 'healthy' ? 'success' : health === 'unhealthy' ? 'danger' : 'warning';
  return (
    <span className={`badge badge--${variant}`} title="What the container's healthcheck says">
      {health}
    </span>
  );
}

export function GroupStatusBadge({ status }: { status: ServerGroup['status'] }) {
  return (
    <span className={`badge badge--${GROUP_BADGE[status]}`}>
      <span className="badge__dot" />
      {status}
    </span>
  );
}

/** Start or stop a whole group, toasting what happened; true when the run began. */
export function useGroupAction(after: () => void) {
  const { toast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (group: ServerGroup, action: GroupAction) => {
    setBusy(group.id);
    try {
      await groupAction(group.id, action);
      toast(`${group.name}: ${action === 'stop' ? 'stopping in reverse order' : action === 'start' ? 'starting in order' : 'restarting'}`, 'success');
      after();
    } catch (e) {
      toast(e instanceof Error ? e.message : `Could not ${action} ${group.name}`, 'error');
    } finally {
      setBusy(null);
    }
  };
  return { busy, run };
}

/** Start / Stop for a group; `withRestart` adds Restart between them and keeps
 *  the labels on a phone (the group's own page), `className` places the row. */
export function GroupButtons({ group, busy, run, withRestart = false, className = 'actions server-actions' }: { group: ServerGroup; busy: boolean; run: (group: ServerGroup, action: GroupAction) => void; withRestart?: boolean; className?: string }) {
  const working = busy || group.run?.state === 'running';
  const anyUp = group.members.some((m) => m.status === 'running' || m.status === 'pending');
  const allUp = group.members.length > 0 && group.members.every((m) => m.status === 'running');
  return (
    <span className={className}>
      {group.allowed.start && !allUp && group.members.length > 0 && (
        <button className="btn btn--secondary btn--sm" disabled={working} onClick={() => run(group, 'start')} aria-label={`Start group ${group.name}`}>
          {working ? <span className="spinner" /> : <IconPlay size={15} />}
          <span className="btn__label">Start</span>
        </button>
      )}
      {withRestart && group.allowed.restart && group.members.some((m) => m.status === 'running') && (
        <button className="btn btn--secondary btn--sm" disabled={working} onClick={() => run(group, 'restart')} aria-label={`Restart group ${group.name}`}>
          <IconRestart size={15} />
          <span className="btn__label">Restart</span>
        </button>
      )}
      {group.allowed.stop && anyUp && (
        <button className="btn btn--danger btn--sm" disabled={working} onClick={() => run(group, 'stop')} aria-label={`Stop group ${group.name}`}>
          {working ? <span className="spinner" /> : <IconStop size={15} />}
          <span className="btn__label">Stop</span>
        </button>
      )}
    </span>
  );
}

export function MemberLine({ member, children }: { member: GroupMember; children?: ReactNode }) {
  const ports = portsLabel(member.ports);
  return (
    <li className="server-group__member">
      <span className="mono server-group__host" title="Its hostname in the group">
        {member.serviceName}
      </span>
      <Link to={`/servers/${member.id}`} className="server-group__server">
        {member.name}
      </Link>
      <StatusBadge status={member.status} />
      <HealthBadge health={member.health} />
      {ports && <span className="mono subtle wide-only server-group__ports">{ports}</span>}
      {children}
    </li>
  );
}

export function ServerGroups({ groups, nodeName, reload }: { groups: ServerGroup[]; nodeName: (id: string) => string; reload: () => void }) {
  const { busy, run } = useGroupAction(reload);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  if (!groups.length) return null;
  const toggle = (id: string, on: boolean) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  return (
    <section className="table-wrap server-groups" aria-label="Server groups">
      {groups.map((g) => {
        const line = runLine(g.run);
        return (
          <details key={g.id} className="server-group" open={open.has(g.id)} onToggle={(e) => toggle(g.id, e.currentTarget.open)}>
            <summary className="server-group__head">
              <Link to={`/groups/${g.id}`} className="server-group__name" onClick={(e) => e.stopPropagation()}>
                {g.name}
              </Link>
              <span className="subtle">{runningCount(g)}</span>
              <span className="subtle wide-only">{nodeName(g.nodeId)}</span>
              {g.status === 'partial' && <GroupStatusBadge status={g.status} />}
              {line && <span className="subtle server-group__run">{line}</span>}
              <span style={{ flex: 1 }} />
              <span onClick={(e) => e.preventDefault()}>
                <GroupButtons group={g} busy={busy === g.id} run={(group, action) => void run(group, action)} />
              </span>
            </summary>
            {g.members.length ? (
              <ul className="server-group__members" aria-label={`Servers in ${g.name}`}>
                {inStartOrder(g.members).map((m) => (
                  <MemberLine key={m.id} member={m} />
                ))}
              </ul>
            ) : (
              <p className="subtle server-group__empty">
                No servers yet — <Link to={`/groups/${g.id}`}>add one</Link>.
              </p>
            )}
          </details>
        );
      })}
    </section>
  );
}

/** "Member of <group> as <service>", on a member's own page; the group's name is asked for once. */
export function MemberOfGroup({ groupId, serviceName }: { groupId: string; serviceName: string | null | undefined }) {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    void getGroup(groupId)
      .then((g) => setName(g.name))
      .catch(() => setName(null));
  }, [groupId]);
  return (
    <div className="subtle" style={{ marginTop: 5, fontSize: '.85rem' }}>
      Member of <Link to={`/groups/${groupId}`}>{name ?? 'a group'}</Link>
      {serviceName && (
        <>
          {' '}as <span className="mono">{serviceName}</span>
        </>
      )}
    </div>
  );
}
