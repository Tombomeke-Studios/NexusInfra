import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import {
  addGroupMember,
  getDeployment,
  getGroup,
  groupAction,
  migrateDeployment,
  removeGroupMember,
  type DeploymentDetail,
  type DeploymentView,
  type GroupAction,
  type GroupMember,
  type HealthStatus,
  type ServerGroup,
  type StartAfterEntry,
} from '../api';
import { boxSlot, dropPlan, portsLabel, runLine, runningCount, suggestServiceName, UNASSIGNED_BOX } from '../groupView';
import { StatusBadge } from './StatusBadge';
import { StartAfterPicker } from './StartAfterPicker';
import { useOutsideRangeOverride } from './PortRangeOverride';
import { IconPlay, IconRestart, IconStop } from './Icons';
import { useToast } from './Toast';

// Container groups' shared pieces (badges, Start/Stop, a member's line) and
// the Servers page's boxes. The buttons follow the group's `allowed`, which the
// API works out from the caller's role on every member.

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

// ── The Servers page as boxes ────────────────────────────────────────────
// One box per group and one called Unassigned, in the person's saved order.
// Boxes are dragged by their ⠿ handle to reorder; a server is dragged by its
// own ⠿ into another box, with pointer events for mouse, pen and finger alike:
// a see-through copy follows the pointer, the boxes show where a box would land,
// and a box a server is dragged over shows that it would join. A tap or click
// on a handle opens its "Move to…" menu instead, which is also the keyboard's way.

/** What is being dragged: a server row or a whole box. */
export type DragItem = { kind: 'server'; id: string } | { kind: 'box'; id: string };

/** How far a pointer moves before a press on a handle becomes a drag rather than a click or tap. */
const DRAG_SLOP = 6;
/** Within this many pixels of the window's top or bottom edge a drag scrolls the page. */
const SCROLL_EDGE = 60;

export interface DragHandleProps {
  draggable: boolean;
  onPointerDown: (e: PointerEvent<HTMLElement>) => void;
}

/**
 * A see-through copy of a row or box that follows the pointer. A table row is
 * copied into a table of its own with each cell's width kept, or the copy
 * would collapse to its text.
 */
function makeGhost(source: HTMLElement, x: number, y: number): { el: HTMLElement; dx: number; dy: number } {
  const rect = source.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'drag-ghost';
  el.setAttribute('aria-hidden', 'true');
  el.style.width = `${rect.width}px`;
  if (source.tagName === 'TR') {
    const table = document.createElement('table');
    table.className = 'table';
    const body = document.createElement('tbody');
    const row = source.cloneNode(true) as HTMLTableRowElement;
    Array.from(source.children).forEach((cell, i) => {
      const copy = row.children[i] as HTMLElement | undefined;
      if (copy) copy.style.width = `${(cell as HTMLElement).getBoundingClientRect().width}px`;
    });
    body.appendChild(row);
    table.appendChild(body);
    el.appendChild(table);
  } else {
    el.appendChild(source.cloneNode(true));
  }
  // Nothing in the copy may be focused or announced.
  el.querySelectorAll('a, button, input, select').forEach((n) => n.setAttribute('tabindex', '-1'));
  document.body.appendChild(el);
  const dx = x - rect.left;
  const dy = y - rect.top;
  el.style.transform = `translate(${x - dx}px, ${y - dy}px)`;
  return { el, dx, dy };
}

/**
 * Drag state for the page. One way for mouse, pen and finger (pointer events):
 * a see-through copy follows the pointer and the original fades; `over` is the
 * box under the pointer, and for a box being moved `slot` is where it would
 * land among the others (measured from where they stood when the drag began,
 * so the preview moving them does not move the target). A click or tap that
 * never moved opens the handle's menu instead.
 */
