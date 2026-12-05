// The built-in reverse proxy, the control plane's half.
//
// Each node can run one Traefik, which the node's agent manages (node-agent
// proxy.ts). Here live the routes — a domain to one of a server's container
// ports — and the per-node settings, and the sync that hands every proxy its
// whole picture: on every change, when an agent starts (inventory), when a
// routed server starts somewhere, and every few minutes. The agents remember
// nothing, so a sync that failed heals on the next one.
//
// The proxy is cluster-wide, because servers move between nodes. An entry
// node takes the web traffic for every domain: a server on it is reached
// directly, one on another node through that node's proxy, on its forwarding
// port, with the domain kept. DNS points at the entry nodes and never changes
// when a server moves. An internal node only serves its own servers to the
// entry nodes.
//
// A route is a domain on one entry port: 80 (every entry node's HTTP), 443
// (its HTTPS) or any other port, HTTP or HTTPS as the route says. A new domain
// starts as two routes, on 80 and 443; more are added one port at a time, and
// one domain may go to different servers on different ports. The extra ports
// are whatever the routes use: every entry node opens them while a route does.
// A Minecraft domain takes the whole name — the game router carries it, not an
// entry port.
//
// Administrators only, community edition only, for now: a domain is a name on
// the internet, and who may claim which one is the custom roles' and delegated
// zones' business, later. Certificates come later too — until then HTTPS answers
// with Traefik's own self-signed certificate.

import { Router, type Request, type Response } from 'express';
import { isIP } from 'net';
import { principalOf, requirePlatformAdmin } from './auth.js';
import { getEgg } from './eggs.js';
import type { ExternalPorts } from './portAllocation.js';
import { ProxyDomainTakenError, type DeploymentDetail, type NodeRecord, type ProxyRole, type ProxyRouteRecord, type Repository } from './types.js';

/** Whether this is a Minecraft Java server's own port: the one kind of game that says which name it was told to connect to. */
export function isMinecraftPort(serverType: string | undefined, containerPort: number): boolean {
  const query = serverType ? getEgg(serverType)?.query : undefined;
  return query?.protocol === 'minecraft' && Number(query.port) === containerPort;
}

/**
 * Why a domain cannot reach this port: it is the game's own, and that game does
 * not say which name a player typed, so servers behind one port cannot be told
 * apart. A game's other ports (a web map, web RCON) are fine.
 */
export function gamePortProblem(serverType: string | undefined, containerPort: number): string | null {
  const egg = serverType ? getEgg(serverType) : null;
  if (!egg || isMinecraftPort(serverType, containerPort)) return null;
  const game = [Object.values(egg.ports)[0], egg.query?.port].map((p) => Number(String(p ?? '').split('/')[0]));
  if (!game.includes(containerPort)) return null;
  return `port ${containerPort} is ${egg.name}'s game port, and that game does not tell the proxy which name a player typed — keep the port published, point the name's DNS at the node, and players connect to name:port`;
}

/** What "on the LAN" means unless an administrator says otherwise. The agent's proxy.ts holds the same list. */
export const DEFAULT_LAN_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10'];
export const MAX_LAN_RANGES = 32;
/** How often every node with a proxy is handed its picture again. */
export const PROXY_SYNC_EVERY_MS = 5 * 60 * 1000;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A domain as typed → the domain to store, or why it is refused. Pure.
 *
 * Lower-cased and without a trailing dot, so `Shop.Example.com.` and
 * `shop.example.com` are one domain. ASCII only: an internationalised name is
 * entered in its `xn--` form, since two different-looking names that read the
 * same are a way to take over a route. No wildcard and no IP address. The node
 * checks it again — it goes into a Traefik rule.
 */
export function parseDomain(raw: unknown): { domain: string } | { error: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'a domain is required' };
  const domain = raw.trim().toLowerCase().replace(/\.$/, '');
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(domain)) return { error: 'enter an international domain in its xn-- form' };
  if (domain.includes('*')) return { error: 'wildcard domains are not supported' };
  if (isIP(domain)) return { error: 'a route needs a domain name, not an IP address' };
  const labels = domain.split('.');
  if (domain.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l)) || /^[0-9]+$/.test(labels[labels.length - 1])) {
    return { error: 'that is not a valid domain name' };
  }
  return { domain };
}

/** One address range (`192.168.0.0/16`, `fd00::/8`) or a single address. */
export function isCidr(value: string): boolean {
  const [address, bits, ...rest] = value.split('/');
  if (rest.length) return false;
  const family = isIP(address);
  if (!family) return false;
  if (bits === undefined) return true;
  return /^[0-9]{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128);
}

/** A node's LAN ranges as an administrator sent them → to store (null: back to the private ranges), or why not. */
export function parseLanRanges(raw: unknown): { ranges: string[] | null } | { error: string } {
  if (raw === null) return { ranges: null };
  if (!Array.isArray(raw)) return { error: 'lanRanges must be a list of address ranges, or null' };
  const ranges = [...new Set(raw.map((r) => (typeof r === 'string' ? r.trim() : '')).filter(Boolean))];
  if (ranges.length === 0) return { error: 'at least one address range is required' };
  if (ranges.length > MAX_LAN_RANGES) return { error: `at most ${MAX_LAN_RANGES} address ranges` };
  const bad = ranges.find((r) => !isCidr(r));
  if (bad) return { error: `${bad} is not an address range` };
  return { ranges };
}

/** Every entry node's HTTP and HTTPS entry ports, wherever a node publishes them. */
export const HTTP_ENTRY = 80;
export const HTTPS_ENTRY = 443;
/** What a new domain starts out on: one route on each. */
export const DEFAULT_ENTRIES: { entryPort: number; tls: boolean }[] = [
  { entryPort: HTTP_ENTRY, tls: false },
  { entryPort: HTTPS_ENTRY, tls: true },
];
/** Extra entry ports the cluster's routes may use in all. The agent holds the same bound (node-agent proxy.ts). */
export const MAX_EXTRA_ENTRY_PORTS = 20;

