import { useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  getCurrentUser,
  listAllDeployments,
  listDeployments,
  listGroups,
  setGroupOrder,
  listNodes,
  createGroup,
  stopDeployment,
  restartDeployment,
  startDeployment,
  bulkDeploymentAction,
  type BulkAction,
  type BulkResult,
  type CurrentUser,
  type DeploymentView,
  type NodeView,
  type ServerGroup,
} from '../api';
import { GroupBoxHead, JoinForm, MoveHandle, ServerBox, useBoxDrag, useGroupAction, useServerMoves, type MenuItem } from '../components/ServerGroups';
import { groupRows, moveBox, orderBoxes, UNASSIGNED_BOX } from '../groupView';
import { hasPermission } from '../platformAccess';
import { StatusBadge } from '../components/StatusBadge';
import { PlayerCount } from '../components/PlayerStatus';
import { isSuspended, suspensionNote } from '../suspension';
import { IconStop, IconRestart, IconPlay } from '../components/Icons';
import { useToast } from '../components/Toast';
import { formatRelative, isGameServer, serverKind, shortId } from '../format';
import { can, ROLE_LABELS, type ServerRole } from '../permissions';
import { Loading } from '../components/Loading';

// Servers: the live list of deployments. It polls the Orchestrator so status
// transitions (pending → running → stopped/crashed) show up on their own.
//
// The list is split into servers you own and servers shared with you (#178),
// because once other people's servers appear here "which of these are mine" is
// the first question. Control actions are gated on the role the API returns with
// each row, so the panel doesn't offer a button that would come back 403.
const POLL_MS = 3000;

/**
 * One page at a time (#237).
 *
 * The list used to render every server the caller could see and poll all of them
 * every three seconds. Fine with five; with two hundred it is two hundred rows
 * of live meters and a response that grows without bound.
 */
const PAGE_SIZE = 25;

const STATUSES = ['pending', 'running', 'stopped', 'crashed'] as const;

interface Selection {
  selected: Set<string>;
  toggle: (id: string) => void;
  toggleAll: (rows: DeploymentView[], on: boolean) => void;
}

interface ServerActions {
  stop: (id: string) => void;
  restart: (id: string) => void;
  start: (id: string) => void;
}