export function useBoxDrag(onDrop: (item: DragItem, boxId: string, slot: number | null) => void) {
  const [dragging, setDragging] = useState<DragItem | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [slot, setSlot] = useState<number | null>(null);
  const drop = useRef(onDrop);
  drop.current = onDrop;
  // A drag ends with a pointerup on or near the handle, which may also click it.
  const swallowClick = useRef(false);

  const handle = (item: DragItem): DragHandleProps => ({
    draggable: false,
    onPointerDown: (e) => {
      if (e.button !== 0) return;
      const handleEl = e.currentTarget;
      const startX = e.clientX;
      const startY = e.clientY;
      let ghost: ReturnType<typeof makeGhost> | null = null;
      let source: HTMLElement | null = null;
      let target: string | null = null;
      let targetSlot: number | null = null;
      // Where the other boxes' middles were when the drag began, in page coordinates.
      let middles: number[] = [];
      let lastY = startY;
      let scrolling = 0;

      const place = (x: number, y: number) => {
        if (ghost) ghost.el.style.transform = `translate(${x - ghost.dx}px, ${y - ghost.dy}px)`;
        const boxEl = document.elementFromPoint?.(x, y)?.closest<HTMLElement>('[data-box]');
        target = boxEl?.dataset.box ?? null;
        if (item.kind === 'box') {
          targetSlot = boxSlot(middles, y + window.scrollY);
          setSlot(targetSlot);
        }
        setOver(target);
      };
      const scroll = () => {
        const h = window.innerHeight;
        const step = lastY < SCROLL_EDGE ? -12 : lastY > h - SCROLL_EDGE ? 12 : 0;
        if (step) {
          window.scrollBy(0, step);
          place(lastX, lastY);
        }
        scrolling = requestAnimationFrame(scroll);
      };
      let lastX = startX;

      const move = (ev: globalThis.PointerEvent) => {
        lastX = ev.clientX;
        lastY = ev.clientY;
        if (!ghost) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_SLOP) return;
          source = handleEl.closest<HTMLElement>('tr, .server-box');
          if (!source) return;
          middles = Array.from(document.querySelectorAll<HTMLElement>('[data-box]'))
            .filter((b) => !(item.kind === 'box' && b.dataset.box === item.id))
            .map((b) => {
              const r = b.getBoundingClientRect();
              return r.top + window.scrollY + r.height / 2;
            });
          ghost = makeGhost(source, startX, startY);
          source.classList.add('is-drag-source');
          document.body.classList.add('is-dragging');
          setDragging(item);
          scrolling = requestAnimationFrame(scroll);
        }
        ev.preventDefault();
        place(ev.clientX, ev.clientY);
      };
      const stop = (ev: globalThis.PointerEvent) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', stop);
        window.removeEventListener('pointercancel', stop);
        if (!ghost) return;
        cancelAnimationFrame(scrolling);
        ghost.el.remove();
        source?.classList.remove('is-drag-source');
        document.body.classList.remove('is-dragging');
        swallowClick.current = true;
        setTimeout(() => (swallowClick.current = false), 400);
        if (ev.type === 'pointerup' && target) drop.current(item, target, targetSlot);
        setDragging(null);
        setOver(null);
        setSlot(null);
      };
      window.addEventListener('pointermove', move, { passive: false });
      window.addEventListener('pointerup', stop);
      window.addEventListener('pointercancel', stop);
    },
  });

  const box = (boxId: string) => ({ 'data-box': boxId });

  /** True once, right after a finger drag, so the handle's click does not open its menu. */
  const tookClick = () => {
    if (!swallowClick.current) return false;
    swallowClick.current = false;
    return true;
  };

  return { dragging, over, slot, handle, box, tookClick };
}

export interface MenuItem {
  label: string;
  onSelect: () => void;
  /** Why it cannot be chosen; shown under the label. */
  refused?: string;
}

