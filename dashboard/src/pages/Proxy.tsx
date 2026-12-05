import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ApiError,
  addServerRoute,
  getDeployment,
  getProxyOverview,
  listDeployments,
  removeServerRoute,
  updateServerRoute,
  setNodeProxy,
  type DeploymentView,
  type ProxyOverviewNode,
  type ProxyOverviewRoute,
  type ProxyRole,
} from '../api';
import { useEdition } from '../edition';
import { ADDRESS_SOURCE_LABELS, PROXY_ROLE_LABELS, dnsTargets, normalizeDomain, parseRangesText, proxyStatusLine, syncProblem, tcpContainerPorts } from '../proxyView';
import { InfoHint } from '../components/InfoHint';
import { useDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';

// The Proxy tab: the cluster's reverse proxy in one place — every node's part
// in it, and every domain with where it answers. Platform administrators on a
// community panel; the API answers 403 to anyone else, and the nav hides the
// link, which is convenience only. A server's own Domains card (its Settings
// tab) stays, for when you are working on that server.

type Overview = Awaited<ReturnType<typeof getProxyOverview>>;

export function Proxy() {
  const { isHosted } = useEdition();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const d = await getProxyOverview();
      // An answer that is not the overview (an older orchestrator) is left out rather than crashing the page.
      if (d && Array.isArray(d.nodes) && Array.isArray(d.routes)) setData(d);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 403 ? 'Only platform administrators can see this page.' : e instanceof Error ? e.message : 'Could not load the proxy');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!isHosted) void load();
  }, [isHosted, load]);

  if (isHosted) {
    return (
      <div className="page page--wide">
        <h1>Proxy</h1>
        <p className="subtle">The built-in reverse proxy is part of the community edition.</p>
      </div>
    );
  }

  const entries = (data?.nodes ?? []).filter((n) => n.role === 'entry').map((n) => ({ address: n.effectiveAddress?.address ?? null }));
  const dns = dnsTargets(entries);

  return (
    <div className="page page--wide">
      <h1 style={{ marginBottom: 6 }}>Proxy</h1>
      <p className="subtle" style={{ marginTop: 0 }}>
        Domains for your servers, wherever they run. Entry nodes take the web traffic for every domain and send it on to the node the server is on,
        so a server that moves keeps its domain.
      </p>
      <button className="btn btn--ghost btn--sm" onClick={() => void load()} disabled={busy} style={{ marginBottom: 16 }}>
        {busy ? 'Checking…' : 'Check again'}
      </button>
      {error && (
        <p role="alert" className="alert alert--error">
          {error}
        </p>
      )}
      {data && (
        <>
          {!dns && (
            <p role="note" className="alert alert--warning" style={{ marginBottom: 18, fontSize: '.88rem' }}>
              No node is an entry node yet, so no domain is answered. Make one an entry node below — usually the one your router forwards ports 80 and 443 to.
            </p>
          )}

          <h2 style={{ fontSize: '1.05rem', margin: '0 0 10px' }}>Nodes</h2>
          {data.nodes.map((n) => (
            <ProxyNode key={n.id} node={n} onChanged={() => void load()} />
          ))}

          <h2 style={{ fontSize: '1.05rem', margin: '26px 0 10px', display: 'flex', alignItems: 'center', gap: 6 }}>
            Domains
            {dns && <InfoHint label="Where to point DNS" text={`Point your domains' DNS — and your router's ports 80 and 443 — at ${dns}.`} />}
          </h2>
          <DomainList routes={data.routes} nodes={data.nodes} onChanged={() => void load()} />
        </>
      )}
    </div>
  );
}

