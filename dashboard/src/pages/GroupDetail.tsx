import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  addGroupMember,
  deleteGroup,
  getGroup,
  listAllDeployments,
  listNodes,
  removeGroupMember,
  renameGroup,
  updateGroupMember,
  ApiError,
  type DeploymentView,
  type GroupMember,
  type ServerGroup,
} from '../api';
import { formatStartAfter, inStartOrder, parseStartAfterText, runLine, runningCount, SERVICE_NAME, suggestServiceName } from '../groupView';
import { GroupButtons, GroupStatusBadge, MemberLine, useGroupAction } from '../components/ServerGroups';
import { DangerAction, DangerZone } from '../components/DangerZone';
import { InfoHint } from '../components/InfoHint';
import { Loading } from '../components/Loading';
import { useDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { IconRestart } from '../components/Icons';

// A container group's page (`/groups/:id`): its members in start order, each
// with its hostname and what it starts after; adding a server, a new one or
// one that exists; and the danger zone — delete the group with its servers,
// or ungroup them. What the caller may do comes from the group's `allowed`.

const POLL_MS = 3000;
const START_AFTER_HINT = 'Members this one starts after, by hostname: "db" waits until db runs, "db:healthy" until its healthcheck passes. Separate with commas.';

export function GroupDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { confirm, prompt } = useDialog();
  const [group, setGroup] = useState<ServerGroup | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nodeName, setNodeName] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setGroup(await getGroup(id));
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setMissing(true);
      else setError(e instanceof Error ? e.message : 'Could not load the group');
    }
  }, [id]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  // The node's name, asked once per node rather than on every poll.
  const nodeId = group?.nodeId;
  useEffect(() => {
    if (!nodeId) return;
    void listNodes()
      .then((nodes) => setNodeName(nodes.find((n) => n.id === nodeId)?.name ?? null))
      .catch(() => undefined);
  }, [nodeId]);

  const { busy, run } = useGroupAction(() => void load());

  /** Apply a change that answers the group, toasting a note or the refusal. */
  const change = async (what: () => Promise<ServerGroup & { note?: string }>, done: string): Promise<boolean> => {
    try {
      const next = await what();
      setGroup(next);
      toast(next.note ?? done, next.note ? 'info' : 'success');
      return true;
    } catch (e) {
      toast(e instanceof Error ? e.message : 'That did not work', 'error');
      return false;
    }
  };

  if (missing) return <div className="page"><div className="empty">Group not found.</div></div>;
  if (!group) return <div className="page">{error ? <p role="alert" className="alert alert--error">{error}</p> : <Loading />}</div>;

  const members = inStartOrder(group.members);
  const line = runLine(group.run);

  const rename = async () => {
    const name = await prompt({ title: 'Rename group', label: 'Name', initialValue: group.name, confirmLabel: 'Rename', validate: (v) => (v.trim() ? null : 'A name is required') });
    if (name && name.trim() !== group.name) await change(() => renameGroup(group.id, name.trim()), 'Group renamed');
  };

  const removeMember = async (m: GroupMember) => {
    const ok = await confirm({
      title: `Take ${m.name} out of ${group.name}?`,
      message: `It stays as a server of its own. Others in the group can no longer reach it as ${m.serviceName}.`,
      confirmLabel: 'Take out',
    });
    if (ok) await change(() => removeGroupMember(group.id, m.id), `${m.name} is a server of its own again`);
  };

  const destroy = async (servers: 'delete' | 'ungroup') => {
    const n = group.members.length;
    const ok = await confirm(
      servers === 'delete'
        ? {
            title: `Delete ${group.name}${n ? ` and its ${n} server${n === 1 ? '' : 's'}` : ''}?`,
            message: n ? `${members.map((m) => m.name).join(', ')} — their containers, files, databases and backups are deleted. This cannot be undone.` : 'The group is removed.',
            confirmLabel: 'Delete',
            danger: true,
          }
        : {
            title: `Ungroup ${group.name}?`,
            message: 'Its servers stay, each on its own. They can no longer reach each other by their group hostnames, so anything that uses them stops working.',
            confirmLabel: 'Ungroup',
            danger: true,
          }
    );
    if (!ok) return;
    try {
      await deleteGroup(group.id, servers);
      toast(servers === 'delete' ? `${group.name} deleted` : `${group.name} ungrouped`, 'success');
      navigate('/servers');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not delete the group', 'error');
      void load();
    }
  };

  return (
    <div className="page">
      <button className="btn btn--ghost btn--sm" data-ripple onClick={() => navigate('/servers')} style={{ marginBottom: 18 }}>
        ← Servers
      </button>

      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 6 }}>
        <h1 style={{ fontSize: '1.5rem' }}>{group.name}</h1>
        <GroupStatusBadge status={group.status} />
        {group.allowed.edit && (
          <button className="btn btn--ghost btn--sm" onClick={() => void rename()}>
            Rename
          </button>
        )}
        <span style={{ flex: 1 }} />
        <GroupButtons group={group} busy={busy === group.id} run={(g, a) => void run(g, a)} />
        {group.allowed.restart && group.members.some((m) => m.status === 'running') && (
          <button className="btn btn--secondary btn--sm" disabled={busy === group.id || group.run?.state === 'running'} onClick={() => void run(group, 'restart')} aria-label={`Restart group ${group.name}`}>
            <IconRestart size={15} />
            <span className="btn__label">Restart</span>
          </button>
        )}
      </div>
      <p className="subtle" style={{ margin: '0 0 18px', fontSize: '.88rem' }}>
        {runningCount(group)} · on {nodeName ?? group.nodeId}
        {line && <> · <span role="status">{line}</span></>}
      </p>

      <h2 style={{ fontSize: '1rem', margin: '0 0 8px' }}>
        Servers, in start order <InfoHint text="A start goes down this list: each server after the ones it waits for. A stop goes back up. Each server reaches the others by their hostnames." />
      </h2>
      <div className="table-wrap server-groups">
        {members.length === 0 && <p className="subtle" style={{ margin: '10px 0' }}>No servers yet.</p>}
        <ul className="server-group__members" style={{ paddingLeft: 0, margin: 0 }}>
          {members.map((m) =>
            editing === m.id ? (
              <MemberForm
                key={m.id}
                member={m}
                onCancel={() => setEditing(null)}
                onSave={async (patch) => {
                  if (await change(() => updateGroupMember(group.id, m.id, patch), `${patch.serviceName ?? m.serviceName} saved`)) setEditing(null);
                }}
              />
            ) : (
              <MemberLine key={m.id} member={m}>
                {m.startAfter.length > 0 && <span className="subtle" style={{ fontSize: '.82rem' }}>after {formatStartAfter(m.startAfter)}</span>}
                <span style={{ flex: 1 }} />
                {group.allowed.edit && (
                  <>
                    <button className="btn btn--ghost btn--sm" onClick={() => setEditing(m.id)} aria-label={`Change ${m.serviceName}`}>
                      Change
                    </button>
                    <button className="btn btn--ghost btn--sm" onClick={() => void removeMember(m)} aria-label={`Take ${m.serviceName} out`}>
                      Take out
                    </button>
                  </>
                )}
              </MemberLine>
            )
          )}
        </ul>
      </div>

      {group.allowed.edit && (
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', margin: '12px 0 24px' }}>
          <Link className="btn btn--secondary btn--sm" to={`/new?group=${encodeURIComponent(group.id)}`}>
            New server in this group
          </Link>
          <AddExisting group={group} onAdd={(input) => change(() => addGroupMember(group.id, input), `${input.serviceName} added`)} />
        </div>
      )}

      {(group.allowed.delete || group.allowed.edit) && (
        <DangerZone>
          {group.allowed.delete && (
            <DangerAction
              title={group.members.length ? `Delete group and its ${group.members.length} server${group.members.length === 1 ? '' : 's'}` : 'Delete group'}
              description="Each server is deleted as from its own page: container, files, databases and backups."
              label="Delete"
              onClick={() => void destroy('delete')}
            />
          )}
          {group.allowed.edit && group.members.length > 0 && (
            <DangerAction
              title="Ungroup"
              description="The servers stay, each on its own; their group hostnames stop working."
              label="Ungroup"
              onClick={() => void destroy('ungroup')}
            />
          )}
        </DangerZone>
      )}
    </div>
  );
}

