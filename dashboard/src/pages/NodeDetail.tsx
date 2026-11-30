import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { listNodes, listAllDeployments, deregisterNode, getCurrentUser, listNodePorts, setNodePortRange, getNodeDisk, type NodeView, type DeploymentView, type NodePortAllocation } from '../api';
import { formatBytes, formatRelative } from '../format';
import { InfoHint } from '../components/InfoHint';
import { StatusBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { useDialog } from '../components/Dialog';
import { Loading } from '../components/Loading';
import { nodeCpuCard, nodeMemoryCard, diskCard, type StatCard } from '../statsView';

// Node detail (#125): a per-node view with live CPU/RAM meters, a session-scoped
// resource-history sparkline, the deployments hosted on it, and deregister. History
// isn't stored server-side, so we accumulate samples while the page is open.
const HISTORY = 60; // samples kept (~2 min at the 2s poll)

const cpuOf = (n: NodeView) => Math.round(n.cpuPercent ?? 0);
const ramOf = (n: NodeView) => (n.ramUsedMb != null && n.ramTotalMb ? Math.round((n.ramUsedMb / n.ramTotalMb) * 100) : 0);

export function NodeDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [node, setNode] = useState<NodeView | null>(null);
  const [deps, setDeps] = useState<DeploymentView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const history = useRef<Array<{ cpu: number; ram: number }>>([]);
  const [, tick] = useState(0);

  const load = useCallback(async () => {
    try {
      const [nodes, deployments] = await Promise.all([listNodes(), listAllDeployments()]);
      const n = nodes.find((x) => x.id === id) ?? null;
      setNode(n);
      setDeps(deployments.filter((d) => d.nodeId === id));
      if (n) history.current = [...history.current, { cpu: cpuOf(n), ram: ramOf(n) }].slice(-HISTORY);
      setError(null);
      setLoaded(true);
      tick((t) => t + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load');
      setLoaded(true);
    }
  }, [id]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [load]);

  const deregister = async () => {
    const ok = await confirm({
      title: `Deregister ${node?.name ?? id}?`,
      message: 'Its record is removed from the panel. The machine itself is untouched, and it will reappear if its agent keeps sending heartbeats.',
      confirmLabel: 'Deregister',
      danger: true,
    });
    if (!ok) return;
    try {
      await deregisterNode(id);
      toast('Node deregistered', 'error', 'Node');
      navigate('/');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Deregister failed', 'error', 'Node');
    }
  };

  if (error) return <div className="page"><p role="alert" className="alert alert--error">{error}</p></div>;
  if (!loaded) return <div className="page"><Loading /></div>;
  if (!node) return <div className="page"><div className="empty">Node not found.</div></div>;

  return (
    <div className="page">
      <button className="btn btn--ghost btn--sm" data-ripple onClick={() => navigate('/')} style={{ marginBottom: 18 }}>← Overview</button>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', marginBottom: 22 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <h1 style={{ fontSize: '1.5rem', overflow: 'hidden', textOverflow: 'ellipsis' }}>{node.name}</h1>
            <StatusBadge status={node.health} />
          </div>
          <div className="mono" style={{ marginTop: 5, fontSize: '.85rem', color: 'var(--color-text-subtle)' }}>
            {node.id}{node.location ? ` · 📍 ${node.location}` : ''}
          </div>
        </div>
        <button className="btn btn--danger" data-ripple data-burst="danger" onClick={deregister}>Deregister</button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(140px,1fr))', gap: 12, marginBottom: 24 }}>
        <StatBox label="CPU" card={nodeCpuCard(node.cpuPercent, node.cpuCores)} />
        <StatBox label="Memory" card={nodeMemoryCard(node.ramUsedMb, node.ramTotalMb)} />
        {/* Unknown, not empty, when the node cannot measure its disk (#276). */}
        <StatBox label="Disk" card={diskCard(node.diskUsedGb, node.diskTotalGb)} />
        <StatBox label="Servers" card={{ value: String(deps.length) }} />
      </div>

      <div className="card" style={{ padding: '18px 20px', marginBottom: 24 }}>
        <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 4 }}>Resource history</strong>
        <p className="subtle" style={{ margin: '0 0 14px', fontSize: '.8rem' }}>Live since this page opened (CPU / memory %).</p>
        <Sparkline series={history.current} />
        <div style={{ display: 'flex', gap: 16, marginTop: 10, fontSize: '.78rem' }}>
          <span style={{ color: 'var(--color-primary)' }}>● CPU {cpuOf(node)}%</span>
          <span style={{ color: 'var(--color-success)' }}>● Memory {ramOf(node)}%</span>
        </div>
      </div>

      <PortPool node={node} />
      <DiskByServer nodeId={node.id} />

      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 12 }}>Servers on this node</strong>
      <div style={{ border: '1px solid var(--color-border)', borderRadius: 'var(--radius-lg)', background: 'var(--color-surface)', overflow: 'hidden' }}>
        {deps.map((d) => (
          <button
            key={d.id}
            data-ripple
            onClick={() => navigate(`/servers/${d.id}`)}
            style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '13px 16px', width: '100%', textAlign: 'left', border: 'none', borderBottom: '1px solid var(--color-border)', background: 'transparent', color: 'var(--color-text)', cursor: 'pointer', font: 'inherit' }}
          >
            <span style={{ flex: 1, minWidth: 0, fontWeight: 600, fontSize: '.9rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}</span>
            <span className="mono subtle" style={{ fontSize: '.78rem' }}>{d.dockerImage}</span>
            <StatusBadge status={d.status} />
          </button>
        ))}
        {deps.length === 0 && <div className="empty">No servers on this node.</div>}
      </div>
    </div>
  );
}