const asPort = (raw: unknown): number | null => {
  const n = typeof raw === 'string' && /^[0-9]+$/.test(raw) ? Number(raw) : raw;
  return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535 ? (n as number) : null;
};

/**
 * An entry port and whether it speaks HTTPS, as sent → checked, or why not.
 * 80 is always HTTP and 443 always HTTPS, so `tls` may be left out for them;
 * any other port must say.
 */
export function parseEntry(rawPort: unknown, rawTls: unknown): { entryPort: number; tls: boolean } | { error: string } {
  const entryPort = asPort(rawPort);
  if (entryPort === null) return { error: 'entryPort must be a port number' };
  if (rawTls !== undefined && typeof rawTls !== 'boolean') return { error: 'tls must be true (HTTPS) or false (HTTP)' };
  if (entryPort === HTTP_ENTRY || entryPort === HTTPS_ENTRY) {
    const tls = entryPort === HTTPS_ENTRY;
    if (rawTls !== undefined && rawTls !== tls) return { error: `port ${entryPort} is always ${tls ? 'HTTPS' : 'HTTP'}` };
    return { entryPort, tls };
  }
  if (rawTls === undefined) return { error: `say whether port ${entryPort} is HTTP or HTTPS (tls)` };
  return { entryPort, tls: rawTls as boolean };
}

/**
 * A new route's body → what to store, or why not. LAN only unless said
 * otherwise. Without an entry port it is a new domain: one route on 80 and one
 * on 443. With one (the + on a domain) it is that one route.
 */
export function parseRouteInput(body: unknown): { domain: string; containerPort: number; lanOnly: boolean; entries: { entryPort: number; tls: boolean }[] } | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const domain = parseDomain(b.domain);
  if ('error' in domain) return domain;
  const port = asPort(b.containerPort);
  if (port === null) return { error: 'containerPort must be a port number' };
  if (b.lanOnly !== undefined && typeof b.lanOnly !== 'boolean') return { error: 'lanOnly must be true or false' };
  let entries = DEFAULT_ENTRIES.map((e) => ({ ...e }));
  if (b.entryPort !== undefined) {
    const entry = parseEntry(b.entryPort, b.tls);
    if ('error' in entry) return entry;
    entries = [entry];
  } else if (b.tls !== undefined) {
    return { error: 'tls goes with an entryPort' };
  }
  return { domain: domain.domain, containerPort: port, lanOnly: b.lanOnly !== false, entries };
}

/** The extra entry ports routes use (not 80 or 443), once each, sorted. Every entry node opens these. */
export function extraEntryPorts(routes: { entryPort: number; game?: boolean }[]): number[] {
  return [...new Set(routes.filter((r) => !r.game && r.entryPort !== HTTP_ENTRY && r.entryPort !== HTTPS_ENTRY).map((r) => r.entryPort))].sort((a, b) => a - b);
}

/**
 * Why a route for `domain` cannot be added (or changed) beside the routes that
 * already have that name, or null. Pure. A Minecraft domain takes the whole
 * name; a web one only its entry ports (the database checks those again).
 */
export function domainConflict(
  domain: string,
  game: boolean,
  entryPorts: number[],
  others: { domain: string; entryPort: number; game: boolean; serverName: string | null }[]
): string | null {
  for (const o of others) {
    if (o.domain !== domain) continue;
    const who = o.serverName ?? 'another server';
    if (game) return `${domain} already goes to ${who} — a Minecraft domain needs the name to itself`;
    if (o.game) return `${domain} is ${who}'s Minecraft domain, which needs the name to itself`;
    if (entryPorts.includes(o.entryPort)) return `${domain} already goes to ${who} on port ${o.entryPort}`;
  }
  return null;
}

/** A route's entry port as people read it: ":443 HTTPS", ":80". */
export const entryText = (r: { entryPort: number; tls: boolean }) => `:${r.entryPort}${r.tls ? ' HTTPS' : ''}`;

export type RouteChange = { containerPort?: number; lanOnly?: boolean; entryPort?: number; tls?: boolean };

/**
 * A change to an existing route: its container port, who may use it, and its
 * entry port and protocol. The domain is what the route *is* — DNS,
 * certificates and links point at it — so another name is a new route, not an
 * edit. `current` is the route as it is, so a new port's protocol can follow it.
 */
export function parseRouteChange(body: unknown, current?: { entryPort: number; tls: boolean }): RouteChange | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.domain !== undefined) return { error: 'the domain of a route cannot be changed — add the new one and remove this one' };
  const out: RouteChange = {};
  if (b.containerPort !== undefined) {
    const port = asPort(b.containerPort);
    if (port === null) return { error: 'containerPort must be a port number' };
    out.containerPort = port;
  }
  if (b.lanOnly !== undefined) {
    if (typeof b.lanOnly !== 'boolean') return { error: 'lanOnly must be true or false' };
    out.lanOnly = b.lanOnly;
  }
  if (b.entryPort !== undefined || b.tls !== undefined) {
    const port = b.entryPort ?? current?.entryPort;
    // A new port alone keeps the route's protocol where that is allowed; 80 and 443 decide for themselves.
    const tls = b.tls ?? (asPort(port) === HTTP_ENTRY || asPort(port) === HTTPS_ENTRY ? undefined : current?.tls);
    const entry = parseEntry(port, tls);
    if ('error' in entry) return entry;
    if (!current || entry.entryPort !== current.entryPort) out.entryPort = entry.entryPort;
    if (!current || entry.tls !== current.tls) out.tls = entry.tls;
  }
  if (Object.keys(out).length === 0) return { error: 'nothing to change: send containerPort, lanOnly, entryPort, tls or a mix' };
  return out;
}