/** The ⠿ handle: drag it, or click / tap it for a "Move to…" menu. */
export function MoveHandle({ label, title, items, drag, tookClick }: { label: string; title: string; items: MenuItem[]; drag: DragHandleProps; tookClick: () => boolean }) {
  const [at, setAt] = useState<{ top: number; left: number; above: number } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // Without room under the handle, the menu opens above it instead.
  useLayoutEffect(() => {
    const el = menu.current;
    if (!at || !el) return;
    const height = el.getBoundingClientRect().height;
    if (at.top + height > window.innerHeight - 8) el.style.top = `${Math.max(8, at.above - height - 4)}px`;
  }, [at]);
  useEffect(() => {
    if (!at) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (e.type === 'pointerdown' && (menu.current?.contains(e.target as Node) || ref.current?.contains(e.target as Node))) return;
      setAt(null);
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [at]);
  const toggle = () => {
    if (tookClick()) return;
    if (at) return setAt(null);
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    setAt({ top: r.bottom + 4, above: r.top, left: Math.max(8, Math.min(r.left, window.innerWidth - 248)) });
  };
  return (
    <>
      <span
        ref={ref}
        role="button"
        tabIndex={0}
        className="drag-handle"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={Boolean(at)}
        title={title}
        {...drag}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle();
          }
        }}
      >
        ⠿
      </span>
      {at &&
        createPortal(
          <div ref={menu} role="menu" aria-label={label} className="move-menu" style={{ top: at.top, left: at.left }}>
            <div className="move-menu__title">Move to…</div>
            {items.length === 0 && <div className="move-menu__none subtle">Nowhere else to go</div>}
            {items.map((item) => (
              <button
                key={item.label}
                role="menuitem"
                className="move-menu__item"
                disabled={Boolean(item.refused)}
                onClick={() => {
                  setAt(null);
                  item.onSelect();
                }}
              >
                {item.label}
                {item.refused && <span className="move-menu__why">{item.refused}</span>}
              </button>
            ))}
          </div>,
          document.body
        )}
    </>
  );
}

/** A box on the Servers page: its head line, then whatever it holds. */
export function ServerBox({
  label,
  head,
  over,
  lifted,
  boxProps,
  children,
}: {
  label: string;
  head: ReactNode;
  over: boolean;
  lifted: boolean;
  boxProps: ReturnType<ReturnType<typeof useBoxDrag>['box']>;
  children: ReactNode;
}) {
  return (
    <section aria-label={label} className={`server-box${over ? ' server-box--over' : ''}${lifted ? ' server-box--lifted' : ''}`} {...boxProps}>
      <div className="server-box__head">{head}</div>
      {children}
    </section>
  );
}

/** A group box's head line: handle, name, 3/4 running, node, its run, Start/Stop. */
export function GroupBoxHead({ group, handle, nodeName, busy, run }: { group: ServerGroup; handle: ReactNode; nodeName: (id: string) => string; busy: boolean; run: (group: ServerGroup, action: GroupAction) => void }) {
  const line = runLine(group.run);
  return (
    <>
      {handle}
      <Link to={`/groups/${group.id}`} className="server-box__name">
        {group.name}
      </Link>
      <span className="subtle">{runningCount(group)}</span>
      <span className="subtle wide-only">{nodeName(group.nodeId)}</span>
      {group.status === 'partial' && <GroupStatusBadge status={group.status} />}
      {line && <span className="subtle server-box__run">{line}</span>}
      <span style={{ flex: 1 }} />
      {group.members.length > 0 && <GroupButtons group={group} busy={busy} run={run} />}
    </>
  );
}

/** A server on its way into a group: what the join form needs. */
export interface PendingJoin {
  server: DeploymentView;
  group: ServerGroup;
  /** It runs on another node and is moved to the group's first. */
  move: boolean;
}

/**
 * What dropping a server somewhere does, and the join form's submit. Taking
 * one out is at once, with Undo; joining asks its hostname and start order;
 * from another node it is moved there first, then joins.
 */
