import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useOutsideRangeOverride } from '../components/PortRangeOverride';
import { useNavigate, useParams } from 'react-router-dom';
import {
  getDeployment,
  startDeployment,
  stopDeployment,
  restartDeployment,
  deleteDeployment,
  updateDeployment,
  listEggs,
  variableApplies,
  killDeployment,
  streamLogs,
  streamStats,
  sendConsoleLine,
  listFiles,
  readFile,
  writeFile,
  uploadFile,
  makeDir,
  renamePath,
  deletePath,
  listDatabases,
  createDatabase,
  deleteDatabase,
  listBackups,
  createBackup,
  restoreBackup,
  deleteBackup,
  listSchedules,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  runSchedule,
  listSubusers,
  listDeploymentEvents,
  inviteSubuser,
  updateSubuserRole,
  removeSubuser,
  type ContainerStats,
  type DeploymentDetail,
  type DeploymentEvent,
  type Egg,
  type EggVariable,
  type FileEntry,
  type ServerDatabase,
  type DatabaseEngine,
  type ServerBackup,
  type ServerSchedule,
  type ImageStatus,
  setPrimaryPort,
  type NodeView,
  migrateDeployment,
  getCurrentUser,
  listNodes,
  type BackupRetention,
  setBackupRetention,
  downloadBackup,
  type ImageUpdateStatus,
  getImageStatus,
  updateImage,
  listTeams,
  setServerTeam,
  transferOwnership,
  type Team,
  type DeploymentDisk,
  getDeploymentDisk,
  type ServerSubuser,
  type SubuserRole,
  ApiError,
} from '../api';
import { isLegacyDatabase, lanConnection, serverConnection } from '../databaseView';
import { StatusBadge } from '../components/StatusBadge';
import { cpuCard, memoryCard, networkCard } from '../statsView';
import { ScheduleForm, type NewSchedule } from '../components/ScheduleForm';
import { describeCron } from '../schedulePicker';
import { PlayerStatus } from '../components/PlayerStatus';
import { isSuspended, suspensionNote } from '../suspension';
import { useToast } from '../components/Toast';
import { useDialog } from '../components/Dialog';
import { InfoHint } from '../components/InfoHint';
import { DangerZone, DangerAction } from '../components/DangerZone';
import { VersionSelect } from '../components/VersionSelect';
import { permissionsFor, ROLE_LABELS, type ServerPermission, type ServerRole } from '../permissions';
import { Terminal } from '../components/Terminal';
import { SftpDetails } from '../components/SftpDetails';
import { FolderUploadButtons, PendingSiteUpload, useWebRoot } from '../components/SiteUpload';
import { ResourcesEditor } from '../components/ResourcesEditor';
import { RunOptionsEditor } from '../components/RunOptionsEditor';
import { HealthBadge, MemberOfGroup } from '../components/ServerGroups';
import { ServerDomains } from '../components/ProxyCards';
import { formatBytes, formatRelative, isGameServer, parsePathList } from '../format';
import { Loading } from '../components/Loading';
import { ServerHistoryCard } from '../components/HistoryChart';
import { EnvEditor } from '../components/EnvEditor';
import { envRowProblems, rowsFromEnv, rowsToEnv, type EnvRow } from '../envFile';
import { hasPermission } from '../platformAccess';
import { RegistryLoginSelect, useRegistryLogins } from '../components/RegistryLoginSelect';

// Server detail — ported from the redesign, and now backed end to end: header
// actions, live stats, logs, terminal, files, databases, backups, schedules,
// subusers, network and startup all read or drive the real server. Nothing on
// this page invents a value; where data is unavailable it says so (#217, #218,
// #250, #251).
const TABS = ['console', 'stats', 'terminal', 'files', 'databases', 'backups', 'network', 'schedules', 'subusers', 'startup', 'activity', 'settings'] as const;
type Tab = (typeof TABS)[number];

// Which permission each tab needs (#178). A tab the caller cannot use is hidden
// rather than shown and refused. This mirrors the server-side matrix; the API
// enforces it regardless of what the panel decides to render.
const TAB_PERMISSION: Record<Tab, ServerPermission> = {
  console: 'server.logs',
  stats: 'server.stats',
  terminal: 'console.connect',
  files: 'file.read',
  databases: 'database.manage',
  backups: 'backup.manage',
  network: 'server.view',
  schedules: 'server.view',
  subusers: 'subuser.manage',
  startup: 'server.view',
  activity: 'server.view',
  settings: 'server.delete',
};

export function ServerDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [d, setD] = useState<DeploymentDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('console');

  const load = useCallback(async () => {
    try {
      setD(await getDeployment(id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load');
    }
  }, [id]);

  useEffect(() => {
    void load();
    const h = setInterval(() => void load(), 3000);
    return () => clearInterval(h);
  }, [load]);

  const act = async (fn: (id: string) => Promise<unknown>, verb: string) => {
    try {
      await fn(id);
      toast(`Deployment ${verb} requested`, 'success');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : `Failed to ${verb}`, 'error');
    }
  };

  // Kill is a force-terminate (SIGKILL), for a container that ignores Stop (#253).
  // It skips the graceful shutdown a server may need, so it asks first.
  const onKill = async () => {
    const ok = await confirm({
      title: `Force kill ${d?.name}?`,
      message: 'The process is terminated immediately, with no chance to save. Try Stop first — it asks the server to shut down properly.',
      confirmLabel: 'Force kill',
      danger: true,
    });
    if (!ok) return;
    await act(killDeployment, 'kill');
  };

  const onDelete = async () => {
    const ok = await confirm({
      title: `Delete ${d?.name}?`,
      message: 'This permanently removes the server, its files, its databases and its backups. It cannot be undone.',
      confirmLabel: 'Delete server',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteDeployment(id);
      toast('Server deleted', 'success', 'Deleted');
      navigate('/servers');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed to delete server', 'error');
    }
  };

  if (error) return <div className="page"><p role="alert" className="alert alert--error">{error}</p></div>;
  if (!d) return <div className="page"><Loading /></div>;

  const isGame = isGameServer(d);
  const running = d.status === 'running';
  // What this caller may do here. Absent on older responses, in which case
  // permissionsFor allows everything and the API remains the real gate.
  const allows = permissionsFor(d.role as ServerRole | undefined);
  const visibleTabs = TABS.filter((t) => allows(TAB_PERMISSION[t]));
  // The default tab may not be one this role can open, so fall back to the first
  // that is rather than rendering an empty panel.
  const activeTab = visibleTabs.includes(tab) ? tab : visibleTabs[0];

  return (
    <div className="page">
      <button className="btn btn--ghost btn--sm" data-ripple onClick={() => navigate('/servers')} style={{ marginBottom: 18 }}>
        ← All servers
      </button>

      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', marginBottom: 22 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <h1 style={{ fontSize: '1.5rem', overflow: 'hidden', textOverflow: 'ellipsis' }}>{d.name}</h1>
            <StatusBadge status={d.status} suspended={isSuspended(d)} />
            {running && <HealthBadge health={d.health} />}
          </div>
          <div className="mono" style={{ marginTop: 5, fontSize: '.85rem', color: 'var(--color-text-subtle)' }}>
            {isGame ? 'game server' : 'application'} · {d.dockerImage}
          </div>
          {d.groupId && <MemberOfGroup groupId={d.groupId} serviceName={d.serviceName} />}
          {suspensionNote(d) && (
            <p role="status" className="alert alert--warning" style={{ margin: '10px 0 0', fontSize: '.84rem' }}>
              {suspensionNote(d)}
            </p>
          )}
          {/* The site files chosen in the wizard, sent once the server runs. */}
          <PendingSiteUpload deploymentId={d.id} running={running} />
          {/* Who is on, and whether the game answers at all (#382). */}
          {isGame && <PlayerStatus deploymentId={d.id} running={running} />}
          {d.migrating && (
            <p role="status" className="alert" style={{ margin: '10px 0 0', fontSize: '.84rem' }}>
              <span className="spinner" style={{ marginRight: 8 }} />
              Moving to another node — its data and backups are being copied. Start is unavailable until it is done.
            </p>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {running ? (
            <>
              {allows('control.restart') && <button className="btn btn--secondary" data-ripple onClick={() => act(restartDeployment, 'restart')}>Restart</button>}
              {allows('control.stop') && (
                <>
                  <button className="btn btn--danger" data-ripple data-burst="danger" onClick={() => act(stopDeployment, 'stop')}>Stop</button>
                  <button className="btn btn--secondary" data-ripple onClick={onKill}>Kill</button>
                </>
              )}
            </>
          ) : (
            allows('control.start') && <button className="btn btn--secondary" data-ripple data-burst="success" onClick={() => act(startDeployment, 'start')}>Start</button>
          )}
          {/* Say plainly whose server this is when it isn't yours — what you can
              do here follows from that role. */}
          {d.role && d.role !== 'owner' && (
            <span className="subtle" style={{ alignSelf: 'center', fontSize: '.82rem' }} title="Shared with you — what you can do here depends on this role">
              Your role: {ROLE_LABELS[d.role as ServerRole]}
            </span>
          )}
        </div>
      </div>

      {/* Resource stats — real docker stats, or an explicit "unavailable" */}
      <LiveStats id={d.id} running={running} containerId={d.containerId} startedAt={d.startedAt} />

      {/* Tab bar */}
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', borderBottom: '1px solid var(--color-border)', marginBottom: 22 }}>
        {visibleTabs.map((t) => (
          <button key={t} data-ripple onClick={() => setTab(t)} className={`tab${activeTab === t ? ' is-active' : ''}`}>
            {t}
          </button>
        ))}
      </div>

      {/* Tab content */}
      {activeTab === 'console' && <ConsoleTab id={d.id} running={running} containerId={d.containerId} />}
      {activeTab === 'stats' && <ServerHistoryCard deploymentId={d.id} />}
      {activeTab === 'terminal' && <TerminalTab id={d.id} running={running} />}
      {activeTab === 'files' && (
        <>
          <SftpDetails deploymentId={d.id} canWrite={allows('file.write')} />
          <FilesTab id={d.id} running={running} type={d.type} />
        </>
      )}
      {activeTab === 'databases' && <DatabasesTab id={d.id} running={running} />}
      {activeTab === 'backups' && <BackupsTab id={d.id} running={running} retention={d.backupRetention ?? {}} onRetentionSaved={load} />}
      {activeTab === 'network' && (
        <NetworkTab id={d.id} ports={d.ports ?? {}} allocations={d.portAllocations ?? []} canEdit={allows('server.edit')} onChanged={load} />
      )}
      {activeTab === 'schedules' && <SchedulesTab id={d.id} />}
      {activeTab === 'subusers' && <SubusersTab id={d.id} />}
      {activeTab === 'startup' && (
        <>
        <StartupTab image={d.dockerImage} autoRestart={d.autoRestart ?? false} deploymentId={d.id} running={running} canUpdate={allows('server.edit')} onUpdated={load} />
        <EnvironmentSection deployment={d} running={running} canEdit={allows('server.edit')} canRestart={allows('control.stop') && allows('control.start')} onSaved={load} />
        </>
      )}
      {activeTab === 'activity' && <ActivityTab id={d.id} />}
      {activeTab === 'settings' && <SettingsTab deployment={d} allows={allows} onDelete={onDelete} onSaved={load} />}
    </div>
  );
}

/**
 * Header resource stats, streamed from the owning Node Agent's real `docker stats`
 * (#67/#72).
 *
 * These numbers used to be faked in two ways (#250): the meters started at
 * hardcoded values, and a failed stream started a random walk that drifted
 * plausibly forever. An unreachable node therefore looked like a busy, healthy
 * server. Nothing here invents a number now — before the first sample, and after
 * a stream failure, the tiles read `—` and the indicator says why.
 *
 * Disk is not from `docker stats` (which does not report it) but from the
 * node's own measurement of the server's volumes and writable layer (#347). No
 * Players/TPS tile because nothing in the stack can measure game telemetry (#252).
 */
function LiveStats({ id, running, containerId, startedAt }: { id: string; running: boolean; containerId: string | null; startedAt: string | null }) {
  const [s, setS] = useState<{ sample: ContainerStats; netKb: number } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setS(null);
    setFailed(false);
    if (!running) return;

    const ctrl = new AbortController();
    let cancelled = false;
    // Network counters are cumulative — derive a KB/s rate from consecutive samples.
    let prev: { totalKb: number; t: number } | null = null;

    streamStats(id, (st) => {
      if (cancelled) return;
      const now = Date.now();
      const totalKb = st.rxKb + st.txKb;
      let netKb = 0;
      if (prev && now > prev.t) netKb = Math.max(0, Math.round(((totalKb - prev.totalKb) / (now - prev.t)) * 1000));
      prev = { totalKb, t: now };
      setS({ sample: st, netKb });
    }, ctrl.signal).catch(() => undefined).finally(() => {
      // Settled either way means no further samples are coming. Keeping the last
      // one on screen would present a frozen number as a live one, which is the
      // same lie in a slower form — so drop it and say the stats are gone.
      if (cancelled) return;
      setS(null);
      setFailed(true);
    });

    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [id, running, containerId]);

  // Disk is measured whether or not the server runs: its volumes are there
  // either way. The node caches the measurement for a minute; so does this.
  const [disk, setDisk] = useState<DeploymentDisk | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      getDeploymentDisk(id)
        .then((d) => live && setDisk(d))
        .catch(() => live && setDisk(null));
    void load();
    const timer = setInterval(load, 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [id]);
  const diskTotal = disk && disk.volumesBytes != null ? disk.volumesBytes + (disk.writableBytes ?? 0) : null;
  const diskDetail = disk
    ? `Data volumes ${formatBytes(disk.volumesBytes)} · container layer ${formatBytes(disk.writableBytes)} — measured ${formatRelative(disk.measuredAt)}`
    : 'Not measured — the node agent did not answer';

  const mins = running && startedAt ? Math.floor((Date.now() - new Date(startedAt).getTime()) / 60000) : 0;
  const uptime = running && startedAt ? `${Math.floor(mins / 60)}h ${mins % 60}m` : '—';
  const cpu = s ? cpuCard(s.sample.cpuPercent, s.sample.onlineCpus, s.sample.cpuLimitCores) : null;
  const memory = s ? memoryCard(s.sample.memUsedMb, s.sample.memLimitMb, s.sample.memLimited) : null;
  const network = s ? networkCard(s.netKb, s.sample.rxKb, s.sample.txKb) : null;

  return (
    <div style={{ marginBottom: 24 }}>
      {running && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8, fontSize: '.72rem', color: 'var(--color-text-subtle)' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: s ? 'var(--color-success)' : 'var(--color-neutral)', animation: s ? 'pulse 1.8s ease-out infinite' : 'none' }} />
            {s ? 'live · docker stats' : failed ? 'stats unavailable — the node agent is not reachable' : 'waiting for the first sample…'}
          </span>
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(140px,1fr))', gap: 12 }}>
        <StatBox label="CPU" value={cpu?.value ?? '—'} note={cpu?.note} />
        <StatBox label="Memory" value={memory?.value ?? '—'} note={memory?.note} />
        <StatBox label="Network" value={network?.value ?? '—'} note={network?.note} />
        <StatBox label="Uptime" value={uptime} />
        <StatBox
          label="Disk"
          value={formatBytes(diskTotal)}
          title={diskDetail}
          note={disk ? `data ${formatBytes(disk.volumesBytes)} · layer ${formatBytes(disk.writableBytes)}` : undefined}
        />
      </div>
    </div>
  );
}

