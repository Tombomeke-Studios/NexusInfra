import { useCallback, useEffect, useState } from 'react';
import {
  addServerRoute,
  getCurrentUser,
  getNodeProxy,
  listServerRoutes,
  removeServerRoute,
  setNodeProxy,
  type DeploymentDetail,
  type NodeProxy,
  type ProxyRole,
  type ProxyRoute,
  type ServerRoutes,
} from '../api';
import { useEdition } from '../edition';
import { PROXY_ROLE_LABELS, dnsTargets, normalizeDomain, parseRangesText, proxyStatusLine, syncProblem, tcpContainerPorts } from '../proxyView';
import { InfoHint } from './InfoHint';
import { useDialog } from './Dialog';
import { useToast } from './Toast';

// The built-in reverse proxy in the panel: a server's domains (its Settings
// tab) and a node's proxy (the node's Settings tab). Administrators only and
// community only, as the API; for anyone else these render nothing.

/** Whether the viewer may manage the proxy here: a platform administrator, on a community panel. */
function useProxyAdmin(): boolean {
  const { isHosted } = useEdition();
  const [admin, setAdmin] = useState(false);
  useEffect(() => {
    void getCurrentUser()
      .then((me) => setAdmin(me.platformRole === 'admin' || me.platformRole === 'owner'))
      .catch(() => undefined);
  }, []);
  return admin && !isHosted;
}

const cardStyle = { padding: '20px 22px', marginBottom: 18 } as const;

