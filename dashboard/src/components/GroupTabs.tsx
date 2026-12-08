import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createGroupBackup,
  createGroupSchedule,
  deleteGroupBackup,
  deleteGroupSchedule,
  groupAction,
  listGroupBackups,
  listGroupSchedules,
  restoreGroupBackup,
  runGroupSchedule,
  setGroupEnv,
  streamLogs,
  streamStats,
  updateGroupSchedule,
  type GroupBackup,
  type GroupMember,
  type GroupSchedule,
  type GroupScheduleAction,
  type ServerGroup,
} from '../api';
import { describeCron } from '../schedulePicker';
import { envRowProblems, rowsFromEnv, rowsToEnv, type EnvRow } from '../envFile';
import { EnvEditor } from './EnvEditor';
import { ScheduleForm, type NewSchedule } from './ScheduleForm';
import { formatBytes, formatRelative } from '../format';
import { useDialog } from './Dialog';
import { useToast } from './Toast';
import { chipColor, inStartOrder, LIVE_STATS_CAP, LOG_LINES_KEPT, sumLiveStats, type LiveSample } from '../groupView';
import { cpuCard, memoryCard, networkCard, type StatCard } from '../statsView';
import { GroupHistoryCard } from './HistoryChart';
import { InfoHint } from './InfoHint';

// The group page's extra tabs (GroupDetail.tsx): the whole group's stats,
// logs, backups, schedules and shared variables. Each reuses what a server's
// own tab does, over every member; what may be done comes from `allowed`.

const running = (m: GroupMember) => m.status === 'running';

// ── Stats ───────────────────────────────────────────────────────────────────

/**
 * Live figures: every running member's own stats stream (at most
 * LIVE_STATS_CAP), added up, then one line per server. Stored history below.
 */