function StatBox({ label, value, title, note }: { label: string; value: string; title?: string; note?: string }) {
  return (
    <div title={title} style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius)', padding: '13px 16px' }}>
      <div style={{ fontSize: '.74rem', textTransform: 'uppercase', letterSpacing: '.04em', color: 'var(--color-text-subtle)', marginBottom: 4 }}>{label}</div>
      <div className="tnum" style={{ fontSize: '1.3rem', fontWeight: 700 }}>{value}</div>
      {note && <div className="tnum" style={{ fontSize: '.72rem', color: 'var(--color-text-subtle)', marginTop: 2 }}>{note}</div>}
    </div>
  );
}

// ── Console — the container's real log stream (#66/#70) + one-shot exec (#68) ─
interface LogLine {
  id: number;
  time: string;
  text: string;
  color: string;
}
const clock = () => {
  const d = new Date();
  const z = (n: number) => String(n).padStart(2, '0');
  return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
};
// There were `appLog()` and `gameLog()` generators here that invented plausible
// output — HTTP requests, cache ratios, players joining — whenever the real log
// stream could not be opened, in the same colours as genuine output (#251).
// Someone debugging a broken server was shown a fluent account of events that
// never happened. A stream that fails now says so and stops.

const lineColor = (t: string) =>
  /error|fatal|exit code|oomkilled|panic/i.test(t) ? '#f85149' : /warn|slow|overload|can't keep up/i.test(t) ? '#e3b341' : '#c9d1d9';

/** How many sent lines the console remembers for the up/down arrows. */
const CONSOLE_HISTORY = 50;

// Interactive terminal tab (#71): a full xterm.js shell over the exec WebSocket.
// Only meaningful while the server runs; a fresh terminal is mounted per session.
function TerminalTab({ id, running }: { id: string; running: boolean }) {
  if (!running) {
    return <div className="card" style={{ padding: 22 }}><div className="empty">Start the server to open an interactive terminal.</div></div>;
  }
  return (
    <div className="card" style={{ padding: 14 }}>
      <p className="subtle" style={{ margin: '0 0 10px', fontSize: '.82rem' }}>
        A live shell (<code>sh</code>) inside the container. Type <code>exit</code> or leave the tab to end the session.
      </p>
      <Terminal id={id} />
    </div>
  );
}

function ConsoleTab({ id, running, containerId }: { id: string; running: boolean; containerId: string | null }) {
  const [cmd, setCmd] = useState('');
  const [sentLines, setSentLines] = useState<string[]>([]);
  const [recall, setRecall] = useState<number | null>(null); // index into sentLines while browsing with ↑/↓
  const [log, setLog] = useState<LogLine[]>([]);
  const seqRef = useRef(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const append = (text: string, color: string) =>
    setLog((ls) => {
      const next = [...ls, { id: seqRef.current++, time: clock(), text, color }].slice(-200);
      return next;
    });

  // The container's real stdout/stderr. Every line below comes from the server;
  // the panel's own messages are marked so the two can never be confused (#251).
  useEffect(() => {
    setLog([]);
    seqRef.current = 0;
    if (!running) {
      append('— the server is not running, so there is no output to stream —', '#e3b341');
      return;
    }
    let cancelled = false;
    const ctrl = new AbortController();

    streamLogs(id, (line) => !cancelled && append(line, lineColor(line)), ctrl.signal)
      .then(() => {
        if (!cancelled) append('— the log stream ended —', '#e3b341');
      })
      .catch(() => {
        if (!cancelled) append('— the log stream is unavailable; the node agent could not be reached —', '#f85149');
      });

    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [id, running, containerId]);

  useEffect(() => {
    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [log]);

  // What is typed goes to the server process itself — its stdin, as on its own
  // terminal — so `op someone` reaches Minecraft. It used to run as `sh -c` in the
  // container, which answered "op: not found"; a shell is the Terminal tab. The
  // server's answer arrives through the log stream above, not as a reply here.
  const send = async () => {
    const line = cmd.trim();
    if (!line) return;
    append(`> ${line}`, '#7ee787');
    setCmd('');
    setRecall(null);
    setSentLines((h) => [...h.filter((l) => l !== line), line].slice(-CONSOLE_HISTORY));
    if (!running) {
      append('— the server is not running —', '#e3b341');
      return;
    }
    try {
      await sendConsoleLine(id, line);
    } catch (e) {
      if (e instanceof ApiError && e.body?.code === 'no-stdin') {
        append('— this server was created before console input existed: stop and start it once, then try again —', '#e3b341');
      } else {
        append(`— not sent: ${e instanceof Error ? e.message : 'the node agent could not be reached'} —`, '#f85149');
      }
    }
  };

  // ↑/↓ walk back through what was sent, like a shell's history.
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') return void send();
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (!sentLines.length) return;
    e.preventDefault();
    const last = sentLines.length - 1;
    const next = e.key === 'ArrowUp' ? (recall === null ? last : Math.max(0, recall - 1)) : recall === null ? null : recall + 1 > last ? null : recall + 1;
    setRecall(next);
    setCmd(next === null ? '' : sentLines[next]);
  };

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <strong style={{ fontSize: '.92rem' }}>Console</strong>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '.76rem', color: 'var(--color-text-subtle)' }}>
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: running ? 'var(--color-success)' : 'var(--color-neutral)', animation: running ? 'pulse 1.8s ease-out infinite' : 'none' }} />
          {running ? 'streaming' : 'offline'}
        </span>
      </div>
      {/* Focusable, so the log can be scrolled from the keyboard (#247). Not
          announced line by line — a busy server would drown a screen reader —
          but there to be read when focused. */}
      <div ref={boxRef} tabIndex={0} role="log" aria-label="Console output" aria-live="off" style={{ background: '#0a0e16', border: '1px solid var(--color-border)', borderRadius: 'var(--radius)', padding: '12px 14px', fontFamily: 'var(--font-mono)', fontSize: '.8rem', lineHeight: 1.7, height: 340, overflowY: 'auto' }}>
        {log.map((l) => (
          <div key={l.id} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            <span style={{ color: '#7d8797' }}>{l.time}</span> <span style={{ color: l.color }}>{l.text}</span>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        <span className="mono" aria-hidden="true" style={{ display: 'inline-flex', alignItems: 'center', padding: '0 10px', color: 'var(--color-primary)', border: '1px solid var(--color-border-strong)', borderRight: 'none', borderRadius: 'var(--radius) 0 0 var(--radius)', background: 'var(--color-surface)', fontSize: '.85rem' }}>
          &gt;
        </span>
        <input className="input mono" aria-label="Console command" autoComplete="off" spellCheck={false} value={cmd} onChange={(e) => setCmd(e.target.value)} onKeyDown={onKeyDown} placeholder="a server command (say hello, op name, list…) — a shell is in the Terminal tab" style={{ borderLeft: 'none', borderRadius: 0, fontSize: '.85rem' }} />
        <button className="btn btn--primary" data-ripple onClick={() => void send()} style={{ borderRadius: '0 var(--radius) var(--radius) 0' }}>Send</button>
      </div>
    </>
  );
}

// Shared row/card styles for the option tabs (Files, Databases, Backups, …).
const listCard: CSSProperties = { border: '1px solid var(--color-border)', borderRadius: 'var(--radius-lg)', background: 'var(--color-surface)', overflow: 'hidden' };
const rowCss: CSSProperties = { display: 'flex', alignItems: 'center', gap: 14, padding: '13px 16px', borderBottom: '1px solid var(--color-border)' };

// Human-readable byte size for the file list.
const fmtSize = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
const joinPath = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);