export const PROXY_ROLES: ProxyRole[] = ['off', 'entry', 'internal'];

/** A node's proxy address as an administrator sent it → to store, or why not. One concrete IP: the other proxies are sent there. */
export function parseProxyAddress(raw: unknown): { address: string | null } | { error: string } {
  if (raw === null || (typeof raw === 'string' && !raw.trim())) return { address: null };
  if (typeof raw !== 'string') return { error: 'proxyAddress must be an IP address' };
  const address = raw.trim();
  if (!isIP(address)) return { error: `${address} is not an IP address` };
  if (['0.0.0.0', '::'].includes(address)) return { error: 'proxyAddress must be this node’s own address, not every interface' };
  return { address };
}

/** What a node's agent last said about itself (its `GET /proxy`): its forwarding port and the machine's own address. */
export interface AgentFacts {
  forward: number | null;
  /** Its HTTP and HTTPS host ports (`PROXY_HTTP_PORT`/`PROXY_HTTPS_PORT`), when it said. */
  http?: number | null;
  https?: number | null;
  hostAddress: string | null;
  /** The port its Minecraft router takes; null from an agent without one. */
  game?: number | null;
  /** Why that router is not running although it should be. */
  gameProblem?: string | null;
}

export type AddressSource = 'set' | 'agent-link' | 'machine';