function MemberForm({ member, onSave, onCancel }: { member: GroupMember; onSave: (patch: { serviceName?: string; startAfter?: GroupMember['startAfter'] }) => Promise<void>; onCancel: () => void }) {
  const [serviceName, setServiceName] = useState(member.serviceName ?? '');
  const [after, setAfter] = useState(formatStartAfter(member.startAfter));
  const parsed = parseStartAfterText(after);
  const problem = !SERVICE_NAME.test(serviceName) ? 'A hostname: lower-case letters, digits and dashes' : 'error' in parsed ? parsed.error : null;
  const save = () => {
    if (problem || 'error' in parsed) return;
    void onSave({ ...(serviceName !== member.serviceName ? { serviceName } : {}), startAfter: parsed.entries });
  };
  return (
    <li className="server-group__member">
      <div role="form" aria-label={`Change ${member.serviceName}`} className="inline-form" onKeyDown={(e) => e.key === 'Enter' && save()}>
        <input className="input mono" aria-label="Hostname" value={serviceName} onChange={(e) => setServiceName(e.target.value)} />
        <input className="input mono" aria-label="Starts after" placeholder="Starts after, e.g. db:healthy" value={after} onChange={(e) => setAfter(e.target.value)} />
        <InfoHint text={START_AFTER_HINT} />
        <button className="btn btn--primary btn--sm" disabled={Boolean(problem)} onClick={save}>
          Save
        </button>
        <button className="btn btn--ghost btn--sm" onClick={onCancel}>
          Cancel
        </button>
        {problem && <span className="subtle" style={{ fontSize: '.82rem', color: 'var(--color-danger)' }}>{problem}</span>}
      </div>
    </li>
  );
}

