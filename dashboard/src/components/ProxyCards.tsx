import { Fragment, useCallback, useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  addServerRoute,
  getCurrentUser,
  getDeployment,
  listServerRoutes,
  removeServerRoute,
  updateDeployment,
  updateServerRoute,
  type DeploymentDetail,
  type ProxyRoute,
  type RouteProtocol,
  type ServerRoutes,
} from '../api';
import { useEdition } from '../edition';
import {
  PROTOCOL_CHOICES,
  PROTOCOL_LABELS,
  canBeLanOnly,
  containerPortsOf,
  dnsTargets,
  entryPortProblem,
  entryPortUrl,
  entryText,
  fixedProtocol,
  groupByDomain,
  isNameRouted,
  normalizeDomain,
  opensNewPort,
  portsAroundProxy,
  routeLabel,
  routeLines,
  suggestEntryPort,
  syncProblem,
  type ProtocolChoice,
  type RouteLine,
} from '../proxyView';
import { InfoHint } from './InfoHint';
import { IconPencil, IconPlus } from './Icons';
import { useDialog } from './Dialog';
import { useToast } from './Toast';
import { hasPermission } from '../platformAccess';

// The built-in reverse proxy on other pages: a server's domains (its Settings
// tab) and a pointer from a node's Settings tab to the Proxy tab (pages/Proxy.tsx),
// where the nodes are set. Administrators only and
// community only, as the API; for anyone else these render nothing.
// DomainGroups is shared with the Proxy tab: a domain's routes, one per entry
// port, with a + beside its name for another one.

/** Whether the viewer may manage the proxy here: a platform administrator, on a community panel. */
export function useProxyAdmin(): boolean {
  const { isHosted } = useEdition();
  const [admin, setAdmin] = useState(false);
  useEffect(() => {
    void getCurrentUser()
      .then((me) => setAdmin(hasPermission(me, 'proxy.manage')))
      .catch(() => undefined);
  }, []);
  return admin && !isHosted;
}

const cardStyle = { padding: '20px 22px', marginBottom: 18 } as const;
const OPEN_WARNING = 'Anyone who can reach an entry node can open it — from the internet too, if a router forwards its ports.';