/** A server's domains: which names the entry nodes send to which of its ports, wherever it runs. */
export function ServerDomains({ deployment }: { deployment: DeploymentDetail }) {
  const admin = useProxyAdmin();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const suggested = tcpContainerPorts(deployment.ports);
  const [data, setData] = useState<ServerRoutes | null>(null);
  const [domain, setDomain] = useState('');
  const [port, setPort] = useState(suggested[0] ? String(suggested[0]) : '');
  const [lanOnly, setLanOnly] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    void listServerRoutes(deployment.id)
      .then((d) => {
        // As the node card: an answer that is not the routes' is left out.
        if (d && Array.isArray(d.routes) && Array.isArray(d.entryNodes)) setData(d);
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load the domains'));
  }, [deployment.id]);

  useEffect(() => {
    if (admin) refresh();
  }, [admin, refresh]);

  if (!admin) return null;

  const add = async () => {
    setError(null);
    setBusy(true);
    try {
      const r = await addServerRoute(deployment.id, { domain, containerPort: Number(port), lanOnly });
      const problem = syncProblem(r.sync);
      toast(problem ?? `${r.route.domain} now goes to port ${r.route.containerPort}`, problem ? 'error' : 'success', 'Domains');
      setDomain('');
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not add the domain');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (route: ProxyRoute) => {
    const ok = await confirm({
      title: `Remove ${route.domain}?`,
      message: 'The name stops reaching this server right away. The server itself is not touched.',
      confirmLabel: 'Remove domain',
      danger: true,
    });
    if (!ok) return;
    try {
      const r = await removeServerRoute(deployment.id, route.id);
      const problem = syncProblem(r.sync);
      toast(problem ?? `${route.domain} removed`, problem ? 'error' : 'success', 'Domains');
      refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not remove the domain', 'error', 'Domains');
    }
  };

  const routes = data?.routes ?? [];
  const serving = (data?.entryNodes ?? []).filter((n) => n.serves);
  const dns = data ? dnsTargets(data.entryNodes) : null;
  const preview = normalizeDomain(domain);

  return (
    <div className="card" style={cardStyle}>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 6 }}>
        Domains
        <InfoHint
          text="The entry nodes' reverse proxies send a domain to one of this server's ports, on whichever node it runs — over a network only the proxy and this server share, so the port does not have to be published. Point the domain's DNS at an entry node; it stays the same when the server moves. LAN only answers addresses in the entry node's LAN ranges. HTTPS uses a self-signed certificate until certificates are added."
          label="Domains help"
        />
      </strong>
      {data?.problem && (
        <p role="note" className="alert alert--warning" style={{ margin: '0 0 12px', fontSize: '.84rem' }}>
          {serving.length ? 'Not every entry node reaches it' : 'Its domains are kept, but nothing answers for them yet'}: {data.problem}.
        </p>
      )}
      {routes.length > 0 && serving.length > 0 && (
        <p className="subtle" style={{ margin: '0 0 12px', fontSize: '.84rem' }}>
          Answered by {serving.map((n) => n.name).join(' and ')}
          {data?.node ? <> · runs on {data.node.name}</> : null}
          {dns ? (
            <>
              {' '}· point DNS at <span className="mono">{dns}</span>
            </>
          ) : null}
        </p>
      )}
      {error && <p role="alert" className="alert alert--error" style={{ margin: '0 0 12px' }}>{error}</p>}

      {routes.length > 0 && (
        <table className="table" style={{ fontSize: '.84rem', marginBottom: 14 }}>
          <thead>
            <tr>
              <th>Domain</th>
              <th>Port</th>
              <th>Who can reach it</th>
              {/* No .sr-only label here: positioned inside a table, it escapes the card on a phone (#369). */}
              <th aria-label="Remove" />
            </tr>
          </thead>
          <tbody>
            {routes.map((r) => (
              <tr key={r.id}>
                <td className="mono" style={{ wordBreak: 'break-all' }}>
                  <a href={`http://${r.domain}/`} target="_blank" rel="noreferrer noopener">{r.domain}</a>
                </td>
                <td className="mono">{r.containerPort}</td>
                <td>{r.lanOnly ? <span className="badge badge--info">LAN only</span> : <span className="badge badge--warning">Everyone</span>}</td>
                <td style={{ textAlign: 'right' }}>
                  <button className="icon-btn" data-ripple aria-label={`Remove ${r.domain}`} onClick={() => void remove(r)}>🗑</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data && routes.length === 0 && <p className="subtle" style={{ margin: '0 0 14px', fontSize: '.84rem' }}>No domain goes to this server yet.</p>}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
        style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}
      >
        <label style={{ flex: '1 1 220px', minWidth: 0 }}>
          <span className="field__label" style={{ fontSize: '.78rem' }}>Domain</span>
          <input className="input" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="shop.example.com" autoComplete="off" spellCheck={false} aria-label="Domain" />
        </label>
        <label>
          <span className="field__label" style={{ fontSize: '.78rem' }}>Container port</span>
          <input className="input" type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} list={`ports-${deployment.id}`} aria-label="Container port" style={{ width: 130 }} />
          <datalist id={`ports-${deployment.id}`}>
            {suggested.map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.84rem', minHeight: 40 }}>
          <input type="checkbox" checked={lanOnly} onChange={(e) => setLanOnly(e.target.checked)} />
          LAN only
        </label>
        <button className="btn btn--primary btn--sm" data-ripple type="submit" disabled={busy || !preview || !port} style={{ minHeight: 40 }}>
          {busy ? 'Adding…' : 'Add domain'}
        </button>
      </form>
      {!lanOnly && (
        <p className="subtle" style={{ margin: '10px 0 0', fontSize: '.8rem' }}>
          Anyone who can reach an entry node can open it — from the internet too, if a router forwards its ports.
        </p>
      )}
    </div>
  );
}

/** A node's reverse proxy: its role, its address, what counts as its LAN, and what it is doing. */
export function NodeProxyCard({ nodeId }: { nodeId: string }) {
  const admin = useProxyAdmin();
  const { toast } = useToast();
  const [proxy, setProxy] = useState<NodeProxy | null>(null);
  const [ranges, setRanges] = useState('');
  const [address, setAddress] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    void getNodeProxy(nodeId)
      .then((p) => {
        // An answer that is not the proxy's (an older orchestrator, a proxy in
        // front answering for it) is left out rather than crashing the node page.
        if (!p || !Array.isArray(p.lanRanges) || !Array.isArray(p.entryNodes) || !p.agent) return;
        setProxy(p);
        setRanges(p.lanRanges.join('\n'));
        setAddress(p.address ?? '');
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load the proxy'));
  }, [nodeId]);

  useEffect(() => {
    if (admin) refresh();
  }, [admin, refresh]);

  if (!admin) return null;

  const save = async (patch: { role?: ProxyRole; address?: string | null; lanRanges?: string[] | null }, done: string) => {
    setError(null);
    setBusy(true);
    try {
      const r = await setNodeProxy(nodeId, patch);
      const problem = syncProblem(r.sync);
      toast(problem ?? done, problem ? 'error' : 'success', 'Reverse proxy');
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  const status = proxy ? proxyStatusLine(proxy) : null;
  const configured = proxy?.agent.reachable ? proxy.agent.status.configuredPorts : null;
  const typedAddress = address.trim();
  // The role goes with the address in the field, so both are set in one go the first time.
  const setRole = (role: ProxyRole) =>
    void save({ role, ...(typedAddress && typedAddress !== proxy?.address ? { address: typedAddress } : {}) }, role === 'off' ? 'Reverse proxy switched off' : `Now ${role === 'entry' ? 'an entry node' : 'an internal node'}`);

  return (
    <div className="card" style={{ padding: '18px 20px', marginBottom: 24 }}>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 10 }}>
        Reverse proxy
        <InfoHint
          text="Runs Traefik on this node. An entry node takes the web traffic for every domain in the cluster on ports 80 and 443 and sends it on to the node the server runs on; point DNS at it. An internal node only serves its own servers, to the entry nodes, on its forwarding port (8480). Ports: PROXY_HTTP_PORT, PROXY_HTTPS_PORT and PROXY_FORWARD_PORT on the node agent. It has no dashboard and no Docker access; the panel is the only way to change it."
          label="Reverse proxy help"
        />
      </strong>
      {error && <p role="alert" className="alert alert--error" style={{ margin: '0 0 12px' }}>{error}</p>}
      {proxy && status && (
        <>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
            <label style={{ flex: '1 1 260px', minWidth: 0 }}>
              <span className="field__label" style={{ fontSize: '.78rem' }}>Role</span>
              <select className="input" value={proxy.role} disabled={busy} onChange={(e) => setRole(e.target.value as ProxyRole)} aria-label="Proxy role">
                {(Object.keys(PROXY_ROLE_LABELS) as ProxyRole[]).map((r) => (
                  <option key={r} value={r}>
                    {PROXY_ROLE_LABELS[r]}
                  </option>
                ))}
              </select>
            </label>
            <span role="status" className={`badge ${status.tone === 'ok' ? 'badge--success' : status.tone === 'warn' ? 'badge--warning' : 'badge--neutral'}`} style={{ marginBottom: 10 }}>
              {status.text}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
            <label style={{ flex: '1 1 200px', minWidth: 0 }}>
              <span className="field__label" style={{ fontSize: '.78rem' }}>LAN address</span>
              <input className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.168.0.50" autoComplete="off" spellCheck={false} aria-label="LAN address" />
            </label>
            <button
              className="btn btn--secondary btn--sm"
              data-ripple
              disabled={busy || typedAddress === (proxy.address ?? '')}
              onClick={() => void save({ address: typedAddress || null }, 'Address saved')}
              style={{ minHeight: 40 }}
            >
              Save address
            </button>
          </div>
          <p className="subtle" style={{ margin: '0 0 14px', fontSize: '.8rem' }}>
            This node&apos;s own address on the LAN: the entry nodes send to it there, and an entry node&apos;s address is the only one the other proxies let in.
            {configured && <> Forwarding port: <span className="mono">{configured.forward}</span>.</>}
          </p>
          {proxy.connection === 'outbound' && proxy.role !== 'off' && (
            <p role="note" className="alert alert--warning" style={{ margin: '0 0 14px', fontSize: '.84rem' }}>
              This node is behind NAT (its agent dials in), so the entry nodes cannot reach its proxy. Its servers&apos; domains are answered only {proxy.role === 'entry' ? 'by this node itself' : 'once it can be reached'}.
            </p>
          )}
          {proxy.role !== 'off' && proxy.entryNodes.length === 0 && (
            <p role="note" className="alert alert--warning" style={{ margin: '0 0 14px', fontSize: '.84rem' }}>
              No node is an entry node yet, so no domain is answered. Make one an entry node — usually the one your router forwards ports 80 and 443 to.
            </p>
          )}

          <label style={{ display: 'block', marginBottom: 8 }}>
            <span className="field__label" style={{ fontSize: '.78rem' }}>
              LAN ranges {proxy.lanRangesAreDefault && <span className="subtle">(the private ranges)</span>}
            </span>
            <textarea className="input mono" rows={4} value={ranges} onChange={(e) => setRanges(e.target.value)} aria-label="LAN ranges, one per line" spellCheck={false} style={{ fontSize: '.82rem', resize: 'vertical' }} />
          </label>
          <p className="subtle" style={{ margin: '0 0 10px', fontSize: '.8rem' }}>
            Who a LAN-only domain answers when it comes in through this node, by the address the connection comes from. One range per line.
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: proxy.routes.length ? 16 : 0 }}>
            <button className="btn btn--secondary btn--sm" data-ripple disabled={busy} onClick={() => void save({ lanRanges: parseRangesText(ranges) }, 'LAN ranges saved')}>
              Save ranges
            </button>
            {!proxy.lanRangesAreDefault && (
              <button className="btn btn--ghost btn--sm" data-ripple disabled={busy} onClick={() => void save({ lanRanges: null }, 'LAN ranges back to the private ranges')}>
                Use the private ranges
              </button>
            )}
          </div>

          {proxy.routes.length > 0 && (
            <table className="table" style={{ fontSize: '.84rem' }}>
              <thead>
                <tr>
                  <th>Domain</th>
                  <th>Server</th>
                  <th>Port</th>
                </tr>
              </thead>
              <tbody>
                {proxy.routes.map((r) => (
                  <tr key={r.id}>
                    <td className="mono" style={{ wordBreak: 'break-all' }}>
                      {r.domain}
                      {r.lanOnly && <span className="subtle"> · LAN only</span>}
                    </td>
                    <td>{r.serverName ?? r.deploymentId}</td>
                    <td className="mono">{r.containerPort}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  );
}