/** An existing server of the group's owner, on its node and in no group, joins it. */
function AddExisting({ group, onAdd }: { group: ServerGroup; onAdd: (input: { deploymentId: string; serviceName: string; startAfter: GroupMember['startAfter'] }) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [candidates, setCandidates] = useState<DeploymentView[] | null>(null);
  const [pick, setPick] = useState('');
  const [serviceName, setServiceName] = useState('');
  const [after, setAfter] = useState('');

  useEffect(() => {
    if (!open) return;
    void listAllDeployments({ nodeId: group.nodeId, grouped: false })
      .then((all) => setCandidates(all.filter((d) => !d.userId || d.userId === group.userId)))
      .catch(() => setCandidates([]));
  }, [open, group.nodeId, group.userId]);

  if (!open) {
    return (
      <button className="btn btn--ghost btn--sm" onClick={() => setOpen(true)}>
        Add an existing server
      </button>
    );
  }
  if (!candidates) return <Loading />;
  if (!candidates.length) {
    return (
      <span className="subtle" style={{ fontSize: '.85rem' }}>
        No server of the group&apos;s owner on its node is outside a group.{' '}
        <button className="btn btn--ghost btn--sm" onClick={() => setOpen(false)}>
          Close
        </button>
      </span>
    );
  }
  const parsed = parseStartAfterText(after);
  const ready = pick && SERVICE_NAME.test(serviceName) && !('error' in parsed);
  const add = async () => {
    if (!ready || 'error' in parsed) return;
    if (await onAdd({ deploymentId: pick, serviceName, startAfter: parsed.entries })) {
      setOpen(false);
      setPick('');
      setServiceName('');
      setAfter('');
    }
  };
  return (
    <div role="form" aria-label="Add an existing server" className="inline-form">
      <select
        className="select"
        aria-label="Server"
        value={pick}
        onChange={(e) => {
          setPick(e.target.value);
          const d = candidates.find((c) => c.id === e.target.value);
          if (d && !serviceName) setServiceName(suggestServiceName(d.name));
        }}
      >
        <option value="">Choose a server</option>
        {candidates.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      <input className="input mono" aria-label="Hostname" placeholder="hostname" value={serviceName} onChange={(e) => setServiceName(e.target.value)} />
      <input className="input mono" aria-label="Starts after" placeholder="starts after (optional)" value={after} onChange={(e) => setAfter(e.target.value)} />
      <button className="btn btn--primary btn--sm" disabled={!ready} onClick={() => void add()}>
        Add
      </button>
      <button className="btn btn--ghost btn--sm" onClick={() => setOpen(false)}>
        Cancel
      </button>
    </div>
  );
}