/** The ports a server's container listens on, as suggestions for a container port. */
export function useServerPorts(serverId: string): number[] {
  const [ports, setPorts] = useState<number[]>([]);
  useEffect(() => {
    setPorts([]);
    if (!serverId) return;
    let live = true;
    void getDeployment(serverId)
      .then((d) => {
        if (live) setPorts(containerPortsOf(d.ports));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [serverId]);
  return ports;
}

/** A route as the lists show it: the Proxy tab adds where it runs and which entry nodes answer. */
export type RouteRow = ProxyRoute & {
  serverName?: string | null;
  node?: { id: string; name: string } | null;
  entryNodeIds?: string[];
  problem?: string | null;
};

type Line = RouteLine<RouteRow>;

/** What the one route form holds: a new domain, the + on a domain, or a line being changed. */
interface RouteForm {
  /** `new`: a domain not here yet; `add`: one more port for a domain; `edit`: this line. */
  mode: 'new' | 'add' | 'edit';
  domain: string;
  /** The line being changed. */
  line?: Line;
  serverId: string;
  entryPort: string;
  protocol: ProtocolChoice;
  port: string;
  lanOnly: boolean;
}

const newPortNote = (port: number) =>
  `If no other route uses :${port} yet, every entry node's proxy restarts to open it — all domains drop for a second or two. Forward it on your router too if it should be reached from outside.`;
const STREAM_NOTE = 'A TCP or UDP port carries no name: it reaches this server whatever domain is used, and no other server can have it.';
const UDP_HINT = 'UDP cannot be LAN only: the proxy cannot see where UDP comes from, so it is open to anyone who can reach an entry node.';

const validPort = (raw: string) => {
  const n = Number(raw);
  return raw.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= 65535;
};

/**
 * Every domain, folded to its name, with a + beside it for one more port; open,
 * one line per route: "server :80 HTTP → :8080 Everyone". A route is any entry
 * port and protocol — HTTP, HTTPS, Minecraft, TCP or UDP — so one name can
 * carry a website and a game server side by side. TCP and UDP on one port to
 * one server read as one "TCP + UDP" line. Adding a domain asks for its name,
 * then for its first route, port and protocol included.
 *
 * `servers`: on the Proxy tab — each line names its server, a new line picks
 * one, and a box filters the lines by server name. `fixedServerId`: on a
 * server's Domains card, everything goes to that server. `elsewhere`: other
 * servers' routes that matter here (their ports on these domains, and every
 * TCP/UDP port), so a taken port is said before saving.
 */
export function DomainGroups({
  routes,
  elsewhere = [],
  servers,
  fixedServerId,
  defaultPort = '',
  suggestedPorts = [],
  onChanged,
}: {
  routes: RouteRow[];
  elsewhere?: Array<{ domain: string; entryPort: number; protocol: RouteProtocol; serverName?: string | null }>;
  servers?: Array<{ id: string; name: string }>;
  fixedServerId?: string;
  defaultPort?: string;
  suggestedPorts?: number[];
  onChanged: () => void;
}) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const listId = useId();
  const [name, setName] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [form, setForm] = useState<RouteForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const activeServer = servers ? form?.serverId ?? '' : '';
  const fetched = useServerPorts(activeServer);
  const hints = servers ? fetched : suggestedPorts;
  const serverOf = (r: { serverName?: string | null; deploymentId: string }) => r.serverName ?? servers?.find((s) => s.id === r.deploymentId)?.name ?? r.deploymentId;
  const known = [...routes.map((r) => ({ ...r, serverName: serverOf(r) })), ...elsewhere];
  const q = filter.trim().toLowerCase();

  // A server picked for a new line: its first port filled in.
  useEffect(() => {
    if (fetched.length) setForm((f) => (f && f.mode !== 'edit' && f.serverId === activeServer && !f.port ? { ...f, port: String(fetched[0]) } : f));
  }, [fetched, activeServer]);

  // Filtering opens what it finds.
  useEffect(() => {
    if (!q) return;
    setOpen(new Set(routes.filter((r) => serverOf(r).toLowerCase().includes(q)).map((r) => r.domain)));
  }, [q, routes]);

  const toggle = (domain: string, isOpen: boolean) =>
    setOpen((s) => {
      if (s.has(domain) === isOpen) return s;
      const next = new Set(s);
      if (isOpen) next.add(domain);
      else next.delete(domain);
      return next;
    });

  const close = () => {
    setForm(null);
    setError(null);
  };

  const startDomain = () => {
    const domain = normalizeDomain(name);
    setNote(null);
    if (!domain) return;
    if (routes.some((r) => r.domain === domain)) {
      toggle(domain, true);
      setNote(`${domain} is already here — press + beside it to add another port.`);
      return;
    }
    setError(null);
    setForm({ mode: 'new', domain, serverId: fixedServerId ?? '', entryPort: '', protocol: 'http', port: fixedServerId ? defaultPort : '', lanOnly: true });
    setName('');
  };

  const startAdd = (domain: string, first: RouteRow) => {
    setError(null);
    toggle(domain, true);
    setForm({ mode: 'add', domain, serverId: first.deploymentId, entryPort: String(suggestEntryPort('http', domain, known)), protocol: 'http', port: String(first.containerPort), lanOnly: first.lanOnly });
  };

  const startEdit = (line: Line) => {
    setError(null);
    setForm({ mode: 'edit', domain: line.domain, line, serverId: line.deploymentId, entryPort: String(line.entryPort), protocol: line.protocol, port: String(line.containerPort), lanOnly: line.lanOnly });
  };

  /** The form with a new protocol: a port only another protocol may have is swapped for one this one may. */
  const withProtocol = (f: RouteForm, protocol: ProtocolChoice): RouteForm => {
    const port = Number(f.entryPort);
    const fixed = fixedProtocol(port);
    const swap = !f.entryPort.trim() || (fixed !== null && fixed !== protocol);
    const others = known.filter((k) => !('id' in k && f.line?.members.some((m) => m.id === k.id)));
    const entryPort = swap ? String(suggestEntryPort(protocol, f.domain, others, validPort(f.port) ? Number(f.port) : undefined)) : f.entryPort;
    return { ...f, protocol, entryPort, lanOnly: canBeLanOnly(protocol) && f.lanOnly };
  };

  /** The form with a new entry port: 80, 443 and 25565 speak what they speak. */
  const withEntryPort = (f: RouteForm, entryPort: string): RouteForm => {
    const fixed = fixedProtocol(Number(entryPort));
    return fixed ? { ...f, entryPort, protocol: fixed, lanOnly: f.lanOnly } : { ...f, entryPort };
  };

  const formProblem = (f: RouteForm) => (f.entryPort.trim() ? entryPortProblem(f.entryPort, f.protocol, f.domain, known, f.line?.members.map((m) => m.id) ?? []) : null);

  const submit = (f: RouteForm) =>
    run(async () => {
      if (!validPort(f.port)) throw new Error('The container port is a number from 1 to 65535');
      const problem = formProblem(f) ?? (f.entryPort.trim() ? null : 'Type the entry port');
      if (problem) throw new Error(problem);
      const entryPort = Number(f.entryPort);
      const containerPort = Number(f.port);
      const lanOnly = canBeLanOnly(f.protocol) && f.lanOnly;
      const said: string[] = [];
      if (f.mode !== 'edit' || !f.line) {
        const r = await addServerRoute(f.serverId, { domain: f.domain, containerPort, lanOnly, entryPort, protocol: f.protocol });
        said.push(syncProblem(r.sync) ?? `${f.domain} on ${entryText({ entryPort, protocol: f.protocol })} now goes to port ${containerPort}`);
      } else {
        const line = f.line;
        const wanted: RouteProtocol[] = f.protocol === 'tcp+udp' ? ['tcp', 'udp'] : [f.protocol];
        // Each wanted protocol takes an existing route where there is one; what is left over is removed, what is missing added.
        const members = [...line.members];
        for (const protocol of wanted) {
          const own = members.find((m) => m.protocol === protocol) ?? members[0];
          if (own) {
            members.splice(members.indexOf(own), 1);
            const change = {
              ...(containerPort !== own.containerPort ? { containerPort } : {}),
              ...(lanOnly !== own.lanOnly ? { lanOnly } : {}),
              ...(entryPort !== own.entryPort ? { entryPort } : {}),
              ...(protocol !== own.protocol ? { protocol } : {}),
            };
            if (Object.keys(change).length) said.push(syncProblem((await updateServerRoute(own.deploymentId, own.id, change)).sync) ?? '');
          } else {
            said.push(syncProblem((await addServerRoute(line.deploymentId, { domain: line.domain, containerPort, lanOnly, entryPort, protocol })).sync) ?? '');
          }
        }
        for (const extra of members) said.push(syncProblem((await removeServerRoute(extra.deploymentId, extra.id)).sync) ?? '');
        if (!said.length) return;
        said.push(`${line.domain} on ${entryText({ entryPort, protocol: f.protocol })} now goes to port ${containerPort}${lanOnly ? ' (LAN only)' : ''}`);
      }
      const problem2 = said.find((x) => x && x.startsWith('Saved, but'));
      toast(problem2 ?? said[said.length - 1], problem2 ? 'error' : 'success', 'Domains');
      return f.domain;
    });

  const run = async (work: () => Promise<string | void>) => {
    setError(null);
    setBusy(true);
    try {
      const openAfter = await work();
      if (openAfter) toggle(openAfter, true);
      close();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (line: Line) => {
    const ok = await confirm({
      title: `Remove ${routeLabel(line)}?`,
      message: `The name stops answering on :${line.entryPort} right away; its other ports stay. The server itself is not touched.`,
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    try {
      let sync: string | null = null;
      for (const m of line.members) sync = syncProblem((await removeServerRoute(m.deploymentId, m.id)).sync) ?? sync;
      toast(sync ?? `${routeLabel(line)} removed`, sync ? 'error' : 'success', 'Domains');
      onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not remove it', 'error', 'Domains');
    }
  };

  const rowClass = `route${servers ? '' : ' route--no-server'}`;

  /** The one form: server, entry port and protocol, container port, LAN only. */
  const renderForm = (f: RouteForm) => {
    const problem = formProblem(f);
    const lanAllowed = canBeLanOnly(f.protocol);
    const fixed = fixedProtocol(Number(f.entryPort));
    const label = f.mode === 'edit' && f.line ? `Change ${routeLabel(f.line)}` : f.mode === 'add' ? `New port for ${f.domain}` : `Where ${f.domain} goes`;
    const current = f.line ? serverOf(f.line) : routes.find((r) => r.deploymentId === f.serverId)?.serverName ?? undefined;
    return (
      <form
        className={`${rowClass} route--form${f.mode === 'add' ? ' route--new' : ''}`}
        aria-label={label}
        onSubmit={(e) => {
          e.preventDefault();
          void submit(f);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close();
        }}
      >
        {servers &&
          (f.mode === 'edit' ? (
            <span className="route__server">{current}</span>
          ) : (
            <span className="route__server">
              <select className="input" value={f.serverId} aria-label={`Server for ${f.domain}`} onChange={(e) => setForm({ ...f, serverId: e.target.value, port: '' })}>
                {!f.serverId && <option value="">Server…</option>}
                {f.serverId && !servers.some((s) => s.id === f.serverId) && <option value={f.serverId}>{current ?? f.serverId}</option>}
                {servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </span>
          ))}
        <span className="route__entry">
          <span className="subtle">:</span>
          <input
            className="input mono route__num"
            type="number"
            inputMode="numeric"
            min={1}
            max={65535}
            value={f.entryPort}
            placeholder="port"
            aria-label={`Entry port of ${f.domain}`}
            autoFocus={f.mode !== 'new' || Boolean(fixedServerId)}
            onChange={(e) => setForm(withEntryPort(f, e.target.value))}
          />
          <select
            className="input route__proto"
            value={f.protocol}
            title={fixed ? `Port ${f.entryPort} always speaks ${PROTOCOL_LABELS[fixed]}` : undefined}
            aria-label={`Protocol of ${f.domain}`}
            onChange={(e) => setForm(withProtocol(f, e.target.value as ProtocolChoice))}
          >
            {PROTOCOL_CHOICES.map((p) => (
              <option key={p} value={p} disabled={Boolean(fixed) && p !== fixed}>
                {PROTOCOL_LABELS[p]}
              </option>
            ))}
          </select>
        </span>
        <span className="route__to">
          → <span className="subtle">:</span>
          <input
            className="input mono route__num"
            type="number"
            inputMode="numeric"
            min={1}
            max={65535}
            value={f.port}
            placeholder="port"
            list={listId}
            aria-label={`Container port of ${f.domain}`}
            onChange={(e) => setForm({ ...f, port: e.target.value })}
          />
        </span>
        <label className={`route__access route__lan${lanAllowed ? '' : ' route__lan--off'}`}>
          <input type="checkbox" aria-label={`${f.domain} is LAN only`} checked={lanAllowed && f.lanOnly} disabled={!lanAllowed} onChange={(e) => setForm({ ...f, lanOnly: e.target.checked })} />
          LAN only
          {!lanAllowed && <InfoHint text={UDP_HINT} label="Why UDP is not LAN only" />}
        </label>
        <span className="route__actions">
          <button className="btn btn--primary btn--sm" type="submit" disabled={busy || !f.port || !f.serverId || !f.entryPort.trim() || Boolean(problem)}>
            {busy ? '…' : f.mode === 'edit' ? 'Save' : 'Add'}
          </button>
          <button className="btn btn--ghost btn--sm" type="button" onClick={close}>
            Cancel
          </button>
        </span>
        {(error || problem || !isNameRouted(f.protocol) || opensNewPort(f.entryPort, f.protocol, known) || (lanAllowed && !f.lanOnly) || !lanAllowed) && (
          <span className="route__note">
            {error && (
              <span role="alert" className="route__error">
                {error}
              </span>
            )}
            {problem && <span className="route__warn">{problem}</span>}
            {!problem && opensNewPort(f.entryPort, f.protocol, known) && f.entryPort !== String(f.line?.entryPort) && <span>{newPortNote(Number(f.entryPort))}</span>}
            {!isNameRouted(f.protocol) && <span>{STREAM_NOTE}</span>}
            {(!lanAllowed || !f.lanOnly) && <span>{OPEN_WARNING}</span>}
          </span>
        )}
      </form>
    );
  };

  const groups = groupByDomain(routes)
    .map((g) => ({
      domain: g.domain,
      routes: g.routes,
      lines: routeLines([...g.routes].sort((a, b) => serverOf(a).localeCompare(serverOf(b)) || a.entryPort - b.entryPort || a.protocol.localeCompare(b.protocol))),
    }))
    .map((g) => ({ ...g, shown: q ? g.lines.filter((l) => serverOf(l).toLowerCase().includes(q)) : g.lines }))
    .filter((g) => g.shown.length);

  return (
    <div className="domain-groups">
      <datalist id={listId}>
        {hints.map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>
      <div className="domain-groups__bar">
        <form
          className="domain-groups__add"
          aria-label="Add a domain"
          onSubmit={(e) => {
            e.preventDefault();
            startDomain();
          }}
        >
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="new.example.com" autoComplete="off" spellCheck={false} aria-label="Domain" />
          <button className="btn btn--primary btn--sm" data-ripple type="submit" disabled={!normalizeDomain(name)}>
            Add domain
          </button>
        </form>
        {servers && routes.length > 0 && (
          <input className="input domain-groups__filter" type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by server" aria-label="Filter by server" />
        )}
      </div>
      {note && <p className="subtle domain-groups__note">{note}</p>}

      {form?.mode === 'new' && (
        <section className="domain-group" aria-label={form.domain}>
          <div className="domain-group__head domain-group__head--new">
            <span className="mono domain-group__name">{atDots(form.domain)}</span>
          </div>
          {renderForm(form)}
        </section>
      )}

      {groups.map((g) => {
        const add = form?.mode === 'add' && form.domain === g.domain ? form : null;
        const isOpen = open.has(g.domain) || Boolean(add) || g.lines.some((l) => form?.mode === 'edit' && form.line && l.members.some((m) => m.id === form.line!.members[0].id));
        return (
          <details key={g.domain} className="domain-group" open={isOpen} onToggle={(e) => toggle(g.domain, e.currentTarget.open)}>
            <summary className="domain-group__head">
              <span className="mono domain-group__name">{atDots(g.domain)}</span>
              <span className="domain-group__count subtle">{isOpen ? '' : `${g.lines.length} ${g.lines.length === 1 ? 'port' : 'ports'}`}</span>
              <button
                type="button"
                className="domain-group__add"
                data-ripple
                aria-label={`Add a port to ${g.domain}`}
                title="Add a port"
                disabled={Boolean(add)}
                onClick={(e) => {
                  e.preventDefault();
                  startAdd(g.domain, g.routes[0]);
                }}
              >
                <IconPlus size={16} />
              </button>
            </summary>
            <ul className="domain-group__routes" aria-label={`Where ${g.domain} goes`}>
              {g.shown.map((l) => {
                const edit = form?.mode === 'edit' && form.line?.members[0].id === l.members[0].id ? form : null;
                const why = l.members.map((m) => m.problem).find(Boolean);
                const problem = why ? `${l.entryNodeIds?.length ? 'Not answered everywhere' : 'Nothing answers'}: ${why}` : null;
                const url = l.protocol !== 'tcp+udp' ? entryPortUrl(l.domain, l.entryPort, l.protocol) : null;
                return (
                  <li key={l.members[0].id}>
                    {edit ? (
                      renderForm(edit)
                    ) : (
                      <div className={rowClass}>
                        {servers && (
                          <span className="route__server">
                            <Link to={`/servers/${l.deploymentId}`} title={l.node ? `on ${l.node.name}` : undefined}>
                              {serverOf(l)}
                            </Link>
                          </span>
                        )}
                        <span className="route__entry mono">
                          {url ? (
                            <a href={url} target="_blank" rel="noreferrer noopener">
                              :{l.entryPort} <span className="subtle">{PROTOCOL_LABELS[l.protocol]}</span>
                            </a>
                          ) : (
                            <>
                              :{l.entryPort} <span className="subtle">{PROTOCOL_LABELS[l.protocol]}</span>
                            </>
                          )}
                        </span>
                        <span className="route__to mono" title="Container port">
                          → :{l.containerPort}
                        </span>
                        <span className="route__access">{l.lanOnly ? <span className="badge badge--info">LAN only</span> : <span className="badge badge--warning">Everyone</span>}</span>
                        <span className="route__actions">
                          <button className="icon-btn" type="button" aria-label={`Change ${routeLabel(l)}`} title="Change" onClick={() => startEdit(l)}>
                            <IconPencil size={15} />
                          </button>
                          <button className="icon-btn" type="button" data-ripple aria-label={`Remove ${routeLabel(l)}`} title="Remove" onClick={() => void remove(l)}>
                            🗑
                          </button>
                        </span>
                        {problem && (
                          <span className="route__note">
                            <span className="route__warn">{problem}</span>
                          </span>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
              {add && <li>{renderForm(add)}</li>}
            </ul>
          </details>
        );
      })}
      {q && groups.length === 0 && <p className="subtle domain-groups__note">No domain goes to a server matching “{filter.trim()}”.</p>}
    </div>
  );
}

/** A server's domains: which names the entry nodes send to which of its ports, wherever it runs. */
export function ServerDomains({ deployment, onSaved }: { deployment: DeploymentDetail; onSaved?: () => Promise<void> | void }) {
  const admin = useProxyAdmin();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const suggested = containerPortsOf(deployment.ports);
  const [data, setData] = useState<ServerRoutes | null>(null);
  const [error, setError] = useState<string | null>(null);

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
  const elsewhere = data?.elsewhere ?? [];
  const gamePort = routes.find((r) => r.gamePortProblem);
  const around = portsAroundProxy(deployment.ports, routes.filter((r) => !r.gamePortProblem));
  const serving = (data?.entryNodes ?? []).filter((n) => n.serves);
  const dns = data ? dnsTargets(data.entryNodes) : null;
  const defaultPort = suggested[0] ? String(suggested[0]) : '';

  return (
    <div className="card" style={cardStyle}>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 6 }}>
        Domains
        <Link to="/proxy" style={{ float: 'right', fontWeight: 400, fontSize: '.8rem' }}>
          All domains
        </Link>
        <InfoHint
          text="The entry nodes' reverse proxies send a domain on an entry port to one of this server's ports, on whichever node it runs. Each port speaks HTTP, HTTPS, Minecraft, TCP or UDP, so one name can carry a website on :80/:443 and a game on its own port; press + beside a domain for another port. A TCP or UDP port carries no name, so it reaches one server whatever domain is used. Point the domain's DNS at an entry node; it stays the same when the server moves. LAN only answers addresses in the entry node's LAN ranges (never for UDP). HTTPS uses a self-signed certificate until certificates are added."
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
      {around.length > 0 && serving.length > 0 && (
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
      {error && (
        <p role="alert" className="alert alert--error" style={{ margin: '0 0 12px' }}>
          {error}
        </p>
      )}

      {data && routes.length === 0 && <p className="subtle" style={{ margin: '0 0 10px', fontSize: '.84rem' }}>No domain goes to this server yet.</p>}
      {data && (
        <div role="group" aria-label={`Domains of ${deployment.name}`}>
          <DomainGroups routes={routes.map((r) => ({ ...r, serverName: deployment.name }))} elsewhere={elsewhere} fixedServerId={deployment.id} defaultPort={defaultPort} suggestedPorts={suggested} onChanged={refresh} />
        </div>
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

/** A domain that may break only after a dot, so a phone never splits "stammeleer.com" into "stammeleer.co" and "m". */
function atDots(domain: string) {
  return domain.split('.').map((part, i, all) => (
    <Fragment key={i}>
      {part}
      {i < all.length - 1 && (
        <>
          .<wbr />
        </>
      )}
    </Fragment>
  ));
}