export function GroupStatsTab({ group }: { group: ServerGroup }) {
  const watched = inStartOrder(group.members).filter(running).slice(0, LIVE_STATS_CAP);
  const ids = watched.map((m) => m.id).join(',');
  const [live, setLive] = useState<Record<string, LiveSample>>({});

  useEffect(() => {
    setLive({});
    if (!ids) return;
    const ctrl = new AbortController();
    for (const id of ids.split(',')) {
      // Network counters are cumulative — a rate from consecutive samples, as a server's page.
      let prev: { totalKb: number; t: number } | null = null;
      streamStats(
        id,
        (sample) => {
          const now = Date.now();
          const totalKb = sample.rxKb + sample.txKb;
          const netKb = prev && now > prev.t ? Math.max(0, Math.round(((totalKb - prev.totalKb) / (now - prev.t)) * 1000)) : 0;
          prev = { totalKb, t: now };
          setLive((l) => ({ ...l, [id]: { sample, netKb } }));
        },
        ctrl.signal
      )
        .catch(() => undefined)
        // A stream that ended sends nothing more: its last figures must not stay as if live.
        .finally(() => {
          if (ctrl.signal.aborted) return;
          setLive((l) => {
            const next = { ...l };
            delete next[id];
            return next;
          });
        });
    }
    return () => ctrl.abort();
  }, [ids]);

  const total = sumLiveStats(Object.values(live));
  const runningCount = group.members.filter(running).length;
  return (
    <>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 10 }}>
        Now
        <InfoHint text={`Every running server's live figures, added up. A limit counts only when every server has one.${runningCount > LIVE_STATS_CAP ? ` The first ${LIVE_STATS_CAP} running servers are shown.` : ''}`} label="Live stats help" />
      </strong>
      {watched.length === 0 ? (
        <p className="subtle" style={{ margin: '0 0 18px', fontSize: '.88rem' }}>No server in this group is running.</p>
      ) : (
        <>
          <div className="group-stats">
            <Stat label="CPU" card={total ? cpuCard(total.cpuPercent, undefined, total.cpuLimitCores) : null} />
            <Stat label="Memory" card={total ? memoryCard(total.memUsedMb, total.memLimitMb, total.memLimited) : null} />
            <Stat label="Network" card={total ? networkCard(total.netKb, total.rxKb, total.txKb) : null} />
          </div>
          <ul className="group-rows" aria-label="Per server">
            {watched.map((m) => {
              const s = live[m.id];
              return (
                <li key={m.id} className="group-row tnum">
                  <span className="mono group-row__main" style={{ fontWeight: 600, minWidth: '8ch' }}>{m.serviceName}</span>
                  {s ? (
                    <span className="subtle">
                      {cpuCard(s.sample.cpuPercent, s.sample.onlineCpus, s.sample.cpuLimitCores).value} · {memoryCard(s.sample.memUsedMb, s.sample.memLimitMb, s.sample.memLimited).value} ·{' '}
                      {networkCard(s.netKb, s.sample.rxKb, s.sample.txKb).value}
                    </span>
                  ) : (
                    <span className="subtle">waiting for figures…</span>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      <GroupHistoryCard groupId={group.id} />
    </>
  );
}

function Stat({ label, card }: { label: string; card: StatCard | null }) {
  return (
    <div className="group-stat">
      <div className="group-stat__label">{label}</div>
      <div className="group-stat__value tnum">{card?.value ?? '—'}</div>
      {card?.note && <div className="group-stat__note tnum">{card.note}</div>}
    </div>
  );
}

// ── Logs ────────────────────────────────────────────────────────────────────

interface GroupLogLine {
  seq: number;
  member: string;
  text: string;
}

/**
 * The running members' own log streams (at most LIVE_STATS_CAP), merged as they
 * arrive, each line tagged with its server. A box per server shows or hides its
 * lines; the streams stay open, so turning one back on shows what came meanwhile.
 */
export function GroupLogsTab({ group }: { group: ServerGroup }) {
  const ordered = inStartOrder(group.members);
  const watched = ordered.filter(running).slice(0, LIVE_STATS_CAP);
  const ids = watched.map((m) => m.id).join(',');
  const [lines, setLines] = useState<GroupLogLine[]>([]);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const seq = useRef(0);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setLines([]);
    if (!ids) return;
    const ctrl = new AbortController();
    const add = (member: string, text: string) => setLines((ls) => [...ls, { seq: seq.current++, member, text }].slice(-LOG_LINES_KEPT));
    for (const id of ids.split(',')) {
      streamLogs(id, (text) => add(id, text), ctrl.signal)
        .then(() => !ctrl.signal.aborted && add(id, '— its log stream ended —'))
        .catch(() => !ctrl.signal.aborted && add(id, '— its log stream is unavailable —'));
    }
    return () => ctrl.abort();
  }, [ids]);

  const shown = lines.filter((l) => !hidden.has(l.member));
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown.length]);

  const colorOf = new Map(ordered.map((m, i) => [m.id, chipColor(i)]));
  const nameOf = new Map(ordered.map((m) => [m.id, m.serviceName ?? m.name]));
  const toggle = (id: string) =>
    setHidden((h) => {
      const next = new Set(h);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  if (!watched.length) return <p className="subtle" style={{ fontSize: '.88rem' }}>No server in this group is running, so there is no output to stream.</p>;
  return (
    <>
      <div role="group" aria-label="Servers shown" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', marginBottom: 8, fontSize: '.86rem' }}>
        {watched.map((m) => (
          <label key={m.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" checked={!hidden.has(m.id)} onChange={() => toggle(m.id)} />
            <span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: 2, background: colorOf.get(m.id) }} />
            <span className="mono">{m.serviceName}</span>
          </label>
        ))}
      </div>
      <div ref={box} tabIndex={0} role="log" aria-label="Group output" aria-live="off" style={{ background: '#0a0e16', border: '1px solid var(--color-border)', borderRadius: 'var(--radius)', padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: '.8rem', lineHeight: 1.6, height: 380, overflowY: 'auto' }}>
        {shown.map((l) => (
          <div key={l.seq} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: '#c9d1d9' }}>
            <span style={{ color: colorOf.get(l.member) }}>{nameOf.get(l.member)}</span> {l.text}
          </div>
        ))}
      </div>
    </>
  );
}

// ── Backups ─────────────────────────────────────────────────────────────────

/** How many backups a group keeps (the orchestrator's GROUP_BACKUPS_KEPT). */
const GROUP_BACKUPS_KEPT = 5;

/**
 * Back up every server at once, and restore them together: one line per
 * backup (when, size, servers, Restore, Delete); a failed one says which server.
 */
export function GroupBackupsTab({ group, onRun }: { group: ServerGroup; onRun: () => void }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [backups, setBackups] = useState<GroupBackup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canRestore = group.allowed.start && group.allowed.stop;
  const busyRun = group.run?.state === 'running';

  const load = useCallback(async () => {
    try {
      setBackups(await listGroupBackups(group.id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the backups');
    }
  }, [group.id]);
  useEffect(() => void load(), [load]);

  const takeNow = async () => {
    setBusy(true);
    try {
      const b = await createGroupBackup(group.id);
      toast(b.status === 'failed' ? `Backed up only partly: ${b.note}` : 'Every server is backed up', b.status === 'failed' ? 'error' : 'success', 'Backups');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Backup failed', 'error', 'Backups');
    } finally {
      setBusy(false);
      await load();
    }
  };
  const restore = async (b: GroupBackup) => {
    const ok = await confirm({
      title: `Restore ${group.name} from ${new Date(b.createdAt).toLocaleString()}?`,
      message: "Each server's data is replaced by its part of this backup, then the group restarts in start order. Anything changed since is lost.",
      confirmLabel: 'Restore',
      danger: true,
    });
    if (!ok) return;
    try {
      await restoreGroupBackup(group.id, b.id);
      toast('Restoring — the run line above follows it', 'info', 'Backups');
      onRun();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Restore failed', 'error', 'Backups');
    }
  };
  const remove = async (b: GroupBackup) => {
    if (!(await confirm({ title: 'Delete this backup?', message: `Every server's part of it is deleted.`, confirmLabel: 'Delete', danger: true }))) return;
    try {
      await deleteGroupBackup(group.id, b.id);
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Delete failed', 'error', 'Backups');
    }
  };

  const nameOf = new Map(group.members.map((m) => [m.id, m.serviceName ?? m.name]));
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
        <strong style={{ fontSize: '.92rem' }}>
          Backups
          <InfoHint text={`One backup of every server, taken together. The group keeps its newest ${GROUP_BACKUPS_KEPT}; they do not count against a server's own backups. A restore puts every server back, then restarts the group in start order.`} label="Group backups help" />
        </strong>
        <button className="btn btn--primary btn--sm" data-ripple disabled={busy || busyRun} onClick={() => void takeNow()} style={{ marginLeft: 'auto' }}>
          {busy ? 'Backing up…' : 'Back up now'}
        </button>
      </div>
      {error && <p role="alert" className="alert alert--error">{error}</p>}
      {backups && backups.length === 0 && <p className="subtle" style={{ fontSize: '.88rem' }}>No group backups yet.</p>}
      <ul className="group-rows" aria-label="Group backups">
        {backups?.map((b) => (
          <li key={b.id} className="group-row">
            <span className="group-row__main" title={new Date(b.createdAt).toLocaleString()}>
              {formatRelative(b.createdAt)}
              <span className="subtle tnum">
                {' '}
                · {formatBytes(b.sizeBytes)} · {b.parts.length === 1 ? '1 server' : `${b.parts.length} servers`}
                {b.createdBy === 'schedule' ? ' · scheduled' : ''}
              </span>
            </span>
            {b.status !== 'ready' && (
              <span className={b.status === 'failed' ? 'badge badge--danger' : 'badge'} title={b.note ?? undefined}>
                {b.status === 'failed' ? 'partly failed' : 'taking…'}
              </span>
            )}
            {b.status === 'failed' && b.note && <InfoHint text={b.note} label="Why it failed" />}
            <span className="server-group__actions">
              {canRestore && b.status !== 'running' && b.parts.length > 0 && (
                <button className="btn btn--ghost btn--sm" disabled={busyRun} onClick={() => void restore(b)} aria-label={`Restore the backup of ${formatRelative(b.createdAt)}`} title={b.parts.map((p) => nameOf.get(p.deploymentId) ?? 'a server no longer in the group').join(', ')}>
                  Restore
                </button>
              )}
              <button className="btn btn--ghost btn--sm" onClick={() => void remove(b)} aria-label={`Delete the backup of ${formatRelative(b.createdAt)}`}>
                Delete
              </button>
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

// ── Schedules ───────────────────────────────────────────────────────────────

const GROUP_SCHEDULE_ACTIONS: { value: GroupScheduleAction; label: string }[] = [
  { value: 'restart', label: 'Restart' },
  { value: 'stop', label: 'Stop' },
  { value: 'start', label: 'Start' },
  { value: 'backup', label: 'Back up' },
];
const actionLabel = (a: string) => GROUP_SCHEDULE_ACTIONS.find((x) => x.value === a)?.label ?? a;

/** The whole group on a schedule: ScheduleForm with the group's actions, then one line per schedule. */
export function GroupSchedulesTab({ group }: { group: ServerGroup }) {
  const { toast } = useToast();
  const [schedules, setSchedules] = useState<GroupSchedule[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setSchedules(await listGroupSchedules(group.id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the schedules');
    }
  }, [group.id]);
  useEffect(() => void load(), [load]);

  /** Do something to the list, toasting a refusal; reload either way. */
  const act = async (what: () => Promise<unknown>, done?: string): Promise<boolean> => {
    try {
      await what();
      if (done) toast(done, 'success', 'Schedule');
      return true;
    } catch (e) {
      toast(e instanceof Error ? e.message : 'That did not work', 'error', 'Schedule');
      return false;
    } finally {
      await load();
    }
  };
  const create = async (input: NewSchedule<GroupScheduleAction>) => {
    setBusy(true);
    try {
      return await act(() => createGroupSchedule(group.id, input), 'Schedule created');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 10 }}>
        Schedules
        <InfoHint text="Start, stop or restart the whole group in start order, or back every server up together, on a schedule. Times are in the time zone you pick." label="Group schedules help" />
      </strong>
      <ScheduleForm busy={busy} onCreate={create} actions={GROUP_SCHEDULE_ACTIONS} />
      {error && <p role="alert" className="alert alert--error">{error}</p>}
      {schedules && schedules.length === 0 && <p className="subtle" style={{ fontSize: '.88rem' }}>No group schedules yet.</p>}
      <ul className="group-rows" aria-label="Group schedules">
        {schedules?.map((s) => {
          const zone = (s.timezone || 'UTC').replace(/_/g, ' ');
          return (
            <li key={s.id} className="group-row">
              <span className="group-row__main">
                <strong>{s.name}</strong>
                <span className="subtle">
                  {' '}
                  · {actionLabel(s.action)} · {describeCron(s.cron) ?? s.cron} ({zone}){!s.enabled && ' · paused'}
                </span>
              </span>
              {s.lastRunAt && <InfoHint text={`Last run ${new Date(s.lastRunAt).toLocaleString()}`} label={`When ${s.name} last ran`} />}
              <span className="server-group__actions">
                <button className="btn btn--ghost btn--sm" onClick={() => void act(() => runGroupSchedule(group.id, s.id), `Ran ${s.name}`)}>
                  Run now
                </button>
                <button className="btn btn--ghost btn--sm" aria-pressed={!s.enabled} onClick={() => void act(() => updateGroupSchedule(group.id, s.id, { enabled: !s.enabled }))} aria-label={`${s.enabled ? 'Pause' : 'Resume'} ${s.name}`}>
                  {s.enabled ? 'Pause' : 'Resume'}
                </button>
                <button className="btn btn--ghost btn--sm" onClick={() => void act(() => deleteGroupSchedule(group.id, s.id))} aria-label={`Delete ${s.name}`}>
                  Delete
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

// ── Environment ─────────────────────────────────────────────────────────────

/**
 * Variables every server starts with. A server's own variable of the same name
 * wins. Editors get the values and EnvEditor; everyone else the names.
 */
export function GroupEnvironmentTab({ group, onSaved }: { group: ServerGroup; onSaved: () => void }) {
  const { toast } = useToast();
  const stored = group.env;
  const secretKeys = group.secretEnvKeys ?? [];
  const storedKey = JSON.stringify([stored ?? {}, secretKeys]);
  const initial = () => rowsFromEnv(stored ?? {}, secretKeys);
  const [rows, setRows] = useState<EnvRow[]>(initial);
  const [busy, setBusy] = useState(false);
  // A fresh load (after a save, or another tab's change) resets the editor.
  useEffect(() => {
    const [env, keys] = JSON.parse(storedKey) as [Record<string, string>, string[]];
    setRows(rowsFromEnv(env, keys));
  }, [storedKey]);

  const heading = (
    <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 10 }}>
      Shared variables
      <InfoHint text="Every server in the group starts with these. A server's own variable of the same name wins. A change applies the next time each server starts, or now with Save and restart group." label="Shared variables help" />
    </strong>
  );

  if (!group.allowed.edit || stored === undefined) {
    const names = group.envKeys ?? [];
    return (
      <>
        {heading}
        {names.length === 0 ? (
          <p className="subtle" style={{ fontSize: '.88rem' }}>No shared variables.</p>
        ) : (
          <ul className="group-rows" aria-label="Shared variables">
            {names.map((k) => (
              <li key={k} className="group-row mono">{k}</li>
            ))}
          </ul>
        )}
        <p className="subtle" style={{ fontSize: '.82rem' }}>Values are shown only to people who can edit every server in the group.</p>
      </>
    );
  }

  const next = rowsToEnv(rows);
  const dirty = JSON.stringify(next) !== JSON.stringify(rowsToEnv(initial()));
  const invalid = Object.keys(envRowProblems(rows)).length > 0;
  const anyRunning = group.members.some((m) => m.status === 'running' || m.status === 'pending');
  const canRestart = group.allowed.restart && anyRunning;

  const save = async (restart: boolean) => {
    setBusy(true);
    try {
      await setGroupEnv(group.id, next);
      if (restart) {
        // The group's restart stops every server, then starts it again: a new
        // container, so it starts with the new variables.
        await groupAction(group.id, 'restart');
        toast('Saved — the group is restarting with the new variables', 'success', 'Environment');
      } else {
        toast('Saved — each server uses them from its next start', 'success', 'Environment');
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save the variables', 'error', 'Environment');
    } finally {
      setBusy(false);
      onSaved();
    }
  };

  return (
    <>
      {heading}
      <div className="card" style={{ padding: '16px 18px' }}>
        <EnvEditor rows={rows} onChange={setRows} idPrefix="group-env" />
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--color-border)' }}>
          <button className="btn btn--primary btn--sm" data-ripple disabled={!dirty || invalid || busy} onClick={() => void save(false)}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          {canRestart && (
            <button className="btn btn--secondary btn--sm" data-ripple disabled={!dirty || invalid || busy || group.run?.state === 'running'} onClick={() => void save(true)}>
              Save and restart group
            </button>
          )}
          {dirty && !busy && (
            <button type="button" className="link-button" style={{ fontSize: '.84rem' }} onClick={() => setRows(initial())}>
              Discard
            </button>
          )}
        </div>
      </div>
    </>
  );
}