/** One node's part in the proxy: its role, its address, what counts as its LAN, and what it is doing. */
export function ProxyNode({ node, onChanged }: { node: ProxyOverviewNode; onChanged: () => void }) {
  const { toast } = useToast();
  const [address, setAddress] = useState(node.address ?? '');
  const [ranges, setRanges] = useState(node.lanRanges.join('\n'));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setAddress(node.address ?? '');
    setRanges(node.lanRanges.join('\n'));
  }, [node.address, node.lanRanges]);

  const save = async (patch: { role?: ProxyRole; address?: string | null; lanRanges?: string[] | null }, done: string) => {
    setError(null);
    setBusy(true);
    try {
      const r = await setNodeProxy(node.id, patch);
      const problem = syncProblem(r.sync);
      toast(problem ?? done, problem ? 'error' : 'success', node.name);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  const status = proxyStatusLine(node);
  const detected = node.effectiveAddress ?? null;
  const configured = node.agent.reachable ? node.agent.status.configuredPorts : null;
  const typedAddress = address.trim();
  // The role goes with the address in the field, so both are set in one go the first time.
  const setRole = (role: ProxyRole) =>
    void save({ role, ...(typedAddress && typedAddress !== node.address ? { address: typedAddress } : {}) }, role === 'off' ? 'Reverse proxy switched off' : `Now ${role === 'entry' ? 'an entry node' : 'an internal node'}`);

  return (
    <section className="card" aria-label={`Proxy on ${node.name}`} style={{ padding: '16px 18px', marginBottom: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
        <Link to={`/nodes/${encodeURIComponent(node.id)}`} style={{ fontWeight: 600 }}>
          {node.name}
        </Link>
        {/* Plain text, not a badge: badges capitalise every word, and these are sentences. */}
        <span role="status" style={{ fontSize: '.82rem', color: status.tone === 'ok' ? 'var(--color-success)' : status.tone === 'warn' ? 'var(--color-warning)' : 'var(--color-text-muted)' }}>
          {status.tone === 'ok' ? '● ' : status.tone === 'warn' ? '▲ ' : '○ '}
          {status.text}
        </span>
      </div>
      {error && (
        <p role="alert" className="alert alert--error" style={{ margin: '0 0 12px' }}>
          {error}
        </p>
      )}
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
        <label style={{ flex: '1 1 240px', minWidth: 0 }}>
          <span className="field__label" style={{ fontSize: '.78rem' }}>
            Role
            <InfoHint
              text="An entry node takes the web traffic for every domain on ports 80 and 443 and sends it on to the node the server runs on. An internal node only serves its own servers, to the entry nodes, on its forwarding port. Ports: PROXY_HTTP_PORT, PROXY_HTTPS_PORT and PROXY_FORWARD_PORT on the node agent. The proxy has no dashboard and no Docker access; this page is the only way to change it."
              label="Role help"
            />
          </span>
          <select className="input" value={node.role} disabled={busy} onChange={(e) => setRole(e.target.value as ProxyRole)} aria-label={`Role of ${node.name}`}>
            {(Object.keys(PROXY_ROLE_LABELS) as ProxyRole[]).map((r) => (
              <option key={r} value={r}>
                {PROXY_ROLE_LABELS[r]}
              </option>
            ))}
          </select>
        </label>
        <label style={{ flex: '1 1 180px', minWidth: 0 }}>
          <span className="field__label" style={{ fontSize: '.78rem' }}>
            Address <span className="subtle" style={{ fontWeight: 400 }}>(optional — only to override)</span>
          </span>
          <input
            className="input mono"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={detected && detected.source !== 'set' ? detected.address : 'e.g. 192.168.1.10'}
            autoComplete="off"
            spellCheck={false}
            aria-label={`Address override for ${node.name}`}
          />
        </label>
        <button
          className="btn btn--secondary btn--sm"
          data-ripple
          disabled={busy || typedAddress === (node.address ?? '')}
          onClick={() => void save({ address: typedAddress || null }, 'Address saved')}
          style={{ minHeight: 40 }}
        >
          {typedAddress || !node.address ? 'Save address' : 'Use the detected address'}
        </button>
      </div>
      <p style={{ margin: '0 0 4px', fontSize: '.84rem' }}>
        {detected ? (
          <>
            Reached at <span className="mono">{detected.address}</span> <span className="subtle">({ADDRESS_SOURCE_LABELS[detected.source]})</span>
          </>
        ) : (
          <span style={{ color: 'var(--color-warning)' }}>No address found for this node yet — type its LAN address above.</span>
        )}
      </p>
      <p className="subtle" style={{ margin: '0 0 10px', fontSize: '.8rem' }}>
        The node&apos;s own address on the LAN, found again every few minutes so a changed IP is followed: the entry nodes send to it there, and an entry
        node&apos;s address is the only one the other proxies let in. Type one only if it picks the wrong network (a VPN, say).
        {configured && (
          <>
            {' '}
            Forwarding port: <span className="mono">{configured.forward}</span>.
          </>
        )}
      </p>
      {node.connection === 'outbound' && node.role !== 'off' && (
        <p role="note" className="alert alert--warning" style={{ margin: '0 0 10px', fontSize: '.84rem' }}>
          This node is behind NAT (its agent dials in), so the entry nodes cannot reach its proxy. Its servers&apos; domains are answered only{' '}
          {node.role === 'entry' ? 'by this node itself' : 'once it can be reached'}.
        </p>
      )}
      <details>
        <summary style={{ cursor: 'pointer', fontSize: '.84rem' }}>
          LAN ranges {node.lanRangesAreDefault ? <span className="subtle">(the private ranges)</span> : <span className="subtle">({node.lanRanges.length} set)</span>}
        </summary>
        <label style={{ display: 'block', margin: '10px 0 8px' }}>
          <textarea className="input mono" rows={4} value={ranges} onChange={(e) => setRanges(e.target.value)} aria-label={`LAN ranges of ${node.name}, one per line`} spellCheck={false} style={{ fontSize: '.82rem', resize: 'vertical' }} />
        </label>
        <p className="subtle" style={{ margin: '0 0 10px', fontSize: '.8rem' }}>
          Who a LAN-only domain answers when it comes in through this node, by the address the connection comes from. One range per line.
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn--secondary btn--sm" data-ripple disabled={busy} onClick={() => void save({ lanRanges: parseRangesText(ranges) }, 'LAN ranges saved')}>
            Save ranges
          </button>
          {!node.lanRangesAreDefault && (
            <button className="btn btn--ghost btn--sm" data-ripple disabled={busy} onClick={() => void save({ lanRanges: null }, 'LAN ranges back to the private ranges')}>
              Use the private ranges
            </button>
          )}
        </div>
      </details>
    </section>
  );
}

/** Every domain in the cluster, where it answers, and a form to add one to any server. */
function DomainList({ routes, nodes, onChanged }: { routes: ProxyOverviewRoute[]; nodes: ProxyOverviewNode[]; onChanged: () => void }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const names = new Map(nodes.map((n) => [n.id, n.name]));
  /** The route being changed, with the row's values. */
  const [editing, setEditing] = useState<{ id: string; port: string; lanOnly: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (route: ProxyOverviewRoute) => {
    if (!editing) return;
    const containerPort = Number(editing.port);
    if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
      toast('The container port is a number from 1 to 65535', 'error', 'Domains');
      return;
    }
    const change = {
      ...(containerPort !== route.containerPort ? { containerPort } : {}),
      ...(editing.lanOnly !== route.lanOnly ? { lanOnly: editing.lanOnly } : {}),
    };
    if (!Object.keys(change).length) {
      setEditing(null);
      return;
    }
    setBusy(true);
    try {
      const r = await updateServerRoute(route.deploymentId, route.id, change);
      const problem = syncProblem(r.sync);
      toast(problem ?? `${r.route.domain} now goes to port ${r.route.containerPort}${r.route.lanOnly ? ' (LAN only)' : ''}`, problem ? 'error' : 'success', 'Domains');
      setEditing(null);
      onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not change the domain', 'error', 'Domains');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (route: ProxyOverviewRoute) => {
    const ok = await confirm({
      title: `Remove ${route.domain}?`,
      message: 'The name stops reaching its server right away. The server itself is not touched.',
      confirmLabel: 'Remove domain',
      danger: true,
    });
    if (!ok) return;
    try {
      const r = await removeServerRoute(route.deploymentId, route.id);
      const problem = syncProblem(r.sync);
      toast(problem ?? `${route.domain} removed`, problem ? 'error' : 'success', 'Domains');
      onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not remove the domain', 'error', 'Domains');
    }
  };

  return (
    <div className="card" style={{ padding: '16px 18px' }}>
      <AddDomain onAdded={onChanged} />
      <div style={{ borderTop: '1px solid var(--color-border)', margin: '16px -18px 0', padding: '14px 18px 0' }} />
      {routes.length === 0 ? (
        <p className="subtle" style={{ margin: 0, fontSize: '.84rem' }}>
          No domains yet.
        </p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="table" style={{ fontSize: '.84rem', minWidth: 720 }}>
            <thead>
              <tr>
                <th>Domain</th>
                <th>Server</th>
                <th>Port</th>
                <th>Who can reach it</th>
                <th>Answered by</th>
                {/* No .sr-only label here: positioned inside a table, it escapes the card on a phone (#369). */}
                <th aria-label="Change or remove" />
              </tr>
            </thead>
            <tbody>
              {routes.map((r) => {
                const edit = editing?.id === r.id ? editing : null;
                return (
                <tr key={r.id}>
                  <td className="mono" style={{ overflowWrap: 'anywhere', minWidth: 160 }}>
                    {r.game ? (
                      r.domain
                    ) : (
                      <a href={`http://${r.domain}/`} target="_blank" rel="noreferrer noopener">
                        {r.domain}
                      </a>
                    )}
                  </td>
                  <td>
                    <Link to={`/servers/${r.deploymentId}`}>{r.serverName ?? r.deploymentId}</Link>
                    {r.node && <div className="subtle" style={{ fontSize: '.78rem' }}>on {r.node.name}</div>}
                  </td>
                  <td className="mono">
                    {edit ? (
                      <input
                        className="input mono"
                        type="number"
                        min={1}
                        max={65535}
                        value={edit.port}
                        aria-label={`Container port of ${r.domain}`}
                        autoFocus
                        style={{ width: 100 }}
                        onChange={(e) => setEditing({ ...edit, port: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void save(r);
                          if (e.key === 'Escape') setEditing(null);
                        }}
                      />
                    ) : (
                      r.containerPort
                    )}
                  </td>
                  <td>
                    {edit ? (
                      <label style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
                        <input type="checkbox" aria-label={`${r.domain} is LAN only`} checked={edit.lanOnly} onChange={(e) => setEditing({ ...edit, lanOnly: e.target.checked })} />
                        LAN only
                      </label>
                    ) : r.lanOnly ? (
                      <span className="badge badge--info">LAN only</span>
                    ) : (
                      <span className="badge badge--warning">Everyone</span>
                    )}
                  </td>
                  <td>
                    {r.entryNodeIds.length > 0 && <div>{r.entryNodeIds.map((id) => names.get(id) ?? id).join(', ')}</div>}
                    {r.problem && (
                      <div style={{ fontSize: '.78rem', color: 'var(--color-warning)' }}>
                        {r.entryNodeIds.length ? 'Not everywhere: ' : 'Nothing answers: '}
                        {r.problem}
                      </div>
                    )}
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {edit ? (
                      <>
                        <button className="btn btn--primary btn--sm" type="button" disabled={busy || !edit.port} onClick={() => void save(r)}>
                          {busy ? 'Saving…' : 'Save'}
                        </button>{' '}
                        <button className="btn btn--ghost btn--sm" type="button" onClick={() => setEditing(null)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button className="btn btn--secondary btn--sm" type="button" aria-label={`Change ${r.domain}`} onClick={() => setEditing({ id: r.id, port: String(r.containerPort), lanOnly: r.lanOnly })}>
                          Change
                        </button>{' '}
                        <button className="icon-btn" data-ripple aria-label={`Remove ${r.domain}`} onClick={() => void remove(r)}>
                          🗑
                        </button>
                      </>
                    )}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Add a domain to any server: pick the server, then one of its ports. */
function AddDomain({ onAdded }: { onAdded: () => void }) {
  const { toast } = useToast();
  const [servers, setServers] = useState<DeploymentView[] | null>(null);
  const [more, setMore] = useState(false);
  const [serverId, setServerId] = useState('');
  const [suggested, setSuggested] = useState<number[]>([]);
  const [domain, setDomain] = useState('');
  const [port, setPort] = useState('');
  const [lanOnly, setLanOnly] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void listDeployments({ limit: 200 })
      .then((page) => {
        if (!page || !Array.isArray(page.items)) return;
        setServers([...page.items].sort((a, b) => a.name.localeCompare(b.name)));
        setMore(page.total > page.items.length);
      })
      .catch(() => setServers([]));
  }, []);

  // The chosen server's TCP ports, as suggestions; the first one filled in.
  useEffect(() => {
    setSuggested([]);
    if (!serverId) return;
    let live = true;
    void getDeployment(serverId)
      .then((d) => {
        if (!live) return;
        const ports = tcpContainerPorts(d.ports);
        setSuggested(ports);
        setPort(ports[0] ? String(ports[0]) : '');
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [serverId]);

  const add = async () => {
    setError(null);
    setBusy(true);
    try {
      const r = await addServerRoute(serverId, { domain, containerPort: Number(port), lanOnly });
      const problem = syncProblem(r.sync);
      toast(problem ?? `${r.route.domain} now goes to port ${r.route.containerPort}`, problem ? 'error' : 'success', 'Domains');
      setDomain('');
      onAdded();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not add the domain');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
      aria-label="Add a domain"
    >
      {error && (
        <p role="alert" className="alert alert--error" style={{ margin: '0 0 12px' }}>
          {error}
        </p>
      )}
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label style={{ flex: '1 1 200px', minWidth: 0 }}>
          <span className="field__label" style={{ fontSize: '.78rem' }}>Domain</span>
          <input className="input" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="shop.example.com" autoComplete="off" spellCheck={false} aria-label="Domain" />
        </label>
        <label style={{ flex: '1 1 180px', minWidth: 0 }}>
          <span className="field__label" style={{ fontSize: '.78rem' }}>Server</span>
          <select className="input" value={serverId} onChange={(e) => setServerId(e.target.value)} aria-label="Server">
            <option value="">{servers === null ? 'Loading…' : 'Choose a server'}</option>
            {(servers ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="field__label" style={{ fontSize: '.78rem' }}>Container port</span>
          <input className="input" type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} list="proxy-add-ports" aria-label="Container port" style={{ width: 130 }} />
          <datalist id="proxy-add-ports">
            {suggested.map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.84rem', minHeight: 40 }}>
          <input type="checkbox" checked={lanOnly} onChange={(e) => setLanOnly(e.target.checked)} />
          LAN only
        </label>
        <button className="btn btn--primary btn--sm" data-ripple type="submit" disabled={busy || !normalizeDomain(domain) || !serverId || !port} style={{ minHeight: 40 }}>
          {busy ? 'Adding…' : 'Add domain'}
        </button>
      </div>
      {more && (
        <p className="subtle" style={{ margin: '10px 0 0', fontSize: '.8rem' }}>
          Only the first 200 servers are listed; add a domain to another one from its own Settings tab.
        </p>
      )}
      {!lanOnly && (
        <p className="subtle" style={{ margin: '10px 0 0', fontSize: '.8rem' }}>
          Anyone who can reach an entry node can open it — from the internet too, if a router forwards its ports.
        </p>
      )}
    </form>
  );
}