/**
 * The node's host-port pool and who holds what (#233). Administrators only —
 * the API refuses everyone else, and the list names servers they may not see.
 */
function PortPool({ node }: { node: NodeView }) {
  const { toast } = useToast();
  const [admin, setAdmin] = useState(false);
  const [held, setHeld] = useState<NodePortAllocation[]>([]);
  const [start, setStart] = useState(node.portRangeStart != null ? String(node.portRangeStart) : '');
  const [end, setEnd] = useState(node.portRangeEnd != null ? String(node.portRangeEnd) : '');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    void listNodePorts(node.id)
      .then(setHeld)
      .catch(() => undefined);
  }, [node.id]);

  useEffect(() => {
    void getCurrentUser()
      .then((me) => {
        const isAdmin = me.platformRole === 'admin' || me.platformRole === 'owner';
        setAdmin(isAdmin);
        if (isAdmin) refresh();
      })
      .catch(() => undefined);
  }, [refresh]);

  if (!admin) return null;

  const save = async () => {
    setBusy(true);
    try {
      const range = start.trim() || end.trim() ? { start: Number(start), end: Number(end) } : null;
      const r = await setNodePortRange(node.id, range);
      toast(
        range
          ? `Port range saved${r.outsideRange ? ` — ${r.outsideRange} port${r.outsideRange === 1 ? ' is' : 's are'} already in use outside it and kept` : ''}`
          : 'Port range removed — any free port may be named',
        'success',
        'Node',
      );
      refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save the range', 'error', 'Node');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ padding: '18px 20px', marginBottom: 24 }}>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 10 }}>
        Host ports
        <InfoHint text="With a range, servers here may only use ports inside it, and a port written as auto takes the lowest free one. Without a range any free port may be named. Two servers on one node can never hold the same port." label="Host ports help" />
      </strong>
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: 14 }}>
        <label>
          <span className="field__label" style={{ fontSize: '.78rem' }}>From</span>
          <input className="input" type="number" min={1} max={65535} value={start} onChange={(e) => setStart(e.target.value)} placeholder="none" aria-label="Port range start" style={{ width: 120 }} />
        </label>
        <label>
          <span className="field__label" style={{ fontSize: '.78rem' }}>To</span>
          <input className="input" type="number" min={1} max={65535} value={end} onChange={(e) => setEnd(e.target.value)} placeholder="none" aria-label="Port range end" style={{ width: 120 }} />
        </label>
        <button className="btn btn--secondary btn--sm" data-ripple disabled={busy} onClick={() => void save()} style={{ minHeight: 40 }}>
          Save range
        </button>
      </div>
      {held.length === 0 ? (
        <p className="subtle" style={{ margin: 0, fontSize: '.84rem' }}>No ports are held on this node.</p>
      ) : (
        <table className="table" style={{ fontSize: '.84rem' }}>
          <thead>
            <tr>
              <th>Port</th>
              <th>Server</th>
            </tr>
          </thead>
          <tbody>
            {held.map((a) => (
              <tr key={a.port}>
                <td className="mono">
                  {a.port}
                  {a.primary && <span className="subtle"> · primary</span>}
                </td>
                <td>{a.name ?? a.deploymentId}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/**
 * Which server is using this node's disk (#347), largest first. Administrators
 * only, like the port pool: it names every account's servers. A volume the
 * panel has no server for is data a deletion left behind — named, because it is
 * the first place to look when a disk fills.
 */
function DiskByServer({ nodeId }: { nodeId: string }) {
  const navigate = useNavigate();
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof getNodeDisk>> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void getCurrentUser()
      .then((me) => {
        if (me.platformRole !== 'admin' && me.platformRole !== 'owner') return;
        return getNodeDisk(nodeId).then((u) => live && setUsage(u));
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : 'Could not measure'));
    return () => {
      live = false;
    };
  }, [nodeId]);

  if (!usage && !error) return null;
  const rows = Array.isArray(usage?.deployments) ? usage.deployments : [];
  const total = (d: { volumesBytes: number | null; writableBytes: number | null }) => (d.volumesBytes == null ? null : d.volumesBytes + (d.writableBytes ?? 0));

  return (
    <div className="card" style={{ padding: '18px 20px', marginBottom: 24 }}>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 4 }}>
        Disk by server
        <InfoHint text="Each server's data volumes plus its container's own layer, as the node measures them. Measured, not limited: nothing caps a server's disk yet." label="Disk by server help" />
      </strong>
      {error ? (
        <p role="alert" className="alert alert--error" style={{ marginBottom: 0 }}>{error}</p>
      ) : rows.length === 0 ? (
        <p className="subtle" style={{ margin: 0, fontSize: '.84rem' }}>No server keeps data on this node.</p>
      ) : usage ? (
        <>
          <p className="subtle" style={{ margin: '0 0 12px', fontSize: '.8rem' }}>Measured {formatRelative(usage.measuredAt)}.</p>
          <table className="table" style={{ fontSize: '.84rem' }}>
            <thead>
              <tr>
                <th>Server</th>
                <th>Data</th>
                <th className="wide-only">Container layer</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <tr key={d.deploymentId}>
                  <td>
                    {d.known ? (
                      <button className="name-btn" onClick={() => navigate(`/servers/${d.deploymentId}`)}>{d.name}</button>
                    ) : (
                      <span title={d.deploymentId}>
                        <span className="badge badge--warning">no server</span> <span className="mono subtle">{d.deploymentId.slice(0, 8)}</span>
                      </span>
                    )}
                  </td>
                  <td className="tnum">{formatBytes(d.volumesBytes)}</td>
                  <td className="tnum wide-only">{formatBytes(d.writableBytes)}</td>
                  <td className="tnum" style={{ fontWeight: 600 }}>{formatBytes(total(d))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </div>
  );
}

function StatBox({ label, card }: { label: string; card: StatCard }) {
  return (
    <div style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius)', padding: '13px 16px' }}>
      <div style={{ fontSize: '.74rem', textTransform: 'uppercase', letterSpacing: '.04em', color: 'var(--color-text-subtle)', marginBottom: 4 }}>{label}</div>
      <div className="tnum" style={{ fontSize: '1.3rem', fontWeight: 700 }}>{card.value}</div>
      {card.note && <div className="tnum subtle" style={{ fontSize: '.78rem', marginTop: 2 }}>{card.note}</div>}
    </div>
  );
}

// A tiny two-series (CPU/memory) sparkline over a 0–100 range, drawn as inline SVG.
function Sparkline({ series }: { series: Array<{ cpu: number; ram: number }> }) {
  const W = 600;
  const H = 90;
  if (series.length < 2) return <div className="empty" style={{ height: H }}>Collecting samples…</div>;
  const x = (i: number) => (i / (series.length - 1)) * W;
  const y = (v: number) => H - (Math.max(0, Math.min(100, v)) / 100) * H;
  const path = (key: 'cpu' | 'ram') => series.map((s, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(s[key]).toFixed(1)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="CPU and memory history" style={{ width: '100%', height: H, display: 'block' }}>
      <line x1="0" y1={H / 2} x2={W} y2={H / 2} stroke="var(--color-border)" strokeWidth="1" strokeDasharray="4 4" />
      <path d={path('ram')} fill="none" stroke="var(--color-success)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      <path d={path('cpu')} fill="none" stroke="var(--color-primary)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
