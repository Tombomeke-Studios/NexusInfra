import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ApiError,
  getProxyOverview,
  listDeployments,
  setNodeProxy,
  type DeploymentView,
  type ProxyOverviewNode,
  type ProxyOverviewRoute,
  type ProxyRole,
} from '../api';
import { useEdition } from '../edition';
import {
  ADDRESS_SOURCE_LABELS,
  PROXY_ROLE_LABELS,
  dnsTargets,
  parseRangesText,
  proxyStatusLine,
  routerPortsText,
  syncProblem,
} from '../proxyView';
import { InfoHint } from '../components/InfoHint';
import { DomainGroups } from '../components/ProxyCards';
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
            {dns && <InfoHint label="Where to point DNS" text={`Point your domains' DNS — and your router's ports ${routerPortsText(data.entryPorts)} — at ${dns}.`} />}
          </h2>
          <DomainList routes={data.routes} entryPorts={data.entryPorts ?? []} onChanged={() => void load()} />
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

/** Every domain in the cluster, folded to its name; open, where each of its entry ports goes, with a + for another. */
function DomainList({ routes, entryPorts, onChanged }: { routes: ProxyOverviewRoute[]; entryPorts: number[]; onChanged: () => void }) {
  const [servers, setServers] = useState<DeploymentView[] | null>(null);
  const [more, setMore] = useState(false);

  useEffect(() => {
    void listDeployments({ limit: 200 })
      .then((page) => {
        if (!page || !Array.isArray(page.items)) return;
        setServers([...page.items].sort((a, b) => a.name.localeCompare(b.name)));
        setMore(page.total > page.items.length);
      })
      .catch(() => setServers([]));
  }, []);

  const types = new Map((servers ?? []).map((s) => [s.id, s.type]));
  return (
    <div className="card" style={{ padding: '14px 18px' }}>
      <DomainGroups
        routes={routes}
        portsInUse={entryPorts}
        servers={servers ?? []}
        isGame={(id, port) => types.get(id) === 'minecraft-java' && port === 25565}
        onChanged={onChanged}
      />
      {routes.length === 0 && (
        <p className="subtle" style={{ margin: '10px 0 0', fontSize: '.84rem' }}>
          No domains yet.
        </p>
      )}
      {more && (
        <p className="subtle" style={{ margin: '10px 0 0', fontSize: '.8rem' }}>
          Only the first 200 servers are listed; add a domain to another one from its own Settings tab.
        </p>
      )}
    </div>
  );
}