export function Servers() {
  // The query lives in the URL, so a filtered list is a link somebody can send,
  // and going back returns to what you were looking at rather than to everything.
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const status = params.get('status') ?? '';
  const offset = Number(params.get('offset') ?? 0) || 0;

  // The servers in no group, a page at a time: the Unassigned box.
  const [deployments, setDeployments] = useState<DeploymentView[] | null>(null);
  // Every group is its own box, holding its servers as full rows; the search
  // and status filter apply in every box.
  const [groups, setGroups] = useState<ServerGroup[]>([]);
  const [groupedRows, setGroupedRows] = useState<DeploymentView[]>([]);
  // The boxes' order as the account saved it (`GET /me`), changed by dragging.
  const [order, setOrder] = useState<string[] | undefined>(undefined);
  const [nodes, setNodes] = useState<NodeView[]>([]);
  const [newGroup, setNewGroup] = useState<{ name: string; nodeId: string } | null>(null);
  const [total, setTotal] = useState(0);
  const [me, setMe] = useState<CurrentUser | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  // Multi-select for bulk actions (#238). Ids, not rows, so a poll that replaces
  // the row objects does not drop the selection.
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkFailures, setBulkFailures] = useState<BulkResult[] | null>(null);
  const { toast } = useToast();
  const navigate = useNavigate();

  const load = useCallback(async () => {
    try {
      // A zero offset is the default; sending it would put `offset=0` on every
      // request and make "am I on the first page" a thing to parse rather than see.
      const [page, found, grouped] = await Promise.all([
        listDeployments({ q, status, grouped: false, limit: PAGE_SIZE, offset: offset || undefined }),
        // An orchestrator without groups answers 404: no groups, the list as before.
        listGroups().catch(() => []),
        listAllDeployments({ q, status, grouped: true }).catch(() => []),
      ]);
      setDeployments(page.items);
      setTotal(page.total);
      setGroups(Array.isArray(found) ? found : []);
      // An orchestrator that ignores `grouped` sends everyone; only members belong in a group box.
      setGroupedRows(Array.isArray(grouped) ? grouped.filter((d) => d.groupId) : []);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load deployments');
    }
  }, [q, status, offset]);

  useEffect(() => {
    void getCurrentUser()
      .then((user) => {
        setMe(user);
        setOrder((mine) => mine ?? user.groupOrder);
      })
      .catch(() => undefined);
    void listNodes()
      .then((n) => setNodes(Array.isArray(n) ? n : []))
      .catch(() => undefined);
    void load();
    const handle = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(handle);
  }, [load]);

  // A selection belongs to the rows you were looking at: changing the filter or
  // the page starts over, rather than acting on servers that are off-screen.
  useEffect(() => setSelected(new Set()), [q, status, offset]);

  // A server that disappeared (deleted, or no longer shared) leaves the selection.
  useEffect(() => {
    if (!deployments) return;
    setSelected((prev) => {
      const present = new Set([...deployments, ...groupedRows].map((d) => d.id));
      const kept = [...prev].filter((id) => present.has(id));
      return kept.length === prev.size ? prev : new Set(kept);
    });
  }, [deployments, groupedRows]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleAll = (rows: DeploymentView[], on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const d of rows) {
        if (on) next.add(d.id);
        else next.delete(d.id);
      }
      return next;
    });

  // Every selected server is sent; the API authorizes each one and answers for
  // each one, so a server this role cannot touch — or one already stopped — is
  // reported by name rather than quietly left out.
  const runBulk = async (action: BulkAction, verb: string) => {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBulkBusy(true);
    setBulkFailures(null);
    try {
      const outcome = await bulkDeploymentAction(action, ids);
      if (outcome.failed === 0) {
        toast(`${verb} requested for ${outcome.succeeded} server${outcome.succeeded === 1 ? '' : 's'}`, 'success');
      } else {
        toast(`${outcome.succeeded} of ${outcome.results.length} ${verb.toLowerCase()} requests succeeded`, outcome.succeeded ? 'info' : 'error');
      }
      setBulkFailures(outcome.failed ? outcome.results.filter((r) => !r.ok) : null);
      // Keep the failures selected so a retry is one click; drop what worked.
      setSelected(new Set(outcome.results.filter((r) => !r.ok).map((r) => r.id)));
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : `Bulk ${verb.toLowerCase()} failed`, 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const nameOf = (id: string) => [...(deployments ?? []), ...groupedRows].find((d) => d.id === id)?.name ?? id;

  // Changing a filter returns to the first page: staying on page four of a new
  // filter shows an empty list, which reads as a failure rather than as paging.
  const setQuery = (next: { q?: string; status?: string; offset?: number }) => {
    const merged = new URLSearchParams(params);
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined || value === '' || value === 0) merged.delete(key);
      else merged.set(key, String(value));
    }
    if (next.offset === undefined) merged.delete('offset');
    setParams(merged, { replace: true });
  };

  const filtering = Boolean(q || status);
  // Unassigned is paged; the group boxes hold every match.
  const serverCount = total + groupedRows.length;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const pageNumber = Math.floor(offset / PAGE_SIZE) + 1;

  const runAction = async (id: string, action: (id: string) => Promise<unknown>, verb: string) => {
    setPendingId(id);
    try {
      await action(id);
      toast(`Deployment ${verb} requested`, 'success');
      await load();
    } catch (e) {
      const message = e instanceof Error ? e.message : `Failed to ${verb} deployment`;
      setError(message);
      toast(message, 'error');
    } finally {
      setPendingId(null);
    }
  };

  const actions: ServerActions = {
    stop: (id) => void runAction(id, stopDeployment, 'stop'),
    restart: (id) => void runAction(id, restartDeployment, 'restart'),
    start: (id) => void runAction(id, startDeployment, 'start'),
  };

  // Ownership comes from the record, not from the role: a platform administrator
  // resolves to `owner` on every server, and calling all of them "mine" would be
  // misleading.
  const owned = useMemo(() => deployments?.filter((d) => !me || !d.userId || d.userId === me.id) ?? [], [deployments, me]);
  const shared = useMemo(() => deployments?.filter((d) => me && d.userId && d.userId !== me.id) ?? [], [deployments, me]);

  const nodeName = (id: string) => nodes.find((n) => n.id === id)?.name ?? id;

  // ── Boxes ──
  const boxes = orderBoxes(groups.map((g) => g.id), order);
  const reload = () => void load();
  const { busy: groupBusy, run: runGroup } = useGroupAction(reload);
  const moves = useServerMoves({ groups, canMove: hasPermission(me, 'nodes.manage'), nodeName, reload });
  const reorder = (id: string, index: number) => {
    const next = moveBox(boxes, id, index);
    if (next === boxes) return;
    setOrder(next);
    setGroupOrder(next).catch((e: unknown) => toast(e instanceof Error ? e.message : 'Could not save the order of the boxes', 'error'));
  };
  const drag = useBoxDrag((item, target, slot) => {
    if (item.kind === 'box') return reorder(item.id, slot ?? boxes.indexOf(target));
    const server = [...(deployments ?? []), ...groupedRows].find((d) => d.id === item.id);
    if (server) moves.request(server, target);
  });
  const boxMenu = (id: string): MenuItem[] => {
    const i = boxes.indexOf(id);
    const last = boxes.length - 1;
    return [
      ...(i > 0 ? [{ label: 'Top', onSelect: () => reorder(id, 0) }, { label: 'Up', onSelect: () => reorder(id, i - 1) }] : []),
      ...(i < last ? [{ label: 'Down', onSelect: () => reorder(id, i + 1) }, { label: 'Bottom', onSelect: () => reorder(id, last) }] : []),
    ];
  };
  const boxHandle = (id: string, name: string) => (
    <MoveHandle label={`Move box ${name}`} title="Drag to reorder, or click for Move to…" items={boxMenu(id)} drag={drag.handle({ kind: 'box', id })} tookClick={drag.tookClick} />
  );
  const rowHandle = (d: DeploymentView) => (
    <MoveHandle label={`Move ${d.name}`} title="Drag into another box, or click for Move to…" items={moves.destinations(d, boxes)} drag={drag.handle({ kind: 'server', id: d.id })} tookClick={drag.tookClick} />
  );
  // While a box is dragged, the boxes are drawn where they would end up (a preview of the drop).
  const shownBoxes = drag.dragging?.kind === 'box' && drag.slot !== null ? moveBox(boxes, drag.dragging.id, drag.slot) : boxes;
  // While a server is dragged over another box, that box shows where it would go.
  const draggedServer = drag.dragging?.kind === 'server' ? [...(deployments ?? []), ...groupedRows].find((d) => d.id === drag.dragging?.id) ?? null : null;
  const dropPreview = (id: string): ReactNode => {
    if (!draggedServer || drag.over !== id || (draggedServer.groupId ?? UNASSIGNED_BOX) === id) return null;
    const into = groups.find((g) => g.id === id);
    return (
      <p className="server-box__drop-preview" aria-hidden="true">
        <span className="mono">{draggedServer.name}</span> {into ? `joins ${into.name}` : 'leaves its group'}
      </p>
    );
  };
  const boxState = (id: string) => ({
    over: drag.dragging?.kind === 'server' && drag.over === id && (draggedServer?.groupId ?? UNASSIGNED_BOX) !== id,
    lifted: drag.dragging?.kind === 'box' && drag.dragging.id === id,
    boxProps: drag.box(id),
  });

  // The Unassigned box's inside: servers in no group, mine then shared, a page at a time.
  const unassigned: ReactNode = !deployments ? null : deployments.length === 0 ? (
    <div className="empty server-box__empty">
      {filtering ? (
        // "None yet" would be a lie here: they may have plenty.
        <>No servers match that search.</>
      ) : groups.length > 0 ? (
        <>No servers outside groups — drag one here to take it out of its group.</>
      ) : (
        <>
          No deployments yet. Create one from <strong>New Deployment</strong>.
        </>
      )}
    </div>
  ) : (
    <>
      {/* Headings only earn their space once there is a second section. */}
      {shared.length > 0 && <h2 className="server-box__sub">My servers</h2>}
      {owned.length > 0 ? (
        <ServerTable rows={owned} pendingId={pendingId} actions={actions} navigate={navigate} selection={{ selected, toggle, toggleAll }} label="my servers" handle={rowHandle} />
      ) : (
        <div className="empty server-box__empty">
          You don&apos;t own any servers yet — create one from <strong>New Deployment</strong>.
        </div>
      )}
      {shared.length > 0 && (
        <>
          <h2 className="server-box__sub">
            Shared with me
            <span className="subtle" style={{ fontWeight: 400, fontSize: '.82rem', marginLeft: 8 }}>
              Servers other people have given you access to
            </span>
          </h2>
          <ServerTable rows={shared} pendingId={pendingId} actions={actions} navigate={navigate} selection={{ selected, toggle, toggleAll }} label="shared servers" showRole handle={rowHandle} />
        </>
      )}
      {total > PAGE_SIZE && (
        <div className="server-box__pages">
          <button className="btn btn--secondary btn--sm" data-ripple disabled={offset === 0} onClick={() => setQuery({ offset: Math.max(0, offset - PAGE_SIZE) })}>
            Previous
          </button>
          <span className="subtle" style={{ fontSize: '.82rem' }}>
            Page {pageNumber} of {pageCount}
          </span>
          <button className="btn btn--secondary btn--sm" data-ripple disabled={offset + PAGE_SIZE >= total} onClick={() => setQuery({ offset: offset + PAGE_SIZE })}>
            Next
          </button>
        </div>
      )}
    </>
  );

  const submitGroup = async () => {
    if (!newGroup) return;
    try {
      const made = await createGroup({ name: newGroup.name.trim(), nodeId: newGroup.nodeId });
      toast(`Group ${made.name} created`, 'success');
      setNewGroup(null);
      navigate(`/groups/${made.id}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not create the group', 'error');
    }
  };

  return (
    <div className="page page--full">
      <div className="page__head">
        <h1 className="page__title">Servers</h1>
        <span className="live">
          <span className="live__dot" />
          Live
        </span>
      </div>

      <div className="servers-bar">
        <input
          className="input"
          type="search"
          value={q}
          onChange={(e) => setQuery({ q: e.target.value })}
          placeholder="Search by name"
          aria-label="Search servers by name"
        />
        <select
          className="select"
          value={status}
          onChange={(e) => setQuery({ status: e.target.value })}
          aria-label="Filter by status"
        >
          <option value="">Any status</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s[0].toUpperCase() + s.slice(1)}
            </option>
          ))}
        </select>
        {filtering && (
          <button className="btn btn--ghost btn--sm" data-ripple onClick={() => setQuery({ q: '', status: '' })}>
            Clear
          </button>
        )}
        {hasPermission(me, 'servers.create') && !newGroup && (
          <button className="btn btn--secondary btn--sm" data-ripple onClick={() => setNewGroup({ name: '', nodeId: nodes[0]?.id ?? '' })}>
            <span aria-hidden="true">+ </span>New group
          </button>
        )}
        {deployments && (
          <span className="subtle" style={{ fontSize: '.82rem', marginLeft: 'auto' }}>
            {serverCount === 0 ? 'No matches' : `${serverCount} server${serverCount === 1 ? '' : 's'}${filtering ? ' matching' : ''}`}
          </span>
        )}
      </div>

      {newGroup && (
        <div
          role="form"
          aria-label="New group"
          className="card inline-form"
          style={{ padding: '10px 14px', marginBottom: 'var(--space-4)' }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && newGroup.name.trim() && newGroup.nodeId) void submitGroup();
          }}
        >
          <input className="input" autoFocus aria-label="Group name" placeholder="Group name" value={newGroup.name} onChange={(e) => setNewGroup({ ...newGroup, name: e.target.value })} />
          <select className="select" aria-label="Node" value={newGroup.nodeId} onChange={(e) => setNewGroup({ ...newGroup, nodeId: e.target.value })}>
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </select>
          <span className="subtle" style={{ fontSize: '.82rem' }}>Every server in it runs on this node.</span>
          <button className="btn btn--primary btn--sm" data-ripple disabled={!newGroup.name.trim() || !newGroup.nodeId} onClick={() => void submitGroup()}>
            Create
          </button>
          <button className="btn btn--ghost btn--sm" onClick={() => setNewGroup(null)}>
            Cancel
          </button>
        </div>
      )}


      {selected.size > 0 && (
        <div
          role="toolbar"
          aria-label="Bulk actions"
          className="card"
          style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '10px 14px', marginBottom: 'var(--space-4)' }}
        >
          <strong style={{ fontSize: '.9rem' }}>{selected.size} selected</strong>
          <span style={{ flex: 1 }} />
          <button className="btn btn--secondary btn--sm" data-ripple disabled={bulkBusy} onClick={() => void runBulk('start', 'Start')}>
            <IconPlay size={15} />
            Start selected
          </button>
          <button className="btn btn--secondary btn--sm" data-ripple disabled={bulkBusy} onClick={() => void runBulk('restart', 'Restart')}>
            <IconRestart size={15} />
            Restart selected
          </button>
          <button className="btn btn--danger btn--sm" data-ripple disabled={bulkBusy} onClick={() => void runBulk('stop', 'Stop')}>
            {bulkBusy ? <span className="spinner" /> : <IconStop size={15} />}
            Stop selected
          </button>
          <button className="btn btn--ghost btn--sm" disabled={bulkBusy} onClick={() => setSelected(new Set())}>
            Clear selection
          </button>
        </div>
      )}

      {bulkFailures && bulkFailures.length > 0 && (
        <div role="alert" className="alert alert--error" style={{ marginBottom: 'var(--space-4)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
            <strong>
              {bulkFailures.length} server{bulkFailures.length === 1 ? '' : 's'} could not be changed
            </strong>
            <button className="btn btn--ghost btn--sm" onClick={() => setBulkFailures(null)} aria-label="Dismiss bulk failures">
              Dismiss
            </button>
          </div>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {bulkFailures.map((f) => (
              <li key={f.id}>
                <strong>{f.name ?? nameOf(f.id)}</strong> — {f.error ?? 'failed'}
              </li>
            ))}
          </ul>
        </div>
      )}

      {error && (
        <p role="alert" className="alert alert--error" style={{ marginBottom: 'var(--space-4)' }}>
          {error}
        </p>
      )}

      {!deployments ? (
        <div className="table-wrap">
          <Loading />
        </div>
      ) : (
        <div className="server-boxes">
          {shownBoxes.map((id) => {
            if (id === UNASSIGNED_BOX) {
              // While filtering, an empty Unassigned box only says so when nothing matched anywhere.
              if (filtering && deployments.length === 0 && groupedRows.length > 0) return null;
              return (
                <ServerBox key={id} label="Unassigned servers" head={<>{boxHandle(id, 'Unassigned')}<strong className="server-box__name">Unassigned</strong><span className="subtle">{total}</span></>} {...boxState(id)}>
                  {dropPreview(id)}
                  {unassigned}
                </ServerBox>
              );
            }
            const g = groups.find((x) => x.id === id);
            if (!g) return null;
            const rows = groupRows(g, groupedRows);
            if (filtering && rows.length === 0) return null;
            const joining = moves.pending?.group.id === g.id ? moves.pending : null;
            return (
              <ServerBox
                key={id}
                label={`Group ${g.name}`}
                head={<GroupBoxHead group={g} handle={boxHandle(id, g.name)} nodeName={nodeName} busy={groupBusy === g.id} run={(group, action) => void runGroup(group, action)} />}
                {...boxState(id)}
              >
                {dropPreview(id)}
                {joining && <JoinForm key={joining.server.id} pending={joining} nodeName={nodeName} onJoin={moves.join} onCancel={moves.cancel} />}
                {rows.length > 0 ? (
                  <ServerTable rows={rows} pendingId={pendingId} actions={actions} navigate={navigate} selection={{ selected, toggle, toggleAll }} label={`servers in ${g.name}`} showRole={rows.some((d) => me && d.userId && d.userId !== me.id)} handle={rowHandle} showHost />
                ) : (
                  <p className="subtle server-box__empty">
                    No servers yet — drag one here, or <Link to={`/groups/${g.id}`}>add one</Link>.
                  </p>
                )}
              </ServerBox>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ServerTable({
  rows,
  pendingId,
  actions,
  navigate,
  selection,
  label,
  showRole = false,
  handle,
  showHost = false,
}: {
  rows: DeploymentView[];
  pendingId: string | null;
  actions: ServerActions;
  navigate: (to: string) => void;
  selection: Selection;
  label: string;
  showRole?: boolean;
  /** The ⠿ that drags a row into another box, or opens its "Move to…" menu. */
  handle?: (d: DeploymentView) => ReactNode;
  /** A group's rows show each server's hostname in the group. */
  showHost?: boolean;
}) {
  const allOn = rows.length > 0 && rows.every((d) => selection.selected.has(d.id));
  const someOn = !allOn && rows.some((d) => selection.selected.has(d.id));
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th style={{ width: handle ? 58 : 36 }}>
              <input
                type="checkbox"
                aria-label={`Select all ${label}`}
                checked={allOn}
                ref={(el) => {
                  if (el) el.indeterminate = someOn;
                }}
                onChange={(e) => selection.toggleAll(rows, e.target.checked)}
              />
            </th>
            <th>Name</th>
            <th className="wide-only md-only">Image</th>
            <th className="wide-only">Node</th>
            <th>Status</th>
            {showRole && <th className="wide-only">Your role</th>}
            <th className="wide-only xwide-only">Container</th>
            <th className="wide-only lg-only">Created</th>
            <th>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="stagger">
          {rows.map((d, i) => {
            const role = d.role as ServerRole | undefined;
            const busy = pendingId === d.id;
            return (
              <tr key={d.id} style={{ ['--i']: Math.min(i, 12) } as CSSProperties} aria-selected={selection.selected.has(d.id)}>
                <td>
                  <span className="row-pick">
                    <input
                      type="checkbox"
                      aria-label={`Select ${d.name}`}
                      checked={selection.selected.has(d.id)}
                      onChange={() => selection.toggle(d.id)}
                    />
                    {handle?.(d)}
                  </span>
                </td>
                <td>
                  <span className="server-name">
                    <button className="name-btn" onClick={() => navigate(`/servers/${d.id}`)}>
                      {d.name}
                    </button>
                    <span className="server-kind">{serverKind(d)}</span>
                    {showHost && d.serviceName && (
                      <span className="mono server-host" title="Its hostname in the group">
                        {d.serviceName}
                      </span>
                    )}
                  </span>
                </td>
                <td className="mono wide-only md-only server-image" title={d.dockerImage}>
                  {d.dockerImage}
                </td>
                <td className="wide-only">{d.nodeId ?? '—'}</td>
                <td>
                  <StatusBadge status={d.status} suspended={isSuspended(d)} title={suspensionNote(d) ?? undefined} />
                  {/* Players, as the game reports them (#382). */}
                  {isGameServer(d) && <PlayerCount deploymentId={d.id} running={d.status === 'running'} />}
                </td>
                {showRole && <td className="subtle wide-only">{role ? ROLE_LABELS[role] : '—'}</td>}
                <td className="mono subtle wide-only xwide-only">{shortId(d.containerId)}</td>
                <td className="subtle tnum wide-only lg-only">{formatRelative(d.createdAt)}</td>
                <td>
                  <span className="actions server-actions">
                    {d.status === 'running' ? (
                      <>
                        {can(role, 'control.restart') && (
                          <button className="btn btn--secondary btn--sm" onClick={() => actions.restart(d.id)} disabled={busy} aria-label={`Restart ${d.name}`}>
                            <IconRestart size={15} />
                            <span className="btn__label">Restart</span>
                          </button>
                        )}
                        {can(role, 'control.stop') && (
                          <button className="btn btn--danger btn--sm" onClick={() => actions.stop(d.id)} disabled={busy} aria-label={`Stop ${d.name}`}>
                            {busy ? <span className="spinner" /> : <IconStop size={15} />}
                            <span className="btn__label">Stop</span>
                          </button>
                        )}
                        {/* A viewer sees the state but no controls, rather than
                            buttons that would come back refused. */}
                        {!can(role, 'control.stop') && !can(role, 'control.restart') && (
                          <span className="subtle" style={{ fontSize: '.82rem' }}>View only</span>
                        )}
                      </>
                    ) : d.status === 'pending' ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, color: 'var(--color-warning)', fontSize: '.82rem', fontWeight: 550 }}>
                        <span className="spinner" style={{ color: 'var(--color-warning)' }} />
                        placing…
                      </span>
                    ) : can(role, 'control.start') ? (
                      <button className="btn btn--secondary btn--sm" onClick={() => actions.start(d.id)} disabled={busy} aria-label={`Start ${d.name}`}>
                        {busy ? <span className="spinner" /> : <IconPlay size={15} />}
                        <span className="btn__label">Start</span>
                      </button>
                    ) : (
                      <span className="subtle" style={{ fontSize: '.82rem' }}>View only</span>
                    )}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