// ── Files — real CRUD over the container filesystem (#108) ──────────────────
function FilesTab({ id, running, type }: { id: string; running: boolean; type: string }) {
  const { toast } = useToast();
  const { confirm, prompt } = useDialog();
  // A website opens at its web root; anything else at the container's root.
  const webRoot = useWebRoot(type);
  const [chosenDir, setCwd] = useState<string | null>(null);
  const cwd = chosenDir ?? webRoot ?? '/';
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<{ path: string; content: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(
    async (dir: string) => {
      if (!running) return;
      setLoading(true);
      try {
        setEntries(await listFiles(id, dir));
        setError(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to list files');
        setEntries([]);
      } finally {
        setLoading(false);
      }
    },
    [id, running]
  );

  useEffect(() => {
    if (webRoot !== undefined) void load(cwd);
  }, [load, cwd, webRoot]);

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast(ok, 'success', 'Files');
      await load(cwd);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Action failed', 'error', 'Files');
    }
  };

  const open = async (entry: FileEntry) => {
    const path = joinPath(cwd, entry.name);
    if (entry.kind === 'dir') return setCwd(path);
    try {
      const { content } = await readFile(id, path);
      setEditing({ path, content });
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Cannot open file', 'error', 'Files');
    }
  };

  // The three prompts validate here rather than finding out server-side (#299):
  // a name with a slash in it is a path, and one the person cannot see the
  // problem with until the request comes back is a worse answer than saying so
  // as they type.
  const validateName = (value: string): string | null => {
    const name = value.trim();
    if (!name) return 'A name is required';
    if (name === '.' || name === '..') return 'That name is reserved';
    if (/[\\/]/.test(name)) return 'A name cannot contain a slash — use the tree to change folder';
    return null;
  };

  const newFolder = async () => {
    const name = await prompt({ title: 'New folder', label: 'Folder name', placeholder: 'config', confirmLabel: 'Create', validate: validateName });
    if (name?.trim()) void act(() => makeDir(id, joinPath(cwd, name.trim())), `Created ${name.trim()}`);
  };
  const newFile = async () => {
    const name = await prompt({ title: 'New file', label: 'File name', placeholder: 'server.properties', confirmLabel: 'Create', validate: validateName });
    if (name?.trim()) setEditing({ path: joinPath(cwd, name.trim()), content: '' });
  };
  const rename = async (entry: FileEntry) => {
    const name = await prompt({ title: `Rename ${entry.name}`, label: 'New name', initialValue: entry.name, confirmLabel: 'Rename', validate: validateName });
    if (name?.trim() && name.trim() !== entry.name) void act(() => renamePath(id, joinPath(cwd, entry.name), joinPath(cwd, name.trim())), 'Renamed');
  };
  const remove = async (entry: FileEntry) => {
    const ok = await confirm({
      title: `Delete ${entry.name}?`,
      message: entry.kind === 'dir' ? 'The folder and everything in it is removed. This cannot be undone.' : 'This cannot be undone.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (ok) void act(() => deletePath(id, joinPath(cwd, entry.name)), `Deleted ${entry.name}`);
  };
  // Raw bytes, not text (#263): decoding an upload and re-encoding it corrupts
  // anything that is not UTF-8 — which is most of what people upload here.
  const onUpload = async (file: File) => {
    void act(() => uploadFile(id, joinPath(cwd, file.name), file), `Uploaded ${file.name}`);
  };

  const crumbs = cwd === '/' ? [] : cwd.slice(1).split('/');

  if (!running) return <div className="empty">Start the server to browse its files.</div>;

  if (editing) return <FileEditor id={id} file={editing} onClose={() => setEditing(null)} onSaved={() => load(cwd)} />;

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
        <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', fontSize: '.88rem' }}>
          <button className="name-btn" onClick={() => setCwd('/')}>container</button>
          <span className="subtle">/</span>
          {crumbs.map((c, i) => (
            <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <button className="name-btn" onClick={() => setCwd('/' + crumbs.slice(0, i + 1).join('/'))}>{c}</button>
              <span className="subtle">/</span>
            </span>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn--secondary btn--sm" data-ripple onClick={newFile}>New file</button>
          <button className="btn btn--secondary btn--sm" data-ripple onClick={newFolder}>New folder</button>
          <button className="btn btn--primary btn--sm" data-ripple onClick={() => fileInput.current?.click()}>Upload</button>
          <input ref={fileInput} type="file" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void onUpload(f); e.target.value = ''; }} />
          <FolderUploadButtons
            deploymentId={id}
            dir={cwd}
            onUploaded={(message) => {
              toast(message, 'success', 'Files');
              void load(cwd);
            }}
            onError={(message) => toast(message, 'error', 'Files')}
          />
        </div>
      </div>
      {error && <p role="alert" className="alert alert--error" style={{ marginBottom: 12 }}>{error}</p>}
      <div style={listCard}>
        {entries.map((entry) => (
          <div key={entry.name} style={{ ...rowCss, gap: 10 }}>
            <button
              data-ripple
              onClick={() => void open(entry)}
              style={{ ...rowCss, flex: 1, minWidth: 0, padding: 0, border: 'none', borderBottom: 'none', background: 'transparent', color: 'var(--color-text)', cursor: 'pointer', font: 'inherit', textAlign: 'left' }}
            >
              <span style={{ flex: 'none' }}>{entry.kind === 'dir' ? '📁' : '📄'}</span>
              <span style={{ flex: 1, minWidth: 0, fontSize: '.9rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: entry.kind === 'dir' ? 'var(--color-primary)' : 'var(--color-text)', fontWeight: entry.kind === 'dir' ? 600 : 400 }}>{entry.name}</span>
              {entry.kind === 'file' && <span className="subtle tnum" style={{ fontSize: '.8rem' }}>{fmtSize(entry.size)}</span>}
            </button>
            <button className="icon-btn" data-ripple aria-label={`Rename ${entry.name}`} onClick={() => rename(entry)}>✎</button>
            <button className="icon-btn" data-ripple aria-label={`Delete ${entry.name}`} onClick={() => remove(entry)}>🗑</button>
          </div>
        ))}
        {!loading && entries.length === 0 && !error && <div className="empty">This folder is empty.</div>}
        {loading && <Loading />}
      </div>
    </>
  );
}

function FileEditor({ id, file, onClose, onSaved }: { id: string; file: { path: string; content: string }; onClose: () => void; onSaved: () => void }) {
  const { toast } = useToast();
  const [text, setText] = useState(file.content);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try {
      await writeFile(id, file.path, text);
      toast('Saved', 'success', 'Files');
      onSaved();
      onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Save failed', 'error', 'Files');
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10, gap: 12 }}>
        <button className="btn btn--ghost btn--sm" data-ripple onClick={onClose}>← Back to files</button>
        <span className="mono subtle" style={{ fontSize: '.82rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{file.path}</span>
        <button className="btn btn--primary btn--sm" data-ripple data-burst="success" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
      <textarea
        className="input mono"
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label="File contents"
        spellCheck={false}
        style={{ width: '100%', height: 380, background: '#0a0e16', color: '#c9d1d9', fontSize: '.82rem', lineHeight: 1.6, resize: 'vertical' }}
      />
    </>
  );
}

// ── Databases — real per-server engine containers (#109) ────────────────────
const DB_ENGINES: DatabaseEngine[] = ['mysql', 'mariadb', 'postgres'];

function DatabasesTab({ id, running }: { id: string; running: boolean }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [dbs, setDbs] = useState<ServerDatabase[]>([]);
  const [engine, setEngine] = useState<DatabaseEngine>('mysql');
  // Exposing on the LAN is for platform administrators (#490); the API decides,
  // this only keeps the option away from people it would refuse.
  const [admin, setAdmin] = useState(false);
  const [expose, setExpose] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setDbs(await listDatabases(id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load databases');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void getCurrentUser()
      .then((me) => setAdmin(hasPermission(me, 'databases.expose')))
      .catch(() => undefined);
  }, []);

  const create = async () => {
    setBusy(true);
    try {
      const db = await createDatabase(id, engine, { expose: admin && expose });
      toast(`Database ${db.name} provisioned`, 'success', 'Database');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Provisioning failed', 'error', 'Database');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (db: ServerDatabase) => {
    const ok = await confirm({
      title: `Delete the database ${db.name}?`,
      message: 'Its container and everything stored in it are destroyed. This cannot be undone.',
      confirmLabel: 'Delete database',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteDatabase(id, db.id);
      toast('Database deleted', 'error', 'Database');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Delete failed', 'error', 'Database');
    }
  };

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 14, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: '.92rem' }}>Databases<InfoHint text="Each database is its own engine container with generated credentials, on a network it shares with this server only. The server connects with the host, port and password shown — the host is the database's name. MySQL/MariaDB are interchangeable SQL engines; Postgres is a more advanced SQL engine." label="Databases help" /></strong>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: 6 }}>
            {DB_ENGINES.map((e) => (
              <button key={e} type="button" data-ripple onClick={() => setEngine(e)} className={`opt${engine === e ? ' is-active' : ''}`} style={{ textTransform: 'capitalize' }}>
                {e}
              </button>
            ))}
          </div>
          {admin && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.82rem' }}>
              <input type="checkbox" checked={expose} onChange={(e) => setExpose(e.target.checked)} />
              Also on the LAN
              <InfoHint
                text="Also publish it on a port of the node's LAN address, for a desktop tool. Only the address the node allows (DATABASE_EXPOSE_ADDRESS on its node agent); a node without one refuses. A router that forwards that port would make it public."
                label="LAN exposure help"
              />
            </label>
          )}
          <button className="btn btn--primary btn--sm" data-ripple data-burst="primary" onClick={create} disabled={busy || !running} title={running ? '' : 'Start the server first'}>
            {busy ? 'Provisioning…' : 'New database'}
          </button>
        </div>
      </div>
      {!running && <p className="subtle" style={{ fontSize: '.84rem', marginBottom: 12 }}>Start the server to provision a database.</p>}
      {error && <p role="alert" className="alert alert--error" style={{ marginBottom: 12 }}>{error}</p>}
      <div style={listCard}>
        {dbs.map((db) => (
          <div key={db.id} style={{ ...rowCss, gap: 12 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="mono" style={{ fontSize: '.86rem', fontWeight: 600 }}>{db.name} <span className="badge badge--info" style={{ marginLeft: 6 }}>{db.engine}</span></div>
              <div className="mono subtle" style={{ fontSize: '.78rem', marginTop: 3, wordBreak: 'break-all' }}>
                {serverConnection(db)} · pw {db.password}
              </div>
              {lanConnection(db) && (
                <div className="subtle" style={{ fontSize: '.78rem', marginTop: 3 }}>
                  On the LAN: <span className="mono">{lanConnection(db)}</span>
                </div>
              )}
              {isLegacyDatabase(db) && (
                <p role="note" className="alert alert--error" style={{ margin: '8px 0 0', fontSize: '.8rem' }}>
                  Made before databases got their own network: its port is open on every interface of the node, and this
                  server cannot reach it at the address above. Copy its data out (a dump), delete it, and create a new one.
                </p>
              )}
            </div>
            <button className="icon-btn" data-ripple aria-label={`Delete ${db.name}`} onClick={() => remove(db)}>🗑</button>
          </div>
        ))}
        {dbs.length === 0 && <div className="empty">No databases yet.</div>}
      </div>
    </>
  );
}

// ── Backups — real tar snapshots of the server's data volume (#110) ─────────
/** The API's messages are clauses ("nothing at /data …"); a dialog shows sentences. */
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function BackupsTab({
  id,
  running,
  retention,
  onRetentionSaved,
}: {
  id: string;
  running: boolean;
  retention: BackupRetention;
  onRetentionSaved: () => Promise<void> | void;
}) {
  const { toast } = useToast();
  const { confirm, prompt } = useDialog();
  const [backups, setBackups] = useState<ServerBackup[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Blank means "no limit" — the policy every server had before #232.
  const [keepLast, setKeepLast] = useState(retention.keepLast ? String(retention.keepLast) : '');
  const [keepDays, setKeepDays] = useState(retention.keepDays ? String(retention.keepDays) : '');
  const [savingPolicy, setSavingPolicy] = useState(false);

  const savePolicy = async () => {
    const toLimit = (v: string) => (v.trim() ? Number(v) : null);
    setSavingPolicy(true);
    try {
      const r = await setBackupRetention(id, { keepLast: toLimit(keepLast), keepDays: toLimit(keepDays) });
      toast(
        r.expired ? `Retention saved — ${r.expired} old backup${r.expired === 1 ? ' was' : 's were'} removed` : 'Retention saved',
        'success',
        'Backups',
      );
      await load();
      await onRetentionSaved();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save retention', 'error', 'Backups');
    } finally {
      setSavingPolicy(false);
    }
  };

  const download = async (b: ServerBackup) => {
    try {
      const { blob, filename } = await downloadBackup(id, b.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Download failed', 'error', 'Backup');
    }
  };

  const load = useCallback(async () => {
    try {
      setBackups(await listBackups(id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load backups');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    setBusy(true);
    try {
      let b: ServerBackup;
      try {
        b = await createBackup(id);
      } catch (e) {
        // A server with no data directory of its own falls back to /data, which
        // most images do not have (#342). Ask which directory instead of only
        // reporting that the guess was wrong.
        if (!(e instanceof ApiError && e.status === 404)) throw e;
        const path = await prompt({
          title: 'Which directory should be backed up?',
          message: `${sentence(e.message.replace(/ — .*$/, ''))}. Name the directory inside the container that holds this server's data.`,
          label: 'Directory',
          placeholder: '/usr/share/nginx/html',
          confirmLabel: 'Back up',
          validate: (v) => (v.trim().startsWith('/') ? null : 'An absolute path, starting with /'),
        });
        if (!path) return;
        b = await createBackup(id, path.trim());
      }
      const extra = (b as ServerBackup & { expired?: number }).expired;
      toast(`Backup ${b.name} created${extra ? ` — retention removed ${extra} older` : ''}`, 'success', 'Backup');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Backup failed', 'error', 'Backup');
    } finally {
      setBusy(false);
    }
  };

  const restore = async (b: ServerBackup) => {
    const ok = await confirm({
      title: `Restore ${b.name}?`,
      message: `Every file in the backup replaces the current one in ${b.path}, so changes to them since the snapshot are lost. Files created since the snapshot are kept.`,
      confirmLabel: 'Restore',
      danger: true,
    });
    if (!ok) return;
    try {
      await restoreBackup(id, b.id);
      toast(`Restored ${b.name}`, 'success', 'Backup');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Restore failed', 'error', 'Backup');
    }
  };

  const remove = async (b: ServerBackup) => {
    const ok = await confirm({
      title: `Delete the backup ${b.name}?`,
      message: 'The snapshot is removed from the node. This cannot be undone.',
      confirmLabel: 'Delete backup',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteBackup(id, b.id);
      toast('Backup deleted', 'error', 'Backup');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Delete failed', 'error', 'Backup');
    }
  };

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14, gap: 12 }}>
        <strong style={{ fontSize: '.92rem' }}>Backups<InfoHint text="A backup is a tar snapshot of the server's data directory, stored on its node — and copied to the node's off-site bucket when one is configured. Restore extracts it back into the running container; download keeps a copy of your own. Requires the server to be running." label="Backups help" /></strong>
        <button className="btn btn--primary btn--sm" data-ripple data-burst="primary" onClick={create} disabled={busy || !running} title={running ? '' : 'Start the server first'}>
          {busy ? 'Snapshotting…' : 'Create backup'}
        </button>
      </div>
      {!running && <p className="subtle" style={{ fontSize: '.84rem', marginBottom: 12 }}>Start the server to snapshot or restore its data.</p>}
      <div className="card" style={{ padding: '14px 16px', marginBottom: 14, display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label style={{ flex: '0 1 140px' }}>
          <span className="field__label" style={{ fontSize: '.78rem' }}>
            Keep the last
            <InfoHint text="The most backups to keep. Older ones are deleted after each new backup — from the node and from off-site. Blank keeps them all. The newest backup is never deleted." label="Keep last help" />
          </span>
          <input className="input" type="number" min={1} value={keepLast} onChange={(e) => setKeepLast(e.target.value)} placeholder="all" aria-label="Keep the last N backups" />
        </label>
        <label style={{ flex: '0 1 140px' }}>
          <span className="field__label" style={{ fontSize: '.78rem' }}>
            Keep for days
            <InfoHint text="Delete backups older than this many days, checked hourly. Blank keeps them however old. When both are set, a backup that breaks either limit goes." label="Keep days help" />
          </span>
          <input className="input" type="number" min={1} value={keepDays} onChange={(e) => setKeepDays(e.target.value)} placeholder="forever" aria-label="Keep backups for N days" />
        </label>
        <button className="btn btn--secondary btn--sm" data-ripple onClick={() => void savePolicy()} disabled={savingPolicy} style={{ minHeight: 40 }}>
          {savingPolicy ? 'Saving…' : 'Save retention'}
        </button>
      </div>
      {error && <p role="alert" className="alert alert--error" style={{ marginBottom: 12 }}>{error}</p>}
      <div style={listCard}>
        {backups.map((b) => (
          <div key={b.id} style={{ ...rowCss, gap: 12 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="mono" style={{ fontSize: '.84rem', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{b.name}</div>
              <div className="subtle" style={{ fontSize: '.76rem', marginTop: 2 }}>
                {fmtSize(b.sizeBytes)} · <span className="mono">{b.path}</span>
                {b.offsite === 'stored' && <> · <span style={{ color: 'var(--color-success)' }}>copied off-site</span></>}
                {b.offsite === 'failed' && <> · <span style={{ color: 'var(--color-warning)' }}>on the node only — the off-site copy failed</span></>}
              </div>
            </div>
            <button className="btn btn--secondary btn--sm" data-ripple onClick={() => void download(b)} aria-label={`Download ${b.name}`}>Download</button>
            <button className="btn btn--secondary btn--sm" data-ripple onClick={() => restore(b)} disabled={!running}>Restore</button>
            <button className="icon-btn" data-ripple aria-label={`Delete ${b.name}`} onClick={() => remove(b)}>🗑</button>
          </div>
        ))}
        {backups.length === 0 && <div className="empty">No backups yet.</div>}
      </div>
    </>
  );
}

// The server's real port mappings, as configured at creation and carried on the
// detail response (#217). This used to render two invented allocations and an
// SFTP endpoint nothing in the stack listens on; real SFTP is its own work (#235).
function NetworkTab({
  id,
  ports,
  allocations,
  canEdit,
  onChanged,
}: {
  id: string;
  ports: Record<string, string>;
  allocations: Array<{ port: number; primary: boolean }>;
  canEdit: boolean;
  onChanged: () => Promise<void> | void;
}) {
  const { toast } = useToast();
  const primary = allocations.find((a) => a.primary)?.port;
  // The primary port first — it is "the" address of the server (#233).
  const allocs = Object.entries(ports).sort(([a], [b]) => (Number(a) === primary ? -1 : Number(b) === primary ? 1 : 0));
  const makePrimary = async (port: number) => {
    try {
      await setPrimaryPort(id, port);
      toast(`Port ${port} is now the primary port`, 'success', 'Network');
      await onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not change the primary port', 'error', 'Network');
    }
  };
  return (
    <>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 12 }}>
        Port allocations
        <InfoHint text="Each row maps a port on the node to a port inside the container, over the protocol shown. Reach the server on the node's address and the host port — and forward that protocol on your router, not just TCP: most game servers are UDP." label="Port allocations help" />
      </strong>
      {allocs.length === 0 ? (
        <div className="card" style={{ padding: '20px 22px' }}>
          <p className="subtle" style={{ margin: 0, fontSize: '.86rem' }}>
            This server has no published ports. Only its domains reach it, if it has any.
          </p>
        </div>
      ) : (
        <div style={listCard}>
          {allocs.map(([hostPort, containerPort]) => {
            // The protocol is part of the mapping (#313), and it is the thing
            // somebody forwarding a port on their router has to get right — most
            // game servers are UDP, and a TCP rule for them forwards nothing.
            const [port, protocol] = containerPort.split('/');
            return (
              <div key={hostPort} style={rowCss}>
                <span className="mono" style={{ flex: 'none', minWidth: 90, fontSize: '.86rem', fontWeight: 600 }}>{hostPort}</span>
                <span className="muted" style={{ fontSize: '.84rem' }}>on the node →</span>
                <span className="mono" style={{ fontSize: '.86rem' }}>{port}</span>
                <span className="badge" style={{ fontSize: '.72rem' }}>
                  {/* Uppercased here rather than in CSS, so the text a screen
                      reader announces is the text on the screen. */}
                  {(protocol ?? 'tcp').replace('+', ' + ').toUpperCase()}
                </span>
                <span className="muted" style={{ flex: 1, fontSize: '.84rem' }}>in the container</span>
                {Number(hostPort) === primary ? (
                  <span className="badge" style={{ fontSize: '.72rem' }}>Primary</span>
                ) : (
                  canEdit &&
                  allocations.length > 1 && (
                    <button className="btn btn--ghost btn--sm" onClick={() => void makePrimary(Number(hostPort))} aria-label={`Make ${hostPort} the primary port`}>
                      Make primary
                    </button>
                  )
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

// ── Activity — the server's audit trail (#223) ──────────────────────────────
// Every lifecycle change has written a DeploymentEvent since the beginning; this
// is the first thing that reads them back.
const PAGE = 50;

function ActivityTab({ id }: { id: string }) {
  const [events, setEvents] = useState<DeploymentEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  const loadMore = useCallback(
    async (offset: number) => {
      setBusy(true);
      try {
        const page = await listDeploymentEvents(id, { limit: PAGE, offset });
        setEvents((prev) => (offset === 0 ? page : [...(prev ?? []), ...page]));
        setDone(page.length < PAGE);
        setError(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to load the activity trail');
      } finally {
        setBusy(false);
      }
    },
    [id]
  );

  useEffect(() => {
    void loadMore(0);
  }, [loadMore]);

  return (
    <>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 12 }}>
        Activity
        <InfoHint text="Everything that has happened to this server, newest first: creation, placement, start and stop requests, crashes and restores. Recorded by the orchestrator, not by the container." label="Activity help" />
      </strong>
      {error && <p role="alert" className="alert alert--error" style={{ marginBottom: 12 }}>{error}</p>}
      {events === null ? (
        <Loading />
      ) : events.length === 0 ? (
        <div className="card" style={{ padding: 22 }}><div className="empty">Nothing has happened to this server yet.</div></div>
      ) : (
        <>
          <div style={listCard}>
            {events.map((e) => (
              <div key={e.id} style={{ ...rowCss, gap: 12, alignItems: 'flex-start' }}>
                <span className="badge" style={{ flex: 'none', minWidth: 128 }}>{e.event}</span>
                <span style={{ flex: 1, minWidth: 0, fontSize: '.86rem', wordBreak: 'break-word' }}>{e.message}</span>
                <span className="subtle mono" style={{ flex: 'none', fontSize: '.78rem' }} title={e.timestamp}>
                  {new Date(e.timestamp).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
          {!done && (
            <button className="btn btn--secondary btn--sm" data-ripple disabled={busy} style={{ marginTop: 12 }} onClick={() => void loadMore(events.length)}>
              {busy ? 'Loading…' : 'Load older'}
            </button>
          )}
        </>
      )}
    </>
  );
}

// ── Schedules — real cron tasks run by the orchestrator (#111) ──────────────
/** "Every day at 04:00 (Europe/Brussels)", or the cron itself for anything the picker would not make. */
function scheduleSummary(s: ServerSchedule) {
  const zone = (s.timezone || 'UTC').replace(/_/g, ' ');
  const said = describeCron(s.cron);
  return said ? `${said} (${zone})` : <><span className="mono muted">{s.cron}</span> ({zone})</>;
}

function SchedulesTab({ id }: { id: string }) {
  const { toast } = useToast();
  const [schedules, setSchedules] = useState<ServerSchedule[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setSchedules(await listSchedules(id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load schedules');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async (input: NewSchedule): Promise<boolean> => {
    setBusy(true);
    try {
      await createSchedule(id, input);
      toast('Schedule created', 'success', 'Schedule');
      await load();
      return true;
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Create failed', 'error', 'Schedule');
      return false;
    } finally {
      setBusy(false);
    }
  };
  const toggle = async (s: ServerSchedule) => {
    try {
      await updateSchedule(id, s.id, { enabled: !s.enabled });
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Update failed', 'error', 'Schedule');
    }
  };
  const runNow = async (s: ServerSchedule) => {
    try {
      await runSchedule(id, s.id);
      toast(`Ran “${s.name}”`, 'success', 'Schedule');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Run failed', 'error', 'Schedule');
    }
  };
  const remove = async (s: ServerSchedule) => {
    try {
      await deleteSchedule(id, s.id);
      toast('Schedule deleted', 'error', 'Schedule');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Delete failed', 'error', 'Schedule');
    }
  };

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <strong style={{ fontSize: '.92rem' }}>Schedules<InfoHint text="Recurring tasks: back the server up, restart it, or update its image. Times are in the time zone you pick — your own by default — and stay put when the clocks change." label="Schedules help" /></strong>
      </div>

      <ScheduleForm busy={busy} onCreate={create} />

      {error && <p role="alert" className="alert alert--error" style={{ marginBottom: 12 }}>{error}</p>}
      <div className="stack">
        {schedules.map((s) => (
          <div key={s.id} style={{ ...rowCss, border: '1px solid var(--color-border)', borderRadius: 'var(--radius-lg)', background: 'var(--color-surface)', gap: 10 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 3 }}>
                <strong style={{ fontSize: '.9rem' }}>{s.name}</strong>
                <span style={{ fontSize: '.72rem', fontWeight: 600, color: s.enabled ? 'var(--color-success)' : 'var(--color-text-subtle)' }}>{s.enabled ? 'active' : 'paused'}</span>
              </div>
              <div className="subtle" style={{ fontSize: '.8rem' }}>
                {scheduleSummary(s)} · {s.action}{s.lastRunAt ? ` · last run ${new Date(s.lastRunAt).toLocaleString()}` : ''}
              </div>
            </div>
            <button className="btn btn--secondary btn--sm" data-ripple onClick={() => runNow(s)}>Run now</button>
            <button role="switch" aria-checked={s.enabled} aria-label={`Toggle ${s.name}`} onClick={() => toggle(s)} style={{ flex: 'none', width: 44, height: 26, borderRadius: 'var(--radius-full)', border: 'none', cursor: 'pointer', padding: 3, transition: 'background 200ms', background: s.enabled ? 'var(--color-primary)' : 'var(--color-border-strong)' }}>
              <span style={{ display: 'block', width: 20, height: 20, borderRadius: '50%', background: '#fff', transition: 'transform 200ms var(--ease-out)', transform: s.enabled ? 'translateX(18px)' : 'translateX(0)' }} />
            </button>
            <button className="icon-btn" data-ripple aria-label={`Delete ${s.name}`} onClick={() => remove(s)}>🗑</button>
          </div>
        ))}
        {schedules.length === 0 && <div className="empty">No schedules yet.</div>}
      </div>
    </>
  );
}

// ── Subusers — real per-server access control (#112) ────────────────────────
const ROLE_COLOR: Record<string, { soft: string; color: string }> = {
  admin: { soft: 'var(--color-success-soft)', color: 'var(--color-success)' },
  operator: { soft: 'var(--color-primary-soft)', color: 'var(--color-primary)' },
  viewer: { soft: 'var(--color-neutral-soft)', color: 'var(--color-neutral)' },
};

// What each role actually means, shown under the address so the choice is not a
// guess. Mirrors the server-side matrix in access.ts.
const ROLE_SUMMARY: Record<string, string> = {
  admin: 'Manage the server — everything but deleting it',
  operator: 'Start, stop, restart and use the console',
  viewer: 'Read-only — status, logs and usage',
};

function SubusersTab({ id }: { id: string }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [users, setUsers] = useState<ServerSubuser[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<SubuserRole>('viewer');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setUsers(await listSubusers(id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load subusers');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const invite = async () => {
    setBusy(true);
    try {
      await inviteSubuser(id, email.trim(), role);
      toast(`Invited ${email.trim()}`, 'success', 'Subuser');
      setEmail('');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Invite failed', 'error', 'Subuser');
    } finally {
      setBusy(false);
    }
  };
  const changeRole = async (u: ServerSubuser, r: SubuserRole) => {
    try {
      await updateSubuserRole(id, u.id, r);
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Update failed', 'error', 'Subuser');
    }
  };
  const revoke = async (u: ServerSubuser) => {
    const ok = await confirm({
      title: `Revoke access for ${u.email}?`,
      message: 'They lose access to this server on their very next request. You can invite them again at any time.',
      confirmLabel: 'Revoke',
      danger: true,
    });
    if (!ok) return;
    try {
      await removeSubuser(id, u.id);
      toast('Access revoked', 'error', 'Subuser');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Revoke failed', 'error', 'Subuser');
    }
  };

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <strong style={{ fontSize: '.92rem' }}>Subusers<InfoHint text="Grant other people access to this server by email. Viewer sees status and logs; operator can also start, stop and restart it; admin can manage everything except deleting it. Access is enforced on every request, so revoking takes effect at once. Inviting someone who has no account yet leaves the invitation pending — it grants nothing until they sign up with that address." label="Subusers help" /></strong>
      </div>

      <div className="card" style={{ padding: 14, marginBottom: 16, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label style={{ flex: '1 1 200px', minWidth: 0 }}>
          <span className="field__label" style={{ fontSize: '.78rem' }}>Email</span>
          <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="teammate@example.com" onKeyDown={(e) => e.key === 'Enter' && void invite()} />
        </label>
        <div>
          <span className="field__label" style={{ fontSize: '.78rem' }}>Role</span>
          <div style={{ display: 'flex', gap: 6 }}>
            {(['viewer', 'operator', 'admin'] as SubuserRole[]).map((r) => (
              <button key={r} type="button" data-ripple onClick={() => setRole(r)} className={`opt${role === r ? ' is-active' : ''}`} style={{ textTransform: 'capitalize' }}>{r}</button>
            ))}
          </div>
        </div>
        <button className="btn btn--primary btn--sm" data-ripple data-burst="primary" onClick={invite} disabled={busy} style={{ minHeight: 40 }}>Invite user</button>
      </div>

      {error && <p role="alert" className="alert alert--error" style={{ marginBottom: 12 }}>{error}</p>}
      <div style={listCard}>
        {users.map((u) => {
          const rc = ROLE_COLOR[u.role] ?? ROLE_COLOR.viewer;
          return (
            <div key={u.id} style={rowCss}>
              <span style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 34, height: 34, borderRadius: '50%', background: 'var(--color-primary-soft)', color: 'var(--color-primary)', fontWeight: 700, fontSize: '.85rem' }}>{u.email[0]?.toUpperCase()}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: '.88rem', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{u.email}</div>
                <div className="subtle" style={{ fontSize: '.78rem' }}>
                  {u.status === 'pending' && (
                    <span title="Invited, but they have not signed up yet — this grants no access until they do" style={{ color: 'var(--color-warning)', fontWeight: 600 }}>Pending · </span>
                  )}
                  {ROLE_SUMMARY[u.role] ?? u.role}
                </div>
              </div>
              <select className="select" value={u.role} onChange={(e) => void changeRole(u, e.target.value as SubuserRole)} aria-label={`Role for ${u.email}`} style={{ width: 'auto', minHeight: 32, padding: '0 8px', fontSize: '.78rem', color: rc.color, background: rc.soft, borderColor: rc.soft }}>
                <option value="viewer">viewer</option>
                <option value="operator">operator</option>
                <option value="admin">admin</option>
              </select>
              <button className="icon-btn" data-ripple aria-label={`Revoke ${u.email}`} onClick={() => revoke(u)}>✕</button>
            </div>
          );
        })}
        {users.length === 0 && <div className="empty">No subusers yet — you have full access as the owner.</div>}
      </div>
    </>
  );
}

// What this server actually runs (#218): its image, its restart policy and its own
// environment. It used to render three invented variables (EULA, MAX_MEMORY, …)
// and a startup command nothing executes. Editing these is #220.
const IMAGE_STATUS_TEXT: Record<ImageUpdateStatus, string> = {
  current: 'Up to date with the registry.',
  'update-available': 'A newer image is available for this tag.',
  'pulled-not-applied': 'A newer image is on the node but this server still runs the old one — update to apply it.',
  unknown: 'Could not ask the registry, so this is not known to be current.',
};

function StartupTab({
  image,
  autoRestart,
  deploymentId,
  running,
  canUpdate,
  onUpdated,
}: {
  image: string;
  autoRestart: boolean;
  deploymentId: string;
  running: boolean;
  canUpdate: boolean;
  onUpdated: () => Promise<void> | void;
}) {
  const { toast } = useToast();
  const [imageStatus, setImageStatus] = useState<ImageStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [updating, setUpdating] = useState(false);

  // Asked on demand rather than on every visit: it goes to the registry, which
  // rate-limits anonymous callers (#239).
  const check = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      setImageStatus(await getImageStatus(deploymentId));
    } catch (e) {
      setCheckError(e instanceof Error ? e.message : 'Could not check for updates');
    } finally {
      setChecking(false);
    }
  };

  const update = async () => {
    setUpdating(true);
    try {
      const r = await updateImage(deploymentId);
      toast(
        r.recreate
          ? 'Pulling the image — the server is recreated from it once the pull finishes. Its data is kept.'
          : 'Pulling the image — it is used the next time this server starts.',
        'success',
        'Update',
      );
      setImageStatus(null);
      await onUpdated();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not start the update', 'error');
    } finally {
      setUpdating(false);
    }
  };

  return (
    <>
      <div className="card" style={{ padding: '20px 22px', marginBottom: 18 }}>
        <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 12 }}>Container image</strong>
        <div className="mono" style={{ fontSize: '.84rem', background: '#0a0e16', color: '#c9d1d9', padding: '12px 14px', borderRadius: 'var(--radius)', wordBreak: 'break-all' }}>
          {image}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 12 }}>
          <button className="btn btn--secondary btn--sm" data-ripple onClick={() => void check()} disabled={checking}>
            {checking ? 'Checking…' : 'Check for updates'}
          </button>
          {canUpdate && (
            <button className="btn btn--primary btn--sm" data-ripple onClick={() => void update()} disabled={updating}>
              {updating ? 'Starting update…' : running ? 'Update and recreate' : 'Pull latest'}
            </button>
          )}
          {imageStatus && (
            <span role="status" style={{ fontSize: '.84rem', color: imageStatus.status === 'current' ? 'var(--color-success)' : imageStatus.status === 'unknown' ? 'var(--color-text-subtle)' : 'var(--color-warning)' }}>
              {IMAGE_STATUS_TEXT[imageStatus.status]}
            </span>
          )}
          {checkError && <span role="alert" style={{ fontSize: '.84rem', color: 'var(--color-danger)' }}>{checkError}</span>}
        </div>
        <p className="subtle" style={{ margin: '12px 0 0', fontSize: '.84rem' }}>
          The image runs its own entrypoint; the variables below are what NexusInfra passes in.
          Restart on failure is <strong>{autoRestart ? 'on' : 'off'}</strong>.
        </p>
      </div>
    </>
  );
}

/** Docker's own stop timeout, for a server that has none set. */
const DOCKER_STOP_TIMEOUT_SEC = 10;

/**
 * The Startup tab's environment variables. Who may edit the server edits them
 * here (`EnvEditor`); everyone else sees the names only — the API sends values
 * to editors alone. A game server's variables are its egg's, edited on the
 * Settings tab, so they are listed here, not edited.
 *
 * Saving stores the change for the next start. *Save and restart* stops the
 * server and starts it again: Docker's own restart keeps the old container and
 * its old environment, while a start makes a new one from the saved settings.
 */
function EnvironmentSection({
  deployment,
  running,
  canEdit,
  canRestart,
  onSaved,
}: {
  deployment: DeploymentDetail;
  running: boolean;
  canEdit: boolean;
  canRestart: boolean;
  onSaved: () => Promise<void> | void;
}) {
  const { toast } = useToast();
  const stored = deployment.env;
  const secretKeys = deployment.secretEnvKeys ?? [];
  const initial = () => rowsFromEnv(stored ?? {}, secretKeys);
  const [rows, setRows] = useState<EnvRow[]>(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A fresh load from the server (after a save, or another tab's change) resets the editor.
  const storedKey = JSON.stringify([stored, secretKeys]);
  useEffect(() => setRows(rowsFromEnv(JSON.parse(storedKey)[0] ?? {}, JSON.parse(storedKey)[1])), [storedKey]);

  const heading = (
    <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 12 }}>
      Environment variables
      <InfoHint text="Passed to the container when it starts. A change applies the next time the server starts, or now with Save and restart." label="Environment variables help" />
    </strong>
  );

  const names = deployment.envKeys ?? Object.keys(stored ?? {});
  const game = isGameServer(deployment);
  if (!canEdit || stored === undefined || game) {
    return (
      <>
        {heading}
        {names.length === 0 ? (
          <div className="card" style={{ padding: '20px 22px' }}>
            <p className="subtle" style={{ margin: 0, fontSize: '.86rem' }}>No environment variables are set for this server.</p>
          </div>
        ) : (
          <div style={listCard}>
            {names.map((key) => (
              <div key={key} style={rowCss}>
                <span className="mono" style={{ flex: 'none', minWidth: 160, fontSize: '.84rem', fontWeight: 600 }}>{key}</span>
                {stored !== undefined && (
                  <span className="mono muted" style={{ fontSize: '.84rem', wordBreak: 'break-all' }}>
                    {secretKeys.includes(key) ? '••••••••' : stored[key]}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
        <p className="subtle" style={{ margin: '10px 0 0', fontSize: '.82rem' }}>
          {stored === undefined
            ? 'Values are shown only to people who can edit this server.'
            : game && canEdit
              ? 'A game server\'s variables are its settings — change them on the Settings tab.'
              : null}
        </p>
      </>
    );
  }

  const next = rowsToEnv(rows);
  const dirty = JSON.stringify(next) !== JSON.stringify(rowsToEnv(initial()));
  const invalid = Object.keys(envRowProblems(rows)).length > 0;

  const waitUntilStopped = async () => {
    // The server's own shutdown time, plus a minute for the rest of the stop.
    const until = Date.now() + ((deployment.stopTimeoutSec ?? DOCKER_STOP_TIMEOUT_SEC) + 60) * 1000;
    while (Date.now() < until) {
      const d = await getDeployment(deployment.id);
      if (d.status !== 'running' && d.status !== 'pending') return true;
      await new Promise((r) => setTimeout(r, 1500));
    }
    return false;
  };

  const save = async (restart: boolean) => {
    setError(null);
    setBusy('Saving…');
    try {
      await updateDeployment(deployment.id, next);
      if (restart) {
        setBusy('Stopping…');
        await stopDeployment(deployment.id);
        if (!(await waitUntilStopped())) {
          toast('Saved, but the server has not stopped yet. Start it again once it has, and the new variables apply.', 'error', 'Environment');
          return;
        }
        setBusy('Starting…');
        await startDeployment(deployment.id);
        toast('Saved — the server is starting with the new variables', 'success', 'Environment');
      } else {
        toast(running ? 'Saved — the variables apply the next time this server starts' : 'Saved — the variables apply when this server starts', 'success', 'Environment');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the variables');
    } finally {
      setBusy(null);
      await onSaved();
    }
  };

  return (
    <>
      {heading}
      <div className="card" style={{ padding: '18px 20px' }}>
        <EnvEditor rows={rows} onChange={setRows} locked={deployment.lockedEnvKeys ?? []} idPrefix="startup-env" />
        {error && <p role="alert" className="alert alert--error" style={{ margin: '14px 0 0' }}>{error}</p>}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--color-border)' }}>
          <button className="btn btn--primary btn--sm" data-ripple disabled={!dirty || invalid || busy !== null} onClick={() => void save(false)}>
            {busy ?? 'Save'}
          </button>
          {running && canRestart && (
            <button className="btn btn--secondary btn--sm" data-ripple disabled={!dirty || invalid || busy !== null} onClick={() => void save(true)}>
              Save and restart
            </button>
          )}
          {dirty && busy === null && (
            <>
              <span className="subtle" role="status" style={{ fontSize: '.84rem' }}>Unsaved changes</span>
              <button type="button" className="link-button" style={{ fontSize: '.84rem' }} onClick={() => setRows(initial())}>
                Discard
              </button>
            </>
          )}
        </div>
      </div>
    </>
  );
}

/**
 * Change a server's configuration after creation (#220). Until this existed the
 * config was frozen: correcting a typo in a name meant deleting the server, and
 * its databases, backups, schedules and subusers went with it.
 *
 * Nothing here restarts the container. A settings form that silently bounced
 * someone's running server would be a worse surprise than one that waits, so the
 * change is stored and applied the next time it starts — and the form says so.
 */
function ConfigEditor({ deployment, onSaved }: { deployment: DeploymentDetail; onSaved: () => Promise<void> | void }) {
  const { toast } = useToast();
  const outsideRange = useOutsideRangeOverride();
  const [name, setName] = useState(deployment.name);
  const [image, setImage] = useState(deployment.dockerImage);
  const storedLogin = deployment.registryCredentialId ?? null;
  const [loginId, setLoginId] = useState<string | null>(storedLogin);
  const logins = useRegistryLogins();
  const [ports, setPorts] = useState(() => JSON.stringify(deployment.ports ?? {}, null, 2));
  const [autoRestart, setAutoRestart] = useState(Boolean(deployment.autoRestart));
  const [persist, setPersist] = useState(() => (deployment.persistPaths ?? []).join(', '));
  const [stopTimeout, setStopTimeout] = useState(() => (deployment.stopTimeoutSec ? String(deployment.stopTimeoutSec) : ''));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // A server created from an egg is edited through that egg's own fields (#272):
  // the same labels, descriptions and validation as when it was created, rather
  // than a textarea of raw JSON with nothing to stop you deleting EULA.
  const [egg, setEgg] = useState<Egg | null>(null);
  const [eggValues, setEggValues] = useState<Record<string, string>>({});
  /**
   * Every answer with its stored value or default filled in — what a variable's
   * condition is evaluated against, and what the API will build from (#311).
   */
  const answeredValues: Record<string, string> = {};
  for (const v of egg?.variables ?? []) answeredValues[v.key] = eggValues[v.key] ?? deployment.env?.[v.key] ?? v.default;
  useEffect(() => {
    void listEggs()
      .then((list) => setEgg(list.find((e) => e.id === deployment.type) ?? null))
      .catch(() => undefined);
  }, [deployment.type]);

  // The published host port is what someone about to forward a port on their
  // router actually needs, so it gets its own control instead of living inside
  // the JSON blob.
  const [firstPort, ...restPorts] = Object.entries(deployment.ports ?? {});
  const [hostPort, setHostPort] = useState(firstPort?.[0] ?? '');
  // With no port published (a server reached by a domain), typing one publishes the game's own.
  const containerPort = firstPort?.[1] ?? Object.values(egg?.ports ?? {})[0] ?? '';
  const otherPorts = Object.fromEntries(restPorts);

  const parseMap = (text: string, label: string): Record<string, string> => {
    const value: unknown = JSON.parse(text || '{}');
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a JSON object`);
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
  };

  const save = async (allowPortsOutsideRange = false): Promise<void> => {
    setError(null);
    let parsedPorts: Record<string, string>;
    try {
      parsedPorts = parseMap(ports, 'Ports');
    } catch (e) {
      return setError(e instanceof Error ? e.message : 'Ports must be a JSON object');
    }
    if (!name.trim()) return setError('A name is required');
    if (!image.trim()) return setError('An image is required');
    const stopTimeoutSec = stopTimeout.trim() === '' ? null : Number(stopTimeout.trim());
    if (stopTimeoutSec !== null && !(Number.isInteger(stopTimeoutSec) && stopTimeoutSec >= 1 && stopTimeoutSec <= 600)) {
      return setError('Time to shut down is whole seconds from 1 to 600 — or empty for 10');
    }

    setBusy(true);
    try {
      await updateDeployment(deployment.id, {
        name: name.trim(),
        // An egg owns its image and environment; sending them would be ignored
        // anyway, and offering them would suggest otherwise. The environment of
        // any other server is edited on the Startup tab, so it is not sent here.
        ...(egg ? { eggValues } : { dockerImage: image.trim() }),
        // Sent only when changed: keeping a login needs no permission (R6).
        ...(!egg && loginId !== storedLogin ? { registryCredentialId: loginId } : {}),
        // Only the first mapping has a control; the rest are carried through
        // untouched. Rewriting the map from that one field would silently drop
        // the others — Valheim publishes a second port for the Steam query, and
        // losing it takes the server out of the browser (#313).
        ports: egg && hostPort.trim() && containerPort ? { ...otherPorts, [hostPort.trim()]: containerPort } : parsedPorts,
        autoRestart,
        persistPaths: parsePathList(persist),
        stopTimeoutSec,
        ...(allowPortsOutsideRange ? { allowPortsOutsideRange } : {}),
      });
      toast('Configuration saved — it applies the next time this server starts', 'success', 'Settings');
      await onSaved();
    } catch (e) {
      const answer = await outsideRange(e);
      if (answer.retry) return save(true);
      setError(answer.message ?? 'Could not save the configuration');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ padding: '20px 22px', marginBottom: 18 }}>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 6 }}>
        Server configuration
        <InfoHint text="Name, image and published ports. Saving stores the change; the running container is left alone and picks it up the next time the server starts." label="Server configuration help" />
      </strong>
      <p className="subtle" style={{ margin: '0 0 16px', fontSize: '.84rem' }}>
        Changes take effect the next time this server starts — nothing is restarted for you.
      </p>

      <div className="field">
        <label className="field__label" htmlFor="cfg-name">Name</label>
        <input id="cfg-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      {egg ? (
        <>
          <div className="field">
            <label className="field__label" htmlFor="cfg-port">
              Public port
              <InfoHint text="The port on the node this server is reachable on, and the one to forward on your router. Inside the container it stays the port the game expects." label="Public port help" />
            </label>
            <input id="cfg-port" className="input mono" value={hostPort} onChange={(e) => setHostPort(e.target.value)} />
            <span className="field__hint">
              Reaches {containerPort} inside the container. Changing it takes effect on the next start.
            </span>
          </div>
          {/*
            The heap is not offered here (#308). It follows the memory limit, and
            on every write the API derives it again unless one is sent — so a
            field showing the stored value would look editable while quietly being
            replaced. The limit is what to change, in Resources below (#381).
          */}
          {egg.variables
            .filter((v) => v.key !== egg.memoryVariable)
            // A variable that does not apply to the chosen software is not shown
            // and not sent — the same rule the API builds by (#311).
            .filter((v) => variableApplies(v, answeredValues))
            .map((v) => (
              <EggConfigField
                key={v.key}
                variable={v}
                value={eggValues[v.key] ?? deployment.env?.[v.key] ?? v.default}
                onChange={(val) => setEggValues((prev) => ({ ...prev, [v.key]: val }))}
              />
            ))}
          {egg.memoryVariable && (
            <p className="subtle" style={{ margin: '0 0 14px', fontSize: '.82rem' }}>
              Java heap: <strong className="mono">{deployment.env?.[egg.memoryVariable] ?? '—'}</strong>, derived from this
              server&apos;s memory limit. Change the limit under Resources and the heap follows it.
            </p>
          )}
        </>
      ) : (
        <>
          <div className="field">
            <label className="field__label" htmlFor="cfg-image">Docker image</label>
            <input id="cfg-image" className="input mono" value={image} onChange={(e) => setImage(e.target.value)} />
          </div>
          <RegistryLoginSelect logins={logins} image={image} value={loginId} onChange={setLoginId} id="cfg-login" />
          <div className="field">
            <label className="field__label" htmlFor="cfg-ports">Ports <span className="subtle" style={{ fontWeight: 400 }}>(host : container, as JSON)</span></label>
            <textarea id="cfg-ports" className="input mono" rows={3} value={ports} onChange={(e) => setPorts(e.target.value)} style={{ resize: 'vertical' }} />
          </div>
          <p className="field__hint" style={{ margin: '0 0 14px' }}>
            Environment variables are on the Startup tab.
          </p>
        </>
      )}
      <div className="field">
        <label className="field__label" htmlFor="cfg-persist">
          Persistent directories
          <InfoHint
            text={`Kept when the server stops, restarts or is updated; everything else is reset on each start.${egg ? ` ${egg.dataPath} is kept already, because the ${egg.name} recipe stores its data there.` : ''} Directories the image declares as volumes are kept automatically.`}
            label="Persistent directories help"
          />
        </label>
        <input id="cfg-persist" className="input mono" value={persist} onChange={(e) => setPersist(e.target.value)} placeholder="/data, /var/lib/app" />
      </div>
      <div className="field">
        <label className="field__label" htmlFor="cfg-stop-timeout">
          Time to shut down <span className="subtle" style={{ fontWeight: 400 }}>(seconds)</span>
          <InfoHint
            text="How long the server gets to save and exit when it is stopped, before it is killed. Servers that write data on the way out — databases, game worlds — may need more than the default 10 seconds. Applies from the next start."
            label="Time to shut down help"
          />
        </label>
        <input id="cfg-stop-timeout" className="input mono" inputMode="numeric" style={{ maxWidth: 140 }} value={stopTimeout} onChange={(e) => setStopTimeout(e.target.value)} placeholder="10" />
      </div>
      <label style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16, fontSize: '.86rem' }}>
        <input type="checkbox" checked={autoRestart} onChange={(e) => setAutoRestart(e.target.checked)} />
        Restart automatically if it stops unexpectedly
      </label>

      {error && <p role="alert" className="alert alert--error" style={{ marginBottom: 14 }}>{error}</p>}

      <button className="btn btn--primary btn--sm" data-ripple data-burst="success" disabled={busy} onClick={() => void save()}>
        {busy ? 'Saving…' : 'Save configuration'}
      </button>
    </div>
  );
}

/**
 * Move a stopped server to another node (#234). Shown to platform
 * administrators only — the API refuses everyone else — because it moves data
 * between machines, which is fleet management rather than a server role's call.
 */
function MigrateCard({ deployment, onMoved }: { deployment: DeploymentDetail; onMoved: () => Promise<void> | void }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const outsideRange = useOutsideRangeOverride();
  const [admin, setAdmin] = useState(false);
  const [nodes, setNodes] = useState<NodeView[]>([]);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void getCurrentUser()
      .then((me) => setAdmin(hasPermission(me, 'nodes.manage')))
      .catch(() => undefined);
    void listNodes()
      .then(setNodes)
      .catch(() => undefined);
  }, []);

  if (!admin) return null;
  const candidates = nodes.filter((n) => n.id !== deployment.nodeId && n.health === 'healthy' && !n.maintenance);
  const running = deployment.status === 'running' || deployment.status === 'pending';

  const move = async () => {
    const ok = await confirm({
      title: `Move ${deployment.name} to ${target}?`,
      message: `Its data and backups are copied to ${target}; once that has finished the server lives there and the copy on ${deployment.nodeId ?? 'its node'} is removed. If anything fails, nothing on the current node is touched.`,
      confirmLabel: 'Move server',
    });
    if (!ok) return;
    setBusy(true);
    const start = async (allowPortsOutsideRange: boolean) => {
      await migrateDeployment(deployment.id, target, allowPortsOutsideRange);
      toast(`Moving ${deployment.name} to ${target} — follow it in Activity`, 'success', 'Migration');
      await onMoved();
    };
    try {
      await start(false);
    } catch (e) {
      // Its ports outside the target's range: only administrators get here, so they may continue (#520).
      const answer = await outsideRange(e);
      try {
        if (answer.retry) await start(true);
        else toast(answer.message ?? 'Could not start the move', 'error', 'Migration');
      } catch (again) {
        toast(again instanceof Error ? again.message : 'Could not start the move', 'error', 'Migration');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ padding: '20px 22px', marginBottom: 18 }}>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 6 }}>
        Move to another node
        <InfoHint text="Copies the server's data volumes and backups to another node, points the server there, then removes them from the old node. The server must be stopped. A server running on an imported directory cannot be moved, because that directory exists only on its node." label="Move to another node help" />
      </strong>
      <p className="subtle" style={{ margin: '0 0 14px', fontSize: '.84rem' }}>
        Currently on <strong className="mono">{deployment.nodeId ?? 'no node'}</strong>.{' '}
        {running ? 'Stop the server to move it.' : candidates.length ? '' : 'No other healthy node is available.'}
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <select className="select" value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Node to move to" disabled={running || !candidates.length || deployment.migrating} style={{ width: 'auto', minWidth: 220 }}>
          <option value="">Choose a node…</option>
          {candidates.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name}{n.location ? ` (${n.location})` : ''}
            </option>
          ))}
        </select>
        <button className="btn btn--secondary btn--sm" data-ripple onClick={() => void move()} disabled={!target || running || busy || deployment.migrating}>
          {busy || deployment.migrating ? 'Moving…' : 'Move server'}
        </button>
      </div>
    </div>
  );
}

/** One egg variable on the edit form - the same shape the creation form uses. */
function EggConfigField({ variable, value, onChange }: { variable: EggVariable; value: string; onChange: (v: string) => void }) {
  const id = `cfg-egg-${variable.key}`;
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {variable.label}
        <InfoHint text={variable.description} label={`${variable.label} help`} />
      </label>
      {variable.kind === 'version' ? (
        <VersionSelect id={id} value={value} options={variable.options ?? []} onChange={onChange} />
      ) : variable.kind === 'choice' ? (
        <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
          {(variable.options ?? []).map((o) => (
            <option key={o} value={o}>{o}</option>
          ))}
        </select>
      ) : variable.kind === 'boolean' ? (
        <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="true">On</option>
          <option value="false">Off</option>
        </select>
      ) : (
        <input
          id={id}
          className={variable.kind === 'integer' ? 'input mono' : 'input'}
          type={variable.kind === 'integer' ? 'number' : 'text'}
          min={variable.min}
          max={variable.max}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      <span className="field__hint">{variable.description}</span>
    </div>
  );
}

function SettingsTab({
  deployment,
  allows,
  onDelete,
  onSaved,
}: {
  deployment: DeploymentDetail;
  allows: (p: ServerPermission) => boolean;
  onDelete: () => void;
  onSaved: () => Promise<void> | void;
}) {
  const { toast } = useToast();
  const id = deployment.id;
  const teamId = deployment.teamId ?? null;
  const [teams, setTeams] = useState<Team[]>([]);
  const [team, setTeam] = useState<string>(teamId ?? '');

  // Which teams this server can be shared with — only ones the caller is in, so
  // a server can't be pushed onto strangers (the API enforces the same rule).
  useEffect(() => {
    void listTeams().then(setTeams).catch(() => undefined);
  }, []);

  const share = async (next: string) => {
    setTeam(next);
    try {
      await setServerTeam(id, next || null);
      toast(next ? 'Server shared with the team' : 'Server no longer shared with a team', 'success', 'Teams');
    } catch (e) {
      setTeam(teamId ?? '');
      toast(e instanceof Error ? e.message : 'Could not change the team', 'error', 'Teams');
    }
  };

  return (
    <>
      {/* Keyed on the ports: the Domains card can close one, and a form still holding it would open it again. */}
      {allows('server.edit') && <ConfigEditor key={JSON.stringify(deployment.ports ?? {})} deployment={deployment} onSaved={onSaved} />}
      {allows('server.edit') && <ResourcesEditor deployment={deployment} onSaved={onSaved} />}
      {allows('server.edit') && <RunOptionsEditor key={JSON.stringify(deployment.run ?? {})} deployment={deployment} onSaved={onSaved} />}
      {/* A group's servers all run on its node; moving one alone is refused. */}
      {deployment.groupId ? null : <MigrateCard deployment={deployment} onMoved={onSaved} />}
      <ServerDomains deployment={deployment} onSaved={onSaved} />
      <div className="card" style={{ padding: '20px 22px', marginBottom: 18 }}>
        <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 6 }}>
          Share with a team
          <InfoHint text="Everyone in the team gets their team role on this server, without being invited to it individually. The server stays yours — detaching it, or deleting the team, only removes the sharing." label="Team sharing help" />
        </strong>
        <p className="subtle" style={{ margin: '0 0 14px', fontSize: '.84rem' }}>
          {teams.length ? 'Only teams you belong to are listed.' : 'You are not in any team yet — create one on the Teams page.'}
        </p>
        <select className="select" value={team} onChange={(e) => void share(e.target.value)} aria-label="Team for this server" disabled={!teams.length} style={{ width: 'auto', minWidth: 220 }}>
          <option value="">Not shared with a team</option>
          {teams.map((t) => (
            <option key={t.id} value={t.id}>{t.name}</option>
          ))}
        </select>
      </div>
      {/*
        A "Reinstall" card used to sit here, wired to a 'Not wired yet' toast. It
        was never implementable as written: there is no install script to re-run,
        and Start already recreates the container from the saved config, so
        reinstalling would be stop + start under a different name (#219). It comes
        back when there is something distinct to do — pulling a fresh image (#239)
        or rebuilding from a template (#231).
      */}
      {allows('server.transfer') && <TransferCard deployment={deployment} onTransferred={onSaved} />}
      {/* Owner-only, as the API: anyone else's click would only be refused. */}
      {allows('server.delete') && (
        <DangerZone>
          <DangerAction
            title="Delete this server"
            description="Removes it with its files, databases and backups. This cannot be undone."
            label="Delete server"
            onClick={onDelete}
          />
        </DangerZone>
      )}
    </>
  );
}

/**
 * Hand this server to someone else (#230).
 *
 * Deliberately two deliberate steps rather than one button: the caller types the
 * address and chooses what they keep, and only then does the action appear. What
 * they keep is a real choice — staying on as an admin is the common case, and
 * "nothing" has to be picked on purpose, because after this request the panel
 * may not let them back in to fix a mistake.
 */
function TransferCard({ deployment, onTransferred }: { deployment: DeploymentDetail; onTransferred: () => Promise<void> | void }) {
  const { toast } = useToast();
  const [email, setEmail] = useState('');
  const [retain, setRetain] = useState<SubuserRole | ''>('admin');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await transferOwnership(deployment.id, email.trim(), retain || null);
      setEmail('');
      toast(
        retain ? `${email.trim()} now owns this server — you stay on as ${retain}` : `${email.trim()} now owns this server — you no longer have access`,
        'success',
        'Ownership'
      );
      await onTransferred();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not transfer this server', 'error', 'Ownership');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="card" style={{ padding: '20px 22px', marginBottom: 18 }} onSubmit={submit}>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 6 }}>
        Transfer ownership
        <InfoHint text="Makes another account the owner of this server. They must already have an account. Only the owner can delete a server or manage who has access, so transferring is how a server outlives the person who created it." label="Ownership transfer help" />
      </strong>
      <p className="subtle" style={{ margin: '0 0 14px', fontSize: '.84rem' }}>
        The new owner keeps every file, backup and database. Choose what you keep — you cannot undo this yourself afterwards.
      </p>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <input
          className="input"
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="new-owner@example.com"
          aria-label="Email of the new owner"
          style={{ width: 'auto', minWidth: 240 }}
        />
        <select
          className="select"
          value={retain}
          onChange={(e) => setRetain(e.target.value as SubuserRole | '')}
          aria-label="What you keep after the transfer"
          style={{ width: 'auto', minWidth: 220 }}
        >
          <option value="admin">I stay on as Admin</option>
          <option value="operator">I stay on as Operator</option>
          <option value="viewer">I stay on as Viewer</option>
          <option value="">I keep no access</option>
        </select>
        <button className="btn btn--primary btn--sm" data-ripple type="submit" disabled={busy || !email.trim()}>
          {busy ? 'Transferring…' : 'Transfer server'}
        </button>
      </div>
    </form>
  );
}