export function useServerMoves({ groups, canMove, nodeName, reload }: { groups: ServerGroup[]; canMove: boolean; nodeName: (id: string) => string; reload: () => void }) {
  const { toast } = useToast();
  const outsideRange = useOutsideRangeOverride();
  const [pending, setPending] = useState<PendingJoin | null>(null);
  const groupOf = (id: string | null | undefined) => (id ? groups.find((g) => g.id === id) : undefined);

  const takeOut = async (server: DeploymentView, from: ServerGroup) => {
    const member = from.members.find((m) => m.id === server.id);
    try {
      await removeGroupMember(from.id, server.id);
      reload();
      const undo = member?.serviceName
        ? {
            label: 'Undo',
            run: () =>
              void addGroupMember(from.id, { deploymentId: server.id, serviceName: member.serviceName as string, startAfter: member.startAfter })
                .then(reload)
                .catch((e: unknown) => toast(e instanceof Error ? e.message : `Could not put ${server.name} back`, 'error')),
          }
        : undefined;
      toast(`${server.name} left ${from.name}`, 'success', undefined, undo);
    } catch (e) {
      toast(e instanceof Error ? e.message : `Could not take ${server.name} out of ${from.name}`, 'error');
    }
  };

  /** What a drop or a "Move to…" pick asks for. */
  const request = (server: DeploymentView, target: string) => {
    const from = groupOf(server.groupId) ?? null;
    const group = target === UNASSIGNED_BOX ? UNASSIGNED_BOX : groupOf(target);
    if (!group) return;
    const plan = dropPlan(server, group, canMove, from);
    if (plan.kind === 'none') return;
    if (plan.kind === 'refused') return toast(`${server.name} cannot go there: ${plan.reason}`, 'error');
    if (plan.kind === 'leave') return void (from && takeOut(server, from));
    setPending({ server, group: group as ServerGroup, move: plan.kind === 'move' });
  };

  /** Where a server could go, for its "Move to…" menu. */
  const destinations = (server: DeploymentView, order: string[]): MenuItem[] => {
    const from = groupOf(server.groupId) ?? null;
    return order.flatMap((id) => {
      const group = id === UNASSIGNED_BOX ? UNASSIGNED_BOX : groupOf(id);
      if (!group) return [];
      const plan = dropPlan(server, group, canMove, from);
      if (plan.kind === 'none') return [];
      return [{ label: group === UNASSIGNED_BOX ? 'Unassigned' : group.name, onSelect: () => request(server, id), refused: plan.kind === 'refused' ? plan.reason : undefined }];
    });
  };

  /** Wait for a move to land, then join; the page has to stay open for the second half. */
  const joinWhenMoved = async (server: DeploymentView, group: ServerGroup, serviceName: string, startAfter: StartAfterEntry[]) => {
    const began = Date.now();
    while (Date.now() - began < 60 * 60_000) {
      await new Promise((r) => setTimeout(r, 3000));
      let now: DeploymentDetail;
      try {
        now = await getDeployment(server.id);
      } catch {
        continue;
      }
      if (now.migrating) continue;
      if (now.nodeId !== group.nodeId) {
        // Not moving and not there: the move failed, and Activity says why.
        if (Date.now() - began > 10_000) return toast(`${server.name} was not moved to ${nodeName(group.nodeId)} — see its Activity`, 'error');
        continue;
      }
      try {
        const done = await addGroupMember(group.id, { deploymentId: server.id, serviceName, startAfter });
        toast(done.note ?? `${server.name} moved and joined ${group.name} as ${serviceName}`, 'success');
      } catch (e) {
        toast(e instanceof Error ? e.message : `${server.name} moved, but could not join ${group.name}`, 'error');
      }
      return reload();
    }
  };

  /** The join form's submit: resolves to an error to show in the form, or null when done. */
  const join = async (serviceName: string, startAfter: StartAfterEntry[]): Promise<string | null> => {
    if (!pending) return null;
    const { server, group, move } = pending;
    const from = groupOf(server.groupId);
    const member = from?.members.find((m) => m.id === server.id);
    try {
      if (from) await removeGroupMember(from.id, server.id);
    } catch (e) {
      return e instanceof Error ? e.message : `Could not take ${server.name} out of ${from?.name}`;
    }
    // Back where it was when the second half fails, so a failed move changes nothing.
    const putBack = async () => {
      if (from && member?.serviceName) await addGroupMember(from.id, { deploymentId: server.id, serviceName: member.serviceName, startAfter: member.startAfter }).catch(() => undefined);
    };
    try {
      if (move) {
        try {
          await migrateDeployment(server.id, group.nodeId);
        } catch (e) {
          const answer = await outsideRange(e);
          if (!answer.retry) {
            await putBack();
            return answer.message ?? 'Could not start the move';
          }
          await migrateDeployment(server.id, group.nodeId, true);
        }
        setPending(null);
        toast(`Moving ${server.name} to ${nodeName(group.nodeId)} — it joins ${group.name} once there; keep this page open`, 'info', 'Moving');
        void joinWhenMoved(server, group, serviceName, startAfter);
        reload();
        return null;
      }
      const done = await addGroupMember(group.id, { deploymentId: server.id, serviceName, startAfter });
      setPending(null);
      toast(done.note ?? `${server.name} joined ${group.name} as ${serviceName}`, 'success');
      reload();
      return null;
    } catch (e) {
      await putBack();
      reload();
      return e instanceof Error ? e.message : `Could not add ${server.name} to ${group.name}`;
    }
  };

  return { pending, request, destinations, join, cancel: () => setPending(null) };
}

