import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  addServerRoute,
  getCurrentUser,
  listServerRoutes,
  removeServerRoute,
  updateDeployment,
  updateServerRoute,
  type DeploymentDetail,
  type ProxyRoute,
  type ServerRoutes,
} from '../api';
import { useEdition } from '../edition';
import { dnsTargets, normalizeDomain, portsAroundProxy, syncProblem, tcpContainerPorts } from '../proxyView';
import { InfoHint } from './InfoHint';
import { useDialog } from './Dialog';
import { useToast } from './Toast';

// The built-in reverse proxy on other pages: a server's domains (its Settings
// tab) and a pointer from a node's Settings tab to the Proxy tab (pages/Proxy.tsx),
// where the nodes are set. Administrators only and
// community only, as the API; for anyone else these render nothing.

/** Whether the viewer may manage the proxy here: a platform administrator, on a community panel. */
export function useProxyAdmin(): boolean {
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
export function ServerDomains({ deployment, onSaved }: { deployment: DeploymentDetail; onSaved?: () => Promise<void> | void }) {
  const admin = useProxyAdmin();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const suggested = tcpContainerPorts(deployment.ports);
  const [data, setData] = useState<ServerRoutes | null>(null);
  const [domain, setDomain] = useState('');
  const [port, setPort] = useState(suggested[0] ? String(suggested[0]) : deployment.type === 'minecraft-java' ? '25565' : '');
  const [lanOnly, setLanOnly] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The route being edited, with the form's values. */
  const [editing, setEditing] = useState<{ id: string; port: string; lanOnly: boolean } | null>(null);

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

  const save = async (route: ProxyRoute) => {
    if (!editing) return;
    const containerPort = Number(editing.port);
    const change = {
      ...(containerPort !== route.containerPort ? { containerPort } : {}),
      ...(editing.lanOnly !== route.lanOnly ? { lanOnly: editing.lanOnly } : {}),
    };
    if (!Object.keys(change).length) {
      setEditing(null);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const r = await updateServerRoute(deployment.id, route.id, change);
      const problem = syncProblem(r.sync);
      toast(problem ?? `${r.route.domain} now goes to port ${r.route.containerPort}${r.route.lanOnly ? ' (LAN only)' : ''}`, problem ? 'error' : 'success', 'Domains');
      setEditing(null);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not change the domain');
    } finally {
      setBusy(false);
    }
  };

  const closePorts = async () => {
    const ok = await confirm({
      title: `Close port ${around.join(', ')} on the node?`,
      message: 'The server is then reached through its domains only. It applies the next time the server is stopped and started.',
      confirmLabel: 'Close port',
    });
    if (!ok) return;
    try {
      await updateDeployment(deployment.id, { ports: Object.fromEntries(Object.entries(deployment.ports ?? {}).filter(([host]) => !around.includes(host))) });
      toast('Saved — stop and start the server to close it', 'success', 'Domains');
      await onSaved?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not close the port');
    }
  };

  const routes = data?.routes ?? [];
  const gamePort = routes.find((r) => r.gamePortProblem);
  const around = portsAroundProxy(deployment.ports, routes.filter((r) => !r.gamePortProblem).map((r) => r.containerPort));
  const serving = (data?.entryNodes ?? []).filter((n) => n.serves);
  const dns = data ? dnsTargets(data.entryNodes) : null;
  const preview = normalizeDomain(domain);

  return (
    <div className="card" style={cardStyle}>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 6 }}>
        Domains
        <Link to="/proxy" style={{ float: 'right', fontWeight: 400, fontSize: '.8rem' }}>
          All domains
        </Link>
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
      {gamePort && (
        <p role="note" className="alert alert--warning" style={{ margin: '0 0 12px', fontSize: '.84rem' }}>
          {gamePort.domain} does not go through the proxy: {gamePort.gamePortProblem}.
        </p>
      )}
      {around.length > 0 && (serving.length > 0 || routes.some((r) => r.game)) && (
        <p role="note" className="alert alert--warning" style={{ margin: '0 0 12px', fontSize: '.84rem' }}>
          Port <span className="mono">{around.join(', ')}</span> on the node also reaches this server directly, around the proxy.{' '}
          <button type="button" className="link-button" onClick={() => void closePorts()}>
            Close it
          </button>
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
        // A list, not a table: a table cannot fold onto two lines on a phone,
        // so a long domain wrapped every few letters and the buttons left the card.
        <ul className="domain-list" aria-label={`Domains of ${deployment.name}`}>
          {routes.map((r) => {
            const edit = editing?.id === r.id ? editing : null;
            return (
              <li key={r.id} className="domain-list__item">
                <span className="domain-list__name mono">
                  {r.game ? r.domain : <a href={`http://${r.domain}/`} target="_blank" rel="noreferrer noopener">{r.domain}</a>}
                </span>
                {edit ? (
                  <form
                    className="domain-list__edit"
                    aria-label={`Change ${r.domain}`}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void save(r);
                    }}
                  >
                    <label className="domain-list__port">
                      <span className="field__label" style={{ fontSize: '.78rem' }}>Container port</span>
                      <input
                        className="input mono"
                        type="number"
                        min={1}
                        max={65535}
                        value={edit.port}
                        onChange={(e) => setEditing({ ...edit, port: e.target.value })}
                        list={`ports-${deployment.id}`}
                        aria-label={`Container port of ${r.domain}`}
                        autoFocus
                      />
                    </label>
                    <label className="domain-list__lan">
                      <input type="checkbox" checked={edit.lanOnly} onChange={(e) => setEditing({ ...edit, lanOnly: e.target.checked })} />
                      LAN only
                    </label>
                    <span className="domain-list__actions">
                      <button className="btn btn--primary btn--sm" type="submit" disabled={busy || !edit.port}>
                        {busy ? 'Saving…' : 'Save'}
                      </button>
                      <button className="btn btn--ghost btn--sm" type="button" onClick={() => setEditing(null)}>
                        Cancel
                      </button>
                    </span>
                    {!edit.lanOnly && r.lanOnly && <p className="subtle domain-list__warn">Anyone who can reach an entry node can open it — from the internet too, if a router forwards its ports.</p>}
                  </form>
                ) : (
                  <>
                    <span className="domain-list__meta">
                      <span className="mono" title="Container port">→ {r.containerPort}</span>
                      {r.lanOnly ? <span className="badge badge--info">LAN only</span> : <span className="badge badge--warning">Everyone</span>}
                    </span>
                    <span className="domain-list__actions">
                      <button className="btn btn--secondary btn--sm" type="button" aria-label={`Change ${r.domain}`} onClick={() => setEditing({ id: r.id, port: String(r.containerPort), lanOnly: r.lanOnly })}>
                        Change
                      </button>
                      <button className="icon-btn" type="button" data-ripple aria-label={`Remove ${r.domain}`} onClick={() => void remove(r)}>🗑</button>
                    </span>
                  </>
                )}
              </li>
            );
          })}
        </ul>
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

/** On a node's Settings tab: where its proxy is set now. */
export function NodeProxyLink() {
  const admin = useProxyAdmin();
  if (!admin) return null;
  return (
    <p className="card subtle" style={{ padding: '14px 18px', marginBottom: 24, fontSize: '.86rem' }}>
      This node&apos;s part in the reverse proxy — its role, LAN address and LAN ranges — is set on the <Link to="/proxy">Proxy</Link> tab, next to the other nodes.
    </p>
  );
}
