import { useCallback, useEffect, useId, useState } from 'react';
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
  type ServerRoutes,
} from '../api';
import { useEdition } from '../edition';
import {
  dnsTargets,
  entryPortProblem,
  entryPortUrl,
  entryText,
  fixedTls,
  groupByDomain,
  normalizeDomain,
  portsAroundProxy,
  portsTaken,
  routeLabel,
  suggestEntryPort,
  syncProblem,
  tcpContainerPorts,
} from '../proxyView';
import { InfoHint } from './InfoHint';
import { IconPencil, IconPlus } from './Icons';
import { useDialog } from './Dialog';
import { useToast } from './Toast';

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
      .then((me) => setAdmin(me.platformRole === 'admin' || me.platformRole === 'owner'))
      .catch(() => undefined);
  }, []);
  return admin && !isHosted;
}

const cardStyle = { padding: '20px 22px', marginBottom: 18 } as const;
const OPEN_WARNING = 'Anyone who can reach an entry node can open it — from the internet too, if a router forwards its ports.';

/** The TCP ports a server's container listens on, as suggestions for a container port. */
export function useServerPorts(serverId: string): number[] {
  const [ports, setPorts] = useState<number[]>([]);
  useEffect(() => {
    setPorts([]);
    if (!serverId) return;
    let live = true;
    void getDeployment(serverId)
      .then((d) => {
        if (live) setPorts(tcpContainerPorts(d.ports));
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
  game?: boolean;
  serverName?: string | null;
  node?: { id: string; name: string } | null;
  entryNodeIds?: string[];
  problem?: string | null;
};

/** An entry port and what it speaks, on one line: 80 is HTTP and 443 HTTPS, any other port either. */
function EntryFields({ domain, port, tls, onChange, autoFocus }: { domain: string; port: string; tls: boolean; onChange: (port: string, tls: boolean) => void; autoFocus?: boolean }) {
  const fixed = fixedTls(Number(port));
  return (
    <span className="route__entry">
      <span className="subtle">:</span>
      <input
        className="input mono route__num"
        type="number"
        min={1}
        max={65535}
        value={port}
        placeholder="port"
        aria-label={`Entry port of ${domain}`}
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value, fixedTls(Number(e.target.value)) ?? tls)}
      />
      <select
        className="input route__proto"
        value={(fixed ?? tls) ? 'https' : 'http'}
        disabled={fixed !== null}
        title={fixed !== null ? `Port ${port} always speaks ${fixed ? 'HTTPS' : 'HTTP'}` : undefined}
        aria-label={`Protocol of ${domain}`}
        onChange={(e) => onChange(port, e.target.value === 'https')}
      >
        <option value="http">HTTP</option>
        <option value="https">HTTPS</option>
      </select>
    </span>
  );
}

const newPortNote = (port: number) =>
  `If no other domain uses :${port} yet, every entry node's proxy restarts to open it — all domains drop for a second or two. Forward it on your router too if it should be reached from outside.`;

interface Draft {
  domain: string;
  serverId: string;
  port: string;
  lanOnly: boolean;
}

interface Adding {
  domain: string;
  entryPort: string;
  tls: boolean;
  serverId: string;
  port: string;
  lanOnly: boolean;
}

interface Editing {
  id: string;
  entryPort: string;
  tls: boolean;
  port: string;
  lanOnly: boolean;
}

const validPort = (raw: string) => {
  const n = Number(raw);
  return raw.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= 65535;
};

/**
 * Every domain, folded to its name; open, a + beside the name adds a line for
 * one more entry port, and each line reads "server :80 HTTP → :8080 Everyone".
 * Adding a domain asks for its name only: the new group opens with one line
 * for where it goes, and saving makes :80 HTTP and :443 HTTPS.
 *
 * `servers`: on the Proxy tab — each line names its server, a new line picks
 * one, and a box filters the lines by server name. `fixedServerId`: on a
 * server's Domains card, everything goes to that server. `elsewhere`: routes
 * other servers hold on these domains. `portsInUse`: the entry ports already
 * open, so the note about opening a new one is left out for them.
 */
export function DomainGroups({
  routes,
  elsewhere = [],
  portsInUse = [],
  servers,
  fixedServerId,
  defaultPort = '',
  suggestedPorts = [],
  isGame,
  onChanged,
}: {
  routes: RouteRow[];
  elsewhere?: Array<{ domain: string; entryPort: number; serverName?: string | null }>;
  portsInUse?: number[];
  servers?: Array<{ id: string; name: string }>;
  fixedServerId?: string;
  defaultPort?: string;
  suggestedPorts?: number[];
  /** Whether that server on that container port is a Minecraft server players join by name: one route, no entry port. */
  isGame?: (serverId: string, port: number) => boolean;
  onChanged: () => void;
}) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const listId = useId();
  const [name, setName] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [draft, setDraft] = useState<Draft | null>(null);
  const [adding, setAdding] = useState<Adding | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const activeServer = servers ? draft?.serverId ?? adding?.serverId ?? '' : '';
  const fetched = useServerPorts(activeServer);
  const hints = servers ? fetched : suggestedPorts;
  const known = [...routes, ...elsewhere];
  const q = filter.trim().toLowerCase();
  const serverOf = (r: RouteRow) => r.serverName ?? r.deploymentId;

  // A new domain's server picked: its first port filled in.
  useEffect(() => {
    if (fetched.length) setDraft((d) => (d && d.serverId === activeServer && !d.port ? { ...d, port: String(fetched[0]) } : d));
  }, [fetched, activeServer]);

  // Filtering opens what it finds.
  useEffect(() => {
    if (!q) return;
    setOpen(new Set(routes.filter((r) => (r.serverName ?? r.deploymentId).toLowerCase().includes(q)).map((r) => r.domain)));
  }, [q, routes]);

  const toggle = (domain: string, isOpen: boolean) =>
    setOpen((s) => {
      if (s.has(domain) === isOpen) return s;
      const next = new Set(s);
      if (isOpen) next.add(domain);
      else next.delete(domain);
      return next;
    });

  const clearForms = () => {
    setDraft(null);
    setAdding(null);
    setEditing(null);
    setError(null);
  };

  const startDomain = () => {
    const domain = normalizeDomain(name);
    setNote(null);
    if (!domain) return;
    if (routes.some((r) => r.domain === domain)) {
      toggle(domain, true);
      setNote(`${domain} is already here — press + beside it to add another entry port.`);
      return;
    }
    const other = elsewhere.find((r) => r.domain === domain);
    if (other) {
      setNote(`${domain} already goes to ${other.serverName ?? 'another server'} — add a port for this server with its + on the Proxy tab.`);
      return;
    }
    clearForms();
    setDraft({ domain, serverId: fixedServerId ?? '', port: fixedServerId ? defaultPort : '', lanOnly: true });
    setName('');
  };

  const startAdd = (domain: string, first: RouteRow) => {
    clearForms();
    setAdding({ domain, entryPort: String(suggestEntryPort(portsTaken(known, domain))), tls: false, serverId: first.deploymentId, port: String(first.containerPort), lanOnly: first.lanOnly });
  };

  const startEdit = (r: RouteRow) => {
    clearForms();
    setEditing({ id: r.id, entryPort: String(r.entryPort), tls: r.tls, port: String(r.containerPort), lanOnly: r.lanOnly });
  };

  const run = async (work: () => Promise<string | void>) => {
    setError(null);
    setBusy(true);
    try {
      const openAfter = await work();
      if (openAfter) toggle(openAfter, true);
      clearForms();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = (d: Draft) =>
    run(async () => {
      if (!validPort(d.port)) throw new Error('The container port is a number from 1 to 65535');
      const r = await addServerRoute(d.serverId, { domain: d.domain, containerPort: Number(d.port), lanOnly: d.lanOnly });
      const sync = syncProblem(r.sync);
      const made = r.routes ?? [r.route];
      const where = made.length > 1 ? ` on ${made.map(entryText).join(' and ')}` : '';
      toast(sync ?? `${r.route.domain}${where} now goes to port ${r.route.containerPort}`, sync ? 'error' : 'success', 'Domains');
      return d.domain;
    });

  const addRow = (a: Adding) =>
    run(async () => {
      const problem = entryPortProblem(a.entryPort, portsTaken(known, a.domain));
      if (problem) throw new Error(problem);
      if (!validPort(a.port)) throw new Error('The container port is a number from 1 to 65535');
      const entryPort = Number(a.entryPort);
      const r = await addServerRoute(a.serverId, { domain: a.domain, containerPort: Number(a.port), lanOnly: a.lanOnly, entryPort, ...(fixedTls(entryPort) === null ? { tls: a.tls } : {}) });
      const sync = syncProblem(r.sync);
      toast(sync ?? `${r.route.domain} on ${entryText(r.route)} now goes to port ${r.route.containerPort}`, sync ? 'error' : 'success', 'Domains');
      return a.domain;
    });

  const save = (route: RouteRow, e: Editing) =>
    run(async () => {
      if (!validPort(e.port)) throw new Error('The container port is a number from 1 to 65535');
      const containerPort = Number(e.port);
      const entryPort = Number(e.entryPort);
      if (!route.game && entryPort !== route.entryPort) {
        const problem = entryPortProblem(e.entryPort, portsTaken(known, route.domain, route.id));
        if (problem) throw new Error(problem);
      }
      const tls = fixedTls(entryPort) ?? e.tls;
      const change = {
        ...(containerPort !== route.containerPort ? { containerPort } : {}),
        ...(e.lanOnly !== route.lanOnly ? { lanOnly: e.lanOnly } : {}),
        ...(!route.game && entryPort !== route.entryPort ? { entryPort } : {}),
        ...(!route.game && tls !== route.tls && fixedTls(entryPort) === null ? { tls } : {}),
      };
      if (!Object.keys(change).length) return;
      const r = await updateServerRoute(route.deploymentId, route.id, change);
      const sync = syncProblem(r.sync);
      toast(sync ?? `${routeLabel({ ...r.route, game: route.game })} now goes to port ${r.route.containerPort}${r.route.lanOnly ? ' (LAN only)' : ''}`, sync ? 'error' : 'success', 'Domains');
    });

  const remove = async (route: RouteRow) => {
    const ok = await confirm({
      title: `Remove ${routeLabel(route)}?`,
      message: route.game
        ? 'Players can no longer join by this name. The server itself is not touched.'
        : `The name stops answering on :${route.entryPort} right away; its other ports stay. The server itself is not touched.`,
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    try {
      const r = await removeServerRoute(route.deploymentId, route.id);
      const sync = syncProblem(r.sync);
      toast(sync ?? `${routeLabel(route)} removed`, sync ? 'error' : 'success', 'Domains');
      onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not remove it', 'error', 'Domains');
    }
  };

  const toField = (domain: string, value: string, onChange: (v: string) => void, autoFocus?: boolean) => (
    <span className="route__to">
      → <span className="subtle">:</span>
      <input
        className="input mono route__num"
        type="number"
        min={1}
        max={65535}
        value={value}
        placeholder="port"
        list={listId}
        aria-label={`Container port of ${domain}`}
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value)}
      />
    </span>
  );

  const lanField = (domain: string, checked: boolean, onChange: (v: boolean) => void) => (
    <label className="route__access route__lan">
      <input type="checkbox" aria-label={`${domain} is LAN only`} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      LAN only
    </label>
  );

  const serverField = (domain: string, value: string, onChange: (v: string) => void, current?: string) =>
    servers ? (
      <span className="route__server">
        <select className="input" value={value} aria-label={`Server for ${domain}`} onChange={(e) => onChange(e.target.value)}>
          {!value && <option value="">Server…</option>}
          {value && !servers.some((s) => s.id === value) && <option value={value}>{current ?? value}</option>}
          {servers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </span>
    ) : null;

  const formButtons = (label: string, disabled: boolean, cancel: () => void) => (
    <span className="route__actions">
      <button className="btn btn--primary btn--sm" type="submit" disabled={busy || disabled}>
        {busy ? '…' : label}
      </button>
      <button className="btn btn--ghost btn--sm" type="button" onClick={cancel}>
        Cancel
      </button>
    </span>
  );

  const notes = (lines: Array<string | false | null | undefined>, warn?: string | null) =>
    (error || warn || lines.some(Boolean)) && (
      <span className="route__note">
        {error && (
          <span role="alert" className="route__error">
            {error}
          </span>
        )}
        {warn && <span className="route__warn">{warn}</span>}
        {lines.filter(Boolean).map((l) => (
          <span key={String(l)}>{l}</span>
        ))}
      </span>
    );

  const opensPort = (raw: string) => {
    const p = Number(raw);
    return Number.isInteger(p) && fixedTls(p) === null && !portsInUse.includes(p);
  };

  const rowClass = `route${servers ? '' : ' route--no-server'}`;
  const groups = groupByDomain(routes)
    .map((g) => ({
      domain: g.domain,
      routes: [...g.routes].sort((a, b) => serverOf(a).localeCompare(serverOf(b)) || a.entryPort - b.entryPort),
    }))
    .map((g) => ({ ...g, shown: q ? g.routes.filter((r) => serverOf(r).toLowerCase().includes(q)) : g.routes }))
    .filter((g) => g.shown.length);
  const draftGame = draft && isGame && validPort(draft.port) ? isGame(draft.serverId, Number(draft.port)) : false;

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

      {draft && (
        <section className="domain-group" aria-label={draft.domain}>
          <div className="domain-group__head domain-group__head--new">
            <span className="mono domain-group__name">{draft.domain}</span>
          </div>
          <form
            className={`${rowClass} route--form`}
            aria-label={`Where ${draft.domain} goes`}
            onSubmit={(e) => {
              e.preventDefault();
              void saveDraft(draft);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setDraft(null);
            }}
          >
            {serverField(draft.domain, draft.serverId, (serverId) => setDraft({ ...draft, serverId, port: '' }))}
            <span className="route__entry subtle">{draftGame ? 'Minecraft' : ':80 HTTP + :443 HTTPS'}</span>
            {toField(draft.domain, draft.port, (port) => setDraft({ ...draft, port }), Boolean(fixedServerId))}
            {lanField(draft.domain, draft.lanOnly, (lanOnly) => setDraft({ ...draft, lanOnly }))}
            {formButtons('Save', !draft.serverId || !draft.port, () => setDraft(null))}
            {notes([!draft.lanOnly && OPEN_WARNING])}
          </form>
        </section>
      )}

      {groups.map((g) => {
        const game = g.routes.some((r) => r.game);
        const add = adding?.domain === g.domain ? adding : null;
        const addProblem = add && add.entryPort.trim() ? entryPortProblem(add.entryPort, portsTaken(known, g.domain)) : null;
        const isOpen = open.has(g.domain) || Boolean(add) || g.routes.some((r) => r.id === editing?.id);
        return (
          <details key={g.domain} className="domain-group" open={isOpen} onToggle={(e) => toggle(g.domain, e.currentTarget.open)}>
            <summary className="domain-group__head">
              <span className="mono domain-group__name">{g.domain}</span>
              {!game && isOpen && (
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
                  <IconPlus size={14} />
                </button>
              )}
            </summary>
            <ul className="domain-group__routes" aria-label={`Where ${g.domain} goes`}>
              {g.shown.map((r) => {
                const edit = editing?.id === r.id ? editing : null;
                const problem = r.problem ? `${r.entryNodeIds?.length ? 'Not answered everywhere' : 'Nothing answers'}: ${r.problem}` : null;
                return (
                  <li key={r.id}>
                    {edit ? (
                      <form
                        className={`${rowClass} route--form`}
                        aria-label={`Change ${routeLabel(r)}`}
                        onSubmit={(e) => {
                          e.preventDefault();
                          void save(r, edit);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setEditing(null);
                        }}
                      >
                        {servers && <span className="route__server">{serverOf(r)}</span>}
                        {r.game ? <span className="route__entry subtle">Minecraft</span> : <EntryFields domain={r.domain} port={edit.entryPort} tls={edit.tls} onChange={(entryPort, tls) => setEditing({ ...edit, entryPort, tls })} />}
                        {toField(r.domain, edit.port, (port) => setEditing({ ...edit, port }), r.game)}
                        {lanField(r.domain, edit.lanOnly, (lanOnly) => setEditing({ ...edit, lanOnly }))}
                        {formButtons('Save', !edit.port || (!r.game && !edit.entryPort), () => setEditing(null))}
                        {notes([
                          !r.game && Number(edit.entryPort) !== r.entryPort && opensPort(edit.entryPort) && newPortNote(Number(edit.entryPort)),
                          !edit.lanOnly && r.lanOnly && OPEN_WARNING,
                        ])}
                      </form>
                    ) : (
                      <div className={rowClass}>
                        {servers && (
                          <span className="route__server">
                            <Link to={`/servers/${r.deploymentId}`} title={r.node ? `on ${r.node.name}` : undefined}>
                              {serverOf(r)}
                            </Link>
                          </span>
                        )}
                        <span className="route__entry">
                          {r.game ? (
                            <span className="subtle">Minecraft</span>
                          ) : (
                            <a className="mono" href={entryPortUrl(r.domain, r.entryPort, r.tls)} target="_blank" rel="noreferrer noopener">
                              :{r.entryPort} <span className="subtle">{r.tls ? 'HTTPS' : 'HTTP'}</span>
                            </a>
                          )}
                        </span>
                        <span className="route__to mono" title="Container port">
                          → :{r.containerPort}
                        </span>
                        <span className="route__access">{r.lanOnly ? <span className="badge badge--info">LAN only</span> : <span className="badge badge--warning">Everyone</span>}</span>
                        <span className="route__actions">
                          <button className="icon-btn" type="button" aria-label={`Change ${routeLabel(r)}`} title="Change" onClick={() => startEdit(r)}>
                            <IconPencil size={15} />
                          </button>
                          <button className="icon-btn" type="button" data-ripple aria-label={`Remove ${routeLabel(r)}`} title="Remove" onClick={() => void remove(r)}>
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
              {add && (
                <li>
                  <form
                    className={`${rowClass} route--form route--new`}
                    aria-label={`New port for ${g.domain}`}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void addRow(add);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setAdding(null);
                    }}
                  >
                    {serverField(g.domain, add.serverId, (serverId) => setAdding({ ...add, serverId }), g.routes.find((r) => r.deploymentId === add.serverId)?.serverName ?? undefined)}
                    <EntryFields domain={g.domain} port={add.entryPort} tls={add.tls} onChange={(entryPort, tls) => setAdding({ ...add, entryPort, tls })} autoFocus />
                    {toField(g.domain, add.port, (port) => setAdding({ ...add, port }))}
                    {lanField(g.domain, add.lanOnly, (lanOnly) => setAdding({ ...add, lanOnly }))}
                    {formButtons('Add', !add.port || !add.serverId || Boolean(addProblem) || !add.entryPort.trim(), () => setAdding(null))}
                    {notes([!addProblem && opensPort(add.entryPort) && newPortNote(Number(add.entryPort)), !add.lanOnly && OPEN_WARNING], addProblem)}
                  </form>
                </li>
              )}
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
  const suggested = tcpContainerPorts(deployment.ports);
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
  const around = portsAroundProxy(deployment.ports, routes.filter((r) => !r.gamePortProblem).map((r) => r.containerPort));
  const serving = (data?.entryNodes ?? []).filter((n) => n.serves);
  const dns = data ? dnsTargets(data.entryNodes) : null;
  const defaultPort = suggested[0] ? String(suggested[0]) : deployment.type === 'minecraft-java' ? '25565' : '';

  return (
    <div className="card" style={cardStyle}>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 6 }}>
        Domains
        <Link to="/proxy" style={{ float: 'right', fontWeight: 400, fontSize: '.8rem' }}>
          All domains
        </Link>
        <InfoHint
          text="The entry nodes' reverse proxies send a domain to one of this server's ports, on whichever node it runs — over a network only the proxy and this server share, so the port does not have to be published. A new domain answers on :80 HTTP and :443 HTTPS; press + beside it for another entry port, say an API on :9000. Point the domain's DNS at an entry node; it stays the same when the server moves. LAN only answers addresses in the entry node's LAN ranges. HTTPS uses a self-signed certificate until certificates are added."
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
      {error && (
        <p role="alert" className="alert alert--error" style={{ margin: '0 0 12px' }}>
          {error}
        </p>
      )}

      {data && routes.length === 0 && <p className="subtle" style={{ margin: '0 0 10px', fontSize: '.84rem' }}>No domain goes to this server yet.</p>}
      {data && (
        <div role="group" aria-label={`Domains of ${deployment.name}`}>
          <DomainGroups
            routes={routes}
            elsewhere={elsewhere}
            portsInUse={[...routes, ...elsewhere].map((r) => r.entryPort)}
            fixedServerId={deployment.id}
            defaultPort={defaultPort}
            suggestedPorts={suggested}
            isGame={(_id, p) => deployment.type === 'minecraft-java' && p === 25565}
            onChanged={refresh}
          />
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