/** The IP in a node's agent link (`http://192.168.0.50:9100`), when it is one another machine can use. */
export function addressFromAgentUrl(agentUrl: string | null): string | null {
  if (!agentUrl) return null;
  let host: string;
  try {
    host = new URL(agentUrl).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
  if (!isIP(host) || /^127\./.test(host) || host === '::1' || host === '0.0.0.0' || host === '::') return null;
  return host;
}

/**
 * The address the other proxies reach `node` at, and where it came from — or
 * null. Worked out on every sync, never stored, because a machine's address
 * changes: an administrator's typed address wins, then the IP in the node's
 * agent link, then the address its agent finds on the machine itself.
 */
export function nodeAddress(node: Pick<NodeRecord, 'proxyAddress' | 'agentUrl'>, facts?: AgentFacts): { address: string; source: AddressSource } | null {
  if (node.proxyAddress) return { address: node.proxyAddress, source: 'set' };
  const fromLink = addressFromAgentUrl(node.agentUrl);
  if (fromLink) return { address: fromLink, source: 'agent-link' };
  if (facts?.hostAddress) return { address: facts.hostAddress, source: 'machine' };
  return null;
}

type Route = { domain: string; deploymentId: string; containerPort: number; lanOnly: boolean; entryPort: number; tls: boolean };

type RemoteRoute = { domain: string; address: string; port: number; lanOnly: boolean; entryPort: number; tls: boolean };

/** The whole picture one node's agent is handed (node-agent proxy.ts checks it again). */
export interface ProxyState {
  role: ProxyRole;
  lanRanges: string[];
  /** The entry nodes' addresses: the only sources this node's forwarding port answers. */
  entryAddresses: string[];
  /** The extra entry ports the cluster's routes use; an entry node opens them. */
  entryPorts: number[];
  /** Domains of servers on this node. */
  routes: Route[];
  /** On an entry node: domains of servers on other nodes, and where their node's proxy is. */
  remoteRoutes: RemoteRoute[];
  /** The same two for Minecraft servers, which a router of their own carries. */
  gameRoutes: Route[];
  remoteGameRoutes: RemoteRoute[];
}

/** Where a server's domains can be reached from, or why not everywhere. */
export interface RouteReach {
  /** The node the server is placed on. */
  nodeId: string | null;
  /** The entry nodes that answer for its domains. */
  entryNodeIds: string[];
  /** Why some or all entry nodes cannot; null when every one can. */
  problem: string | null;
}

export interface ClusterPlan {
  /** What each node with a proxy is handed. */
  states: Map<string, ProxyState>;
  /** Per server with a web route. */
  reach: Map<string, RouteReach>;
  /** Per server with a Minecraft route. */
  gameReach: Map<string, RouteReach>;
  /** Per node, why no Minecraft domain can work there. */
  gameBlocked: Map<string, string>;
}

/**
 * What every proxy in the cluster should be doing. Pure.
 *
 * `facts` holds what each node's agent reported (its forwarding port, the
 * machine's address); a node without a forwarding port cannot be forwarded to yet.
 */
export function planCluster(
  nodes: NodeRecord[],
  routes: ProxyRouteRecord[],
  deployments: (Pick<DeploymentDetail, 'id' | 'nodeId'> & { type?: string })[],
  facts: ReadonlyMap<string, AgentFacts>,
  /** Per node, the server that publishes the Minecraft router's port there. */
  gamePortHeldBy: ReadonlyMap<string, string> = new Map()
): ClusterPlan {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const nodeOf = new Map(deployments.map((d) => [d.id, d.nodeId]));
  const typeOf = new Map(deployments.map((d) => [d.id, d.type]));
  const entryPorts = extraEntryPorts(routes.map((r) => ({ entryPort: r.entryPort, game: isMinecraftPort(typeOf.get(r.deploymentId), r.containerPort) })));
  const entries = nodes.filter((n) => n.proxyRole === 'entry');
  const addressOf = (n: NodeRecord) => nodeAddress(n, facts.get(n.id))?.address ?? null;
  const entryAddresses = [...new Set(entries.map(addressOf).filter((a): a is string => Boolean(a)))].sort();

  // Why the entry nodes cannot send to `node`'s proxy; null when they can.
  const unreachable = (node: NodeRecord): string | null => {
    if (node.connection === 'outbound') return `${node.name} is behind NAT (its agent dials in), so the entry nodes cannot reach its proxy`;
    if (!addressOf(node)) return `no address could be found for ${node.name} — type one on the Proxy tab`;
    if (!facts.get(node.id)?.forward) return `${node.name}’s proxy has not reported its forwarding port yet`;
    return null;
  };

  const states = new Map<string, ProxyState>();
  for (const node of nodes) {
    if (node.proxyRole === 'off') continue;
    states.set(node.id, { role: node.proxyRole, lanRanges: node.proxyLanRanges ?? DEFAULT_LAN_RANGES, entryAddresses, entryPorts, routes: [], remoteRoutes: [], gameRoutes: [], remoteGameRoutes: [] });
  }

  // While a server publishes the router's port, the node gets no Minecraft
  // routes at all: a router that took the port while that server was stopped
  // would keep it from starting again.
  const gameBlocked = new Map<string, string>();
  for (const node of nodes) {
    if (node.proxyRole === 'off') continue;
    const port = facts.get(node.id)?.game;
    const holder = gamePortHeldBy.get(node.id);
    if (!port) gameBlocked.set(node.id, `${node.name}’s agent does not offer Minecraft domains yet — update it`);
    else if (holder) gameBlocked.set(node.id, `port ${port} on ${node.name} is published by ${holder} — close it there, then stop and start that server`);
  }
  const gameReach = new Map<string, RouteReach>();

  const reach = new Map<string, RouteReach>();
  // By domain, then port: the same picture every time, so an agent rewrites nothing it need not.
  for (const route of [...routes].sort((a, b) => a.domain.localeCompare(b.domain) || a.entryPort - b.entryPort)) {
    const nodeId = nodeOf.get(route.deploymentId) ?? null;
    const node = nodeId ? byId.get(nodeId) : undefined;
    const r: Route = { domain: route.domain, deploymentId: route.deploymentId, containerPort: route.containerPort, lanOnly: route.lanOnly, entryPort: route.entryPort, tls: route.tls };
    if (!node) {
      reach.set(route.deploymentId, { nodeId: null, entryNodeIds: [], problem: 'this server is not placed on a node' });
      continue;
    }
    if (node.proxyRole === 'off') {
      reach.set(route.deploymentId, { nodeId: node.id, entryNodeIds: [], problem: `the reverse proxy is off on ${node.name}` });
      continue;
    }
    const blocked = unreachable(node);
    if (isMinecraftPort(typeOf.get(route.deploymentId), route.containerPort)) {
      const own = gameBlocked.get(node.id);
      if (!own) states.get(node.id)!.gameRoutes.push(r);
      const serving: string[] = [];
      let why: string | null = entries.length ? null : 'no node is an entry node yet — make one on the Proxy tab';
      for (const entry of entries) {
        const problem =
          own ?? gameBlocked.get(entry.id) ?? (entry.id === node.id ? null : blocked);
        if (!problem && entry.id !== node.id) {
          states.get(entry.id)!.remoteGameRoutes.push({ domain: r.domain, address: addressOf(node)!, port: facts.get(node.id)!.game!, lanOnly: r.lanOnly, entryPort: r.entryPort, tls: r.tls });
        }
        // Told, but its router could not start: it is tried again on the next sync.
        const failing = problem ?? facts.get(node.id)?.gameProblem ?? facts.get(entry.id)?.gameProblem ?? null;
        if (failing) why ??= failing;
        else serving.push(entry.id);
      }
      gameReach.set(route.deploymentId, { nodeId: node.id, entryNodeIds: serving, problem: why });
      continue;
    }
    states.get(node.id)!.routes.push(r);
    const serving: string[] = [];
    for (const entry of entries) {
      if (entry.id === node.id) {
        serving.push(entry.id);
      } else if (!blocked) {
        states.get(entry.id)!.remoteRoutes.push({ domain: r.domain, address: addressOf(node)!, port: facts.get(node.id)!.forward!, lanOnly: r.lanOnly, entryPort: r.entryPort, tls: r.tls });
        serving.push(entry.id);
      }
    }
    let problem: string | null = null;
    if (!entries.length) problem = 'no node is an entry node yet — make one on the Proxy tab';
    else if (serving.length < entries.length) problem = serving.length ? `only ${node.name} answers for it: ${blocked}` : blocked;
    reach.set(route.deploymentId, { nodeId: node.id, entryNodeIds: serving, problem });
  }
  return { states, reach, gameReach, gameBlocked };
}

/** What holds host ports on one node, for checking an entry port there. */
export interface NodePorts {
  node: Pick<NodeRecord, 'id' | 'name'>;
  /** What its agent last said: its own proxy ports. */
  facts?: AgentFacts;
  /** Ports the panel's servers hold there, naming the server. */
  servers: ReadonlyMap<number, string>;
  /** Ports other containers publish there (its agent's `/ports/in-use`), naming the container. */
  external: ExternalPorts;
}

/**
 * Why `port` cannot be an entry port on this node, or null. Pure. The node's
 * port range does not matter: that is for servers, and the proxy is not one.
 * A taken port would stop the node's Traefik from starting at all — every
 * domain there down — so it is refused before anything changes.
 */
export function entryPortBusy(port: number, on: NodePorts): string | null {
  const own: [number | null | undefined, string][] = [
    [on.facts?.http ?? 80, 'its HTTP port'],
    [on.facts?.https ?? 443, 'its HTTPS port'],
    [on.facts?.forward, 'its forwarding port'],
    [on.facts?.game, 'its Minecraft port'],
  ];
  const hit = own.find(([p]) => p === port);
  if (hit) return `port ${port} is ${hit[1]} on ${on.node.name}`;
  const server = on.servers.get(port);
  if (server) return `port ${port} on ${on.node.name} is published by ${server}`;
  const other = on.external.get(port);
  // The proxy's own container holds the ports it already has; never itself in the way.
  if (other && !/nexusinfra-proxy/.test(other)) return `port ${port} on ${on.node.name} is in use by ${other} (not managed by NexusInfra)`;
  return null;
}

/** How handing one node its picture went. */
export type NodeSyncOutcome = { ok: true; status?: unknown } | { ok: false; error: string };

/** How handing the cluster its picture went: every node that was told. */
export interface SyncOutcome {
  ok: boolean;
  nodes: ({ id: string; name: string } & NodeSyncOutcome)[];
}

export interface ProxySyncDeps {
  repo: Repository;
  agentUrlFor: (nodeId: string | null) => Promise<string>;
  agentFetch: (url: string, init?: RequestInit) => Promise<globalThis.Response>;
}

export interface ProxySync {
  /**
   * Hand every node with a proxy its picture; and each of `switchedOff` an
   * empty one, so its Traefik and networks go. Never throws: a node that
   * cannot be told is an outcome. One at a time.
   */
  syncCluster(opts?: { switchedOff?: string[]; refresh?: boolean }): Promise<SyncOutcome>;
  /** Where the other proxies reach `node`, with what its agent last said. */
  addressOf(node: NodeRecord): { address: string; source: AddressSource } | null;
  /** Forget what a node's agent reported (it restarted, and may have other ports now). */
  forget(nodeId: string): void;
  /** What a node's agent last reported, if anything. */
  factsOf(nodeId: string): AgentFacts | undefined;
  /** What the node's agent says its proxy is doing. */
  status(nodeId: string): Promise<{ reachable: true; status: unknown } | { reachable: false; error: string }>;
  /** The plan as it stands, for the panel. */
  plan(): Promise<ClusterPlan>;
}

async function errorOf(r: globalThis.Response): Promise<string> {
  const body = (await r.json().catch(() => ({}))) as { error?: unknown };
  return typeof body.error === 'string' ? body.error : `the node answered ${r.status}`;
}

const TOO_OLD = 'this node’s agent is too old for the reverse proxy — update it';

/** The forwarding port in an agent's GET /proxy answer, when it has a usable one. */
function factsOf(status: unknown): AgentFacts {
  const s = (status ?? {}) as { configuredPorts?: { forward?: unknown; game?: unknown; http?: unknown; https?: unknown }; hostAddress?: unknown; gameProblem?: unknown };
  // Checked like a typed address: it is sent to the other proxies and put on their allowlists.
  const host = typeof s.hostAddress === 'string' ? parseProxyAddress(s.hostAddress) : null;
  return {
    forward: asPort(s.configuredPorts?.forward),
    game: asPort(s.configuredPorts?.game),
    http: asPort(s.configuredPorts?.http),
    https: asPort(s.configuredPorts?.https),
    gameProblem: typeof s.gameProblem === 'string' ? s.gameProblem : null,
    hostAddress: host && 'address' in host ? host.address : null,
  };
}

export function createProxySync(deps: ProxySyncDeps): ProxySync {
  const { repo, agentUrlFor, agentFetch } = deps;
  const facts = new Map<string, AgentFacts>();
  let queue: Promise<unknown> = Promise.resolve();

  const status: ProxySync['status'] = async (nodeId) => {
    try {
      const r = await agentFetch(`${await agentUrlFor(nodeId)}/proxy`, { signal: AbortSignal.timeout(8_000) });
      if (r.status === 404) return { reachable: false, error: TOO_OLD };
      if (!r.ok) return { reachable: false, error: await errorOf(r) };
      const body = await r.json();
      facts.set(nodeId, factsOf(body));
      return { reachable: true, status: body };
    } catch (err) {
      return { reachable: false, error: err instanceof Error ? err.message : 'the node could not be reached' };
    }
  };

  const put = async (nodeId: string, state: ProxyState): Promise<NodeSyncOutcome> => {
    try {
      const r = await agentFetch(`${await agentUrlFor(nodeId)}/proxy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(state),
        // Pulling Traefik the first time can take a while; a hung node should not hold a request forever.
        signal: AbortSignal.timeout(120_000),
      });
      if (r.status === 404) return { ok: false, error: TOO_OLD };
      if (!r.ok) return { ok: false, error: await errorOf(r) };
      const status = (await r.json().catch(() => null)) as { gameProblem?: unknown } | null;
      const known = facts.get(nodeId);
      if (known) facts.set(nodeId, { ...known, gameProblem: typeof status?.gameProblem === 'string' ? status.gameProblem : null });
      return { ok: true, status };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'the node could not be reached' };
    }
  };

  const plan = async () => {
    const deployments = await repo.listDeployments();
    const names = new Map(deployments.map((d) => [d.id, d.name]));
    const held = new Map<string, string>();
    for (const a of await repo.listPortAllocations({})) {
      if (a.port === facts.get(a.nodeId)?.game) held.set(a.nodeId, names.get(a.deploymentId) ?? 'another server');
    }
    return planCluster(await repo.listNodes(), await repo.listProxyRoutes(), deployments, facts, held);
  };

  const run = async (switchedOff: string[], refresh: boolean): Promise<SyncOutcome> => {
    const nodes = await repo.listNodes();
    const withProxy = nodes.filter((n) => n.proxyRole !== 'off');
    // Each proxy's forwarding port and address, from its agent, before anyone
    // is sent there — asked again on a refresh, so a changed address is followed.
    await Promise.all(withProxy.filter((n) => refresh || !facts.get(n.id)?.forward).map((n) => status(n.id)));
    const { states } = await plan();
    const outcomes: SyncOutcome['nodes'] = [];
    const tell = async (node: NodeRecord, state: ProxyState) => outcomes.push({ id: node.id, name: node.name, ...(await put(node.id, state)) });

    const off: ProxyState = { role: 'off', lanRanges: DEFAULT_LAN_RANGES, entryAddresses: [], entryPorts: [], routes: [], remoteRoutes: [], gameRoutes: [], remoteGameRoutes: [] };
    await Promise.all(nodes.filter((n) => n.proxyRole === 'off' && switchedOff.includes(n.id)).map((n) => tell(n, off)));
    // The nodes requests are forwarded to first, so their forwarding routers
    // exist by the time an entry node starts sending there.
    await Promise.all(withProxy.filter((n) => n.proxyRole === 'internal').map((n) => tell(n, states.get(n.id)!)));
    await Promise.all(withProxy.filter((n) => n.proxyRole === 'entry').map((n) => tell(n, states.get(n.id)!)));
    return { ok: outcomes.every((o) => o.ok), nodes: outcomes };
  };

  return {
    syncCluster(opts = {}) {
      const next = queue.then(() =>
        run(opts.switchedOff ?? [], opts.refresh ?? false).catch((err): SyncOutcome => ({ ok: false, nodes: [{ id: '', name: 'cluster', ok: false, error: err instanceof Error ? err.message : String(err) }] }))
      );
      queue = next;
      return next;
    },
    forget(nodeId) {
      facts.delete(nodeId);
    },
    factsOf: (nodeId) => facts.get(nodeId),
    status,
    plan,
    addressOf: (node) => nodeAddress(node, facts.get(node.id)),
  };
}

/** A sync that went wrong somewhere, said once per node in the server log. */
export function logSyncProblems(outcome: SyncOutcome): void {
  for (const n of outcome.nodes) if (!n.ok) console.warn(`[Orchestrator] Reverse proxy on node ${n.name}: ${n.error}`);
}

/**
 * `/nodes/:id/proxy` and `/deployments/:id/routes`. Mount after the deployment
 * router, so the per-server access guard has already answered 404 to anyone
 * without access to the server. Every route here is administrators only.
 */
export function createProxyRouter(deps: {
  repo: Repository;
  sync: ProxySync;
  /** Host ports other containers publish on a node. Fails open (empty) when its agent cannot say. */
  hostPortsInUse?: (nodeId: string) => Promise<ExternalPorts>;
}): Router {
  const { repo, sync } = deps;
  const hostPortsInUse = deps.hostPortsInUse ?? (async () => new Map());
  const router = Router();
  const findNode = async (id: string) => (await repo.listNodes()).find((n) => n.id === id) ?? null;

  /** The first of `ports` that cannot be an entry port on `node`, said why; null when all are free. */
  const busyOn = async (node: NodeRecord, ports: number[]): Promise<string | null> => {
    if (!ports.length) return null;
    if (!sync.factsOf(node.id)) await sync.status(node.id);
    const names = new Map((await repo.listDeployments()).map((d) => [d.id, d.name]));
    const servers = new Map((await repo.listPortAllocations({ nodeId: node.id })).map((a) => [a.port, names.get(a.deploymentId) ?? 'another server']));
    const on: NodePorts = { node, facts: sync.factsOf(node.id), servers, external: await hostPortsInUse(node.id) };
    for (const port of ports) {
      const problem = entryPortBusy(port, on);
      if (problem) return problem;
    }
    return null;
  };

  /** Every route of the platform with whether it is a Minecraft one and its server's name, for `domainConflict`. */
  const routesForConflict = async (exceptRouteId?: string) => {
    const deployments = new Map((await repo.listDeployments()).map((d) => [d.id, d]));
    return (await repo.listProxyRoutes())
      .filter((r) => r.id !== exceptRouteId)
      .map((r) => ({ domain: r.domain, entryPort: r.entryPort, game: isMinecraftPort(deployments.get(r.deploymentId)?.type, r.containerPort), serverName: deployments.get(r.deploymentId)?.name ?? null }));
  };

  /**
   * Why a route cannot answer on `port`, or null. A port no other route uses
   * yet is opened on every entry node, so it must be free on each — a taken one
   * would keep that node's Traefik, and every domain on it, from starting —
   * and the cluster holds at most MAX_EXTRA_ENTRY_PORTS of them.
   */
  const newPortProblem = async (port: number, others: { entryPort: number; game: boolean }[]): Promise<string | null> => {
    const inUse = extraEntryPorts(others);
    if (port === HTTP_ENTRY || port === HTTPS_ENTRY || inUse.includes(port)) return null;
    if (inUse.length >= MAX_EXTRA_ENTRY_PORTS) return `the cluster's domains already use ${MAX_EXTRA_ENTRY_PORTS} ports besides 80 and 443, the most it opens`;
    for (const node of (await repo.listNodes()).filter((n) => n.proxyRole === 'entry')) {
      const busy = await busyOn(node, [port]);
      if (busy) return `${busy} — every entry node opens the ports domains use`;
    }
    return null;
  };
  const nodeView = (node: NodeRecord) => ({
    role: node.proxyRole,
    /** The address an administrator typed, which wins; null to use the detected one. */
    address: node.proxyAddress,
    /** The address in use and where it came from, or null when none could be found. */
    effectiveAddress: sync.addressOf(node),
    lanRanges: node.proxyLanRanges ?? DEFAULT_LAN_RANGES,
    lanRangesAreDefault: node.proxyLanRanges === null,
    connection: node.connection,
  });

  // The whole cluster at once, for the panel's Proxy tab: every node's proxy
  // (its agent asked in parallel, each with its own short timeout) and every
  // domain with where it answers.
  router.get('/proxy', requirePlatformAdmin, async (_req: Request, res: Response) => {
    const nodes = await repo.listNodes();
    const deployments = await repo.listDeployments();
    const byDeployment = new Map(deployments.map((d) => [d.id, d]));
    const nodeName = new Map(nodes.map((n) => [n.id, n.name]));
    // The agents first: what they say (forwarding port, the machine's address) goes into the plan.
    const agents = await Promise.all(nodes.map((n) => sync.status(n.id)));
    const plan = await sync.plan();
    const routes = (await repo.listProxyRoutes()).map((r) => {
      const d = byDeployment.get(r.deploymentId);
      const game = isMinecraftPort(d?.type, r.containerPort);
      const reach = (game ? plan.gameReach : plan.reach).get(r.deploymentId) ?? plan.reach.get(r.deploymentId);
      const nodeId = d?.nodeId ?? null;
      const gamePort = gamePortProblem(d?.type, r.containerPort);
      return {
        ...r,
        serverName: d?.name ?? null,
        game,
        node: nodeId ? { id: nodeId, name: nodeName.get(nodeId) ?? nodeId } : null,
        entryNodeIds: gamePort ? [] : reach?.entryNodeIds ?? [],
        problem: gamePort ?? reach?.problem ?? null,
      };
    });
    return res.json({
      nodes: nodes.map((n, i) => ({ id: n.id, name: n.name, ...nodeView(n), gameBlocked: plan.gameBlocked.get(n.id) ?? null, agent: agents[i] })),
      // Grouped by domain on the panel, each domain's routes by port.
      routes: routes.sort((a, b) => a.domain.localeCompare(b.domain) || a.entryPort - b.entryPort),
      // The extra ports the domains use: every entry node opens them, and a router must forward them.
      entryPorts: extraEntryPorts(routes),
    });
  });

  router.get('/nodes/:id/proxy', requirePlatformAdmin, async (req: Request, res: Response) => {
    const node = await findNode(req.params.id);
    if (!node) return res.status(404).json({ error: 'node not found' });
    const here = new Map((await repo.listDeployments()).filter((d) => d.nodeId === node.id).map((d) => [d.id, d.name]));
    const routes = (await repo.listProxyRoutes())
      .filter((r) => here.has(r.deploymentId))
      .map((r) => ({ ...r, serverName: here.get(r.deploymentId) ?? null }))
      .sort((a, b) => a.domain.localeCompare(b.domain) || a.entryPort - b.entryPort);
    const entryNodes = (await repo.listNodes()).filter((n) => n.proxyRole === 'entry').map((n) => ({ id: n.id, name: n.name, address: sync.addressOf(n)?.address ?? null }));
    const agent = await sync.status(node.id);
    return res.json({ ...nodeView(node), routes, entryNodes, agent });
  });

  router.patch('/nodes/:id/proxy', requirePlatformAdmin, async (req: Request, res: Response) => {
    const node = await findNode(req.params.id);
    if (!node) return res.status(404).json({ error: 'node not found' });
    const { role, address, lanRanges } = req.body ?? {};
    if (role !== undefined && !(PROXY_ROLES as unknown[]).includes(role)) return res.status(400).json({ error: 'role must be off, entry or internal' });
    let proxyAddress: string | null | undefined;
    if (address !== undefined) {
      const parsed = parseProxyAddress(address);
      if ('error' in parsed) return res.status(400).json({ error: parsed.error });
      proxyAddress = parsed.address;
    }
    let ranges: string[] | null | undefined;
    if (lanRanges !== undefined) {
      const parsed = parseLanRanges(lanRanges);
      if ('error' in parsed) return res.status(400).json({ error: parsed.error });
      ranges = parsed.ranges;
    }
    // No address is needed here: it is detected, and a node none can be found
    // for is shown as such on the Proxy tab. A typed one is checked, and unique.
    if (proxyAddress && (await repo.listNodes()).some((n) => n.id !== node.id && n.proxyAddress === proxyAddress)) {
      return res.status(409).json({ error: `another node already has ${proxyAddress} as its address` });
    }
    // An entry node opens every port the domains use: one taken here would keep its Traefik from starting.
    if (role === 'entry' && node.proxyRole !== 'entry') {
      const deployments = new Map((await repo.listDeployments()).map((d) => [d.id, d.type]));
      const ports = extraEntryPorts((await repo.listProxyRoutes()).map((r) => ({ entryPort: r.entryPort, game: isMinecraftPort(deployments.get(r.deploymentId), r.containerPort) })));
      const busy = await busyOn(node, ports);
      if (busy) return res.status(409).json({ error: `${busy} — an entry node opens every port the domains use; free it or move those domains off it first` });
    }

    const saved = await repo.registerNode({ id: node.id, proxyRole: role, proxyAddress, proxyLanRanges: ranges });
    const outcome = await sync.syncCluster({ switchedOff: node.proxyRole !== 'off' && saved.proxyRole === 'off' ? [node.id] : [] });
    return res.json({ ...nodeView(saved), sync: outcome });
  });

  /** Where a server's domains answer from, for the panel: its node, the entry nodes that serve them, and what is in the way. */
  const reachOf = async (deploymentId: string, nodeId: string | null) => {
    const nodes = await repo.listNodes();
    const node = nodeId ? nodes.find((n) => n.id === nodeId) : undefined;
    const entries = nodes.filter((n) => n.proxyRole === 'entry');
    const plan = await sync.plan();
    const found = [plan.reach.get(deploymentId), plan.gameReach.get(deploymentId)].filter((x): x is RouteReach => Boolean(x));
    const serves = new Set(found.flatMap((x) => x.entryNodeIds));
    return {
      node: node ? { id: node.id, name: node.name, role: node.proxyRole } : null,
      entryNodes: entries.map((n) => ({ id: n.id, name: n.name, address: sync.addressOf(n)?.address ?? null, serves: serves.has(n.id) })),
      problem: found.find((x) => x.problem)?.problem ?? null,
    };
  };

  router.get('/deployments/:id/routes', requirePlatformAdmin, async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const routes = (await repo.listProxyRoutes(detail.id))
      .map((r) => ({ ...r, game: isMinecraftPort(detail.type, r.containerPort), gamePortProblem: gamePortProblem(detail.type, r.containerPort) }))
      .sort((a, b) => a.domain.localeCompare(b.domain) || a.entryPort - b.entryPort);
    // The ports other servers' routes hold on these domains, so the panel can say which are taken.
    const domains = new Set(routes.map((r) => r.domain));
    const elsewhere = (await routesForConflict())
      .filter((r) => domains.has(r.domain) && !routes.some((own) => own.domain === r.domain && own.entryPort === r.entryPort))
      .map((r) => ({ domain: r.domain, entryPort: r.entryPort, serverName: r.serverName }));
    return res.json({ routes, elsewhere, ...(await reachOf(detail.id, detail.nodeId)) });
  });

  router.post('/deployments/:id/routes', requirePlatformAdmin, async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const input = parseRouteInput(req.body);
    if ('error' in input) return res.status(400).json({ error: input.error });
    const gamePort = gamePortProblem(detail.type, input.containerPort);
    if (gamePort) return res.status(400).json({ error: gamePort });
    const game = isMinecraftPort(detail.type, input.containerPort);
    // A Minecraft domain is carried by the game router, on no entry port: one route, stored on 80.
    const entries = game ? [DEFAULT_ENTRIES[0]] : input.entries;
    const others = await routesForConflict();
    const conflict = domainConflict(input.domain, game, entries.map((e) => e.entryPort), others);
    if (conflict) return res.status(409).json({ error: conflict });
    if (!game) {
      const problem = await newPortProblem(entries[0].entryPort, others);
      if (problem) return res.status(409).json({ error: problem });
    }
    const created: ProxyRouteRecord[] = [];
    try {
      for (const e of entries) {
        created.push(await repo.createProxyRoute({ deploymentId: detail.id, domain: input.domain, containerPort: input.containerPort, lanOnly: input.lanOnly, ...e, createdBy: principalOf(req).id }));
      }
    } catch (err) {
      // A new domain is both of its routes or neither.
      for (const r of created) await repo.deleteProxyRoute(r.id);
      if (err instanceof ProxyDomainTakenError) return res.status(409).json({ error: err.message });
      throw err;
    }
    const where = game ? '' : ` on ${created.map(entryText).join(' and ')}`;
    await repo.appendDeploymentEvent(detail.id, 'route', `${input.domain}${where} now goes to port ${input.containerPort}${input.lanOnly ? ' (LAN only)' : ''}`);
    return res.status(201).json({ route: created[0], routes: created, sync: await sync.syncCluster() });
  });

  router.patch('/deployments/:id/routes/:routeId', requirePlatformAdmin, async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const route = (await repo.listProxyRoutes(detail.id)).find((r) => r.id === req.params.routeId);
    if (!route) return res.status(404).json({ error: 'route not found' });
    const change = parseRouteChange(req.body, route);
    if ('error' in change) return res.status(400).json({ error: change.error });
    const containerPort = change.containerPort ?? route.containerPort;
    const gamePort = gamePortProblem(detail.type, containerPort);
    if (gamePort) return res.status(400).json({ error: gamePort });
    const game = isMinecraftPort(detail.type, containerPort);
    if (game) {
      // A Minecraft domain is on no entry port; it stays stored on 80.
      delete change.entryPort;
      delete change.tls;
      if (route.entryPort !== HTTP_ENTRY || route.tls) Object.assign(change, DEFAULT_ENTRIES[0]);
    }
    const entryPort = change.entryPort ?? route.entryPort;
    const others = await routesForConflict(route.id);
    const conflict = domainConflict(route.domain, game, [entryPort], others);
    if (conflict) return res.status(409).json({ error: conflict });
    if (!game && entryPort !== route.entryPort) {
      const problem = await newPortProblem(entryPort, others);
      if (problem) return res.status(409).json({ error: problem });
    }
    let updated: ProxyRouteRecord | null;
    try {
      updated = await repo.updateProxyRoute(route.id, change);
    } catch (err) {
      if (err instanceof ProxyDomainTakenError) return res.status(409).json({ error: err.message });
      throw err;
    }
    if (!updated) return res.status(404).json({ error: 'route not found' });
    const what = [
      updated.containerPort !== route.containerPort ? `port ${route.containerPort} → ${updated.containerPort}` : '',
      updated.lanOnly !== route.lanOnly ? (updated.lanOnly ? 'now LAN only' : 'now open to everyone') : '',
      updated.entryPort !== route.entryPort || updated.tls !== route.tls ? `${entryText(route)} → ${entryText(updated)}` : '',
    ].filter(Boolean);
    if (what.length) await repo.appendDeploymentEvent(detail.id, 'route', `${route.domain}${game ? '' : ` on ${entryText(route)}`}: ${what.join(', ')}`);
    return res.json({ route: updated, sync: await sync.syncCluster() });
  });

  router.delete('/deployments/:id/routes/:routeId', requirePlatformAdmin, async (req: Request, res: Response) => {
    const route = (await repo.listProxyRoutes(req.params.id)).find((r) => r.id === req.params.routeId);
    if (!route) return res.status(404).json({ error: 'route not found' });
    await repo.deleteProxyRoute(route.id);
    await repo.appendDeploymentEvent(route.deploymentId, 'route', `${route.domain} on ${entryText(route)} no longer goes to this server`);
    return res.json({ sync: await sync.syncCluster() });
  });

  return router;
}