/** Hostname and start order for a server joining a group, in the group's box. */
export function JoinForm({ pending, nodeName, onJoin, onCancel }: { pending: PendingJoin; nodeName: (id: string) => string; onJoin: (serviceName: string, startAfter: StartAfterEntry[]) => Promise<string | null>; onCancel: () => void }) {
  const { server, group, move } = pending;
  const [host, setHost] = useState(() => suggestServiceName(server.name));
  const [after, setAfter] = useState<StartAfterEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = server.status === 'running' || server.status === 'pending';
  const submit = async () => {
    setBusy(true);
    setError(await onJoin(host.trim(), after));
    setBusy(false);
  };
  return (
    <div
      role="form"
      aria-label={`Add ${server.name} to ${group.name}`}
      className="inline-form server-box__join"
      onKeyDown={(e) => {
        if (e.key === 'Enter' && host.trim() && !busy && !(move && running)) void submit();
        if (e.key === 'Escape') onCancel();
      }}
    >
      <span>
        Add <strong>{server.name}</strong> as
      </span>
      <input className="input mono" autoFocus aria-label="Hostname in the group" value={host} onChange={(e) => setHost(e.target.value)} />
      <StartAfterPicker members={group.members} value={after} onChange={setAfter} />
      {move && (
        <p className="subtle server-box__note">
          It runs on {nodeName(server.nodeId ?? '')}, so it is moved to {nodeName(group.nodeId)} first: its data and backups are copied there, then removed from {nodeName(server.nodeId ?? '')}.{' '}
          {running ? <strong>Stop it first — a running server cannot be moved.</strong> : 'It stays stopped while it moves.'}
        </p>
      )}
      {error && (
        <p role="alert" className="alert alert--error server-box__note">
          {error}
        </p>
      )}
      <span className="server-box__join-actions">
        <button className="btn btn--primary btn--sm" disabled={!host.trim() || busy || (move && running)} onClick={() => void submit()}>
          {busy ? <span className="spinner" /> : null}
          {move ? 'Move and add' : 'Add'}
        </button>
        <button className="btn btn--ghost btn--sm" onClick={onCancel}>
          Cancel
        </button>
      </span>
    </div>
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
