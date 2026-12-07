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
import { principalOf, requirePlatformPermission } from './auth.js';
import { getEgg } from './eggs.js';
import type { ExternalPorts } from './portAllocation.js';
import { ProxyDomainTakenError, ROUTE_PROTOCOLS, type DeploymentDetail, type NodeRecord, type ProxyRole, type ProxyRouteRecord, type Repository, type RouteProtocol } from './types.js';

/** Whether this is a Minecraft Java server's own port: the one kind of game that says which name it was told to connect to. */
export function isMinecraftPort(serverType: string | undefined, containerPort: number): boolean {
  const query = serverType ? getEgg(serverType)?.query : undefined;
  return query?.protocol === 'minecraft' && Number(query.port) === containerPort;
}

/**
 * Why a web route cannot reach this port: it is a game's own, which does not
 * speak HTTP. A game's other ports (a web map, web RCON) are fine, and so is
 * any port over Minecraft, TCP or UDP.
 */
export function gamePortProblem(serverType: string | undefined, containerPort: number, protocol: RouteProtocol): string | null {
  if (protocol !== 'http' && protocol !== 'https') return null;
  const egg = serverType ? getEgg(serverType) : null;
  if (!egg) return null;
  const game = [Object.values(egg.ports)[0], egg.query?.port].map((p) => Number(String(p ?? '').split('/')[0]));
  if (!game.includes(containerPort)) return null;
  const pick = isMinecraftPort(serverType, containerPort) ? 'Minecraft' : 'TCP or UDP';
  return `port ${containerPort} is ${egg.name}'s game port, which does not speak HTTP — route it as ${pick}`;
}

/** Routes in the order the panel shows them: by domain, then entry port, then protocol. */
export const byDomainAndPort = (a: { domain: string; entryPort: number; protocol: RouteProtocol }, b: { domain: string; entryPort: number; protocol: RouteProtocol }) =>
  a.domain.localeCompare(b.domain) || a.entryPort - b.entryPort || a.protocol.localeCompare(b.protocol);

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
/** Every entry node's Minecraft entry port: its game router's own, wherever the node publishes it. */
export const GAME_ENTRY = 25565;
/** What a domain made without an entry port starts out on (an older client): one route on each. */
export const DEFAULT_ENTRIES: { entryPort: number; protocol: RouteProtocol }[] = [
  { entryPort: HTTP_ENTRY, protocol: 'http' },
  { entryPort: HTTPS_ENTRY, protocol: 'https' },
];
/** Extra entry ports the cluster's routes may use in all, of every kind. The agent holds the same bound (node-agent proxy.ts). */
export const MAX_EXTRA_ENTRY_PORTS = 20;

const asPort = (raw: unknown): number | null => {
  const n = typeof raw === 'string' && /^[0-9]+$/.test(raw) ? Number(raw) : raw;
  return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535 ? (n as number) : null;
};

/** A route's protocol as people read it. */
export const PROTOCOL_LABELS: Record<RouteProtocol, string> = { http: 'HTTP', https: 'HTTPS', minecraft: 'Minecraft', tcp: 'TCP', udp: 'UDP' };

/** Routed by the name a client used: one entry port can carry many domains, each to its own server. */
export const isNameRouted = (protocol: RouteProtocol) => protocol !== 'tcp' && protocol !== 'udp';

/** What an entry port is, on one transport: a web port (HTTP and HTTPS share one), a Minecraft one, a TCP or a UDP one. */
export type PortKind = 'web' | 'minecraft' | 'tcp' | 'udp';
export const kindOf = (protocol: RouteProtocol): PortKind => (protocol === 'http' || protocol === 'https' ? 'web' : protocol);
/** UDP is its own socket; everything else is TCP underneath, so they share port numbers. */
const transportOf = (protocol: RouteProtocol) => (protocol === 'udp' ? 'udp' : 'tcp');

/**
 * An entry port and its protocol, as sent → checked, or why not. 80 is always
 * HTTP, 443 always HTTPS and 25565 always Minecraft (the entry nodes' own), so
 * the protocol may be left out for them; any other port must say. `tls` is what
 * a client from before protocols sent.
 */
export function parseEntry(rawPort: unknown, rawProtocol: unknown, rawTls?: unknown): { entryPort: number; protocol: RouteProtocol } | { error: string } {
  const entryPort = asPort(rawPort);
  if (entryPort === null) return { error: 'entryPort must be a port number' };
  let protocol = rawProtocol;
  if (protocol === undefined && typeof rawTls === 'boolean') protocol = rawTls ? 'https' : 'http';
  if (protocol !== undefined && !(ROUTE_PROTOCOLS as unknown[]).includes(protocol)) return { error: `protocol must be one of ${ROUTE_PROTOCOLS.join(', ')}` };
  const fixed: Record<number, RouteProtocol> = { [HTTP_ENTRY]: 'http', [HTTPS_ENTRY]: 'https', [GAME_ENTRY]: 'minecraft' };
  if (fixed[entryPort]) {
    if (protocol !== undefined && protocol !== fixed[entryPort]) return { error: `port ${entryPort} is always ${PROTOCOL_LABELS[fixed[entryPort]]}` };
    return { entryPort, protocol: fixed[entryPort] };
  }
  if (protocol === undefined) return { error: `say what port ${entryPort} speaks (protocol: ${ROUTE_PROTOCOLS.join(', ')})` };
  return { entryPort, protocol: protocol as RouteProtocol };
}

/** LAN only as sent, for that protocol: UDP cannot be held to the LAN (no proxy can check its source), so it is never LAN only. */
function parseLanOnly(raw: unknown, protocols: RouteProtocol[]): { lanOnly: boolean } | { error: string } {
  if (raw !== undefined && typeof raw !== 'boolean') return { error: 'lanOnly must be true or false' };
  if (protocols.includes('udp')) {
    if (raw === true) return { error: 'a UDP route cannot be LAN only — the proxy cannot check where UDP comes from' };
    return { lanOnly: false };
  }
  return { lanOnly: raw !== false };
}

/**
 * A new route's body → what to store, or why not. LAN only unless said
 * otherwise (UDP never). One entry port and protocol makes one route;
 * `tcp+udp` makes two on the same port, to the same server. Without an entry
 * port (an older client) it is :80 HTTP and :443 HTTPS.
 */
export function parseRouteInput(body: unknown): { domain: string; containerPort: number; lanOnly: boolean; entries: { entryPort: number; protocol: RouteProtocol }[] } | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const domain = parseDomain(b.domain);
  if ('error' in domain) return domain;
  const port = asPort(b.containerPort);
  if (port === null) return { error: 'containerPort must be a port number' };
  let entries = DEFAULT_ENTRIES.map((e) => ({ ...e }));
  if (b.entryPort !== undefined) {
    if (b.protocol === 'tcp+udp') {
      const entryPort = asPort(b.entryPort);
      if (entryPort === null) return { error: 'entryPort must be a port number' };
      const tcp = parseEntry(entryPort, 'tcp');
      if ('error' in tcp) return tcp;
      entries = [tcp, { entryPort, protocol: 'udp' }];
    } else {
      const entry = parseEntry(b.entryPort, b.protocol, b.tls);
      if ('error' in entry) return entry;
      entries = [entry];
    }
  } else if (b.protocol !== undefined || b.tls !== undefined) {
    return { error: 'a protocol goes with an entryPort' };
  }
  const lan = parseLanOnly(b.lanOnly, entries.map((e) => e.protocol));
  if ('error' in lan) return lan;
  return { domain: domain.domain, containerPort: port, lanOnly: lan.lanOnly, entries };
}

/** The extra entry ports the routes use, by what opens them. Every entry node opens these. */
export interface EntryPorts {
  /** Web ports besides 80 and 443 (Traefik). */
  web: number[];
  /** Minecraft ports besides 25565 (the game router). */
  game: number[];
  /** TCP and UDP routes' ports (Traefik). */
  streams: { port: number; protocol: 'tcp' | 'udp' }[];
}

/** Which extra entry ports routes use, once each, sorted. */
export function entryPortsOf(routes: { entryPort: number; protocol: RouteProtocol }[]): EntryPorts {
  const web = new Set<number>();
  const game = new Set<number>();
  const streams = new Map<string, { port: number; protocol: 'tcp' | 'udp' }>();
  for (const r of routes) {
    if (r.protocol === 'tcp' || r.protocol === 'udp') streams.set(`${r.entryPort}/${r.protocol}`, { port: r.entryPort, protocol: r.protocol });
    else if (r.protocol === 'minecraft') {
      if (r.entryPort !== GAME_ENTRY) game.add(r.entryPort);
    } else if (r.entryPort !== HTTP_ENTRY && r.entryPort !== HTTPS_ENTRY) web.add(r.entryPort);
  }
  const sorted = (x: Set<number>) => [...x].sort((a, b) => a - b);
  return { web: sorted(web), game: sorted(game), streams: [...streams.values()].sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol)) };
}

/** How many extra entry ports that is, toward MAX_EXTRA_ENTRY_PORTS. */
export const extraPortCount = (p: EntryPorts) => p.web.length + p.game.length + p.streams.length;

/** Every extra entry port as people read it, for a router that must forward them: "9000", "7777/udp". */
export function extraEntryPorts(routes: { entryPort: number; protocol: RouteProtocol }[]): string[] {
  const p = entryPortsOf(routes);
  return [...p.web.map(String), ...p.game.map(String), ...p.streams.map((x) => (x.protocol === 'udp' ? `${x.port}/udp` : String(x.port)))];
}

type ConflictRoute = { domain: string; entryPort: number; protocol: RouteProtocol; serverName: string | null };

/**
 * Why a route cannot be added (or changed to this) beside the others, or null.
 * Pure. On one transport an entry port is one kind — web, Minecraft or TCP —
 * and UDP is a kind of its own. A web or Minecraft port carries many domains,
 * once each; a TCP or UDP port goes to one server for every domain.
 */
export function routeConflict(candidate: { domain: string; entryPort: number; protocol: RouteProtocol }, others: ConflictRoute[]): string | null {
  const kind = kindOf(candidate.protocol);
  for (const o of others) {
    if (o.entryPort !== candidate.entryPort || transportOf(o.protocol) !== transportOf(candidate.protocol)) continue;
    const who = o.serverName ?? 'another server';
    const theirs = kindOf(o.protocol);
    if (theirs !== kind) {
      return `port ${o.entryPort} is already a ${theirs === 'web' ? 'web' : PROTOCOL_LABELS[o.protocol]} port (${o.domain} → ${who}) — one port speaks one kind`;
    }
    if (kind === 'tcp' || kind === 'udp') {
      return `port ${o.entryPort} ${PROTOCOL_LABELS[o.protocol]} already goes to ${who} (as ${o.domain}) — a ${PROTOCOL_LABELS[o.protocol]} port reaches one server whatever the name, so pick another port`;
    }
    if (o.domain === candidate.domain) return `${o.domain} already goes to ${who} on port ${o.entryPort}`;
  }
  return null;
}

/** A route's entry port as people read it: ":443 HTTPS", ":7777 UDP". */
export const entryText = (r: { entryPort: number; protocol: RouteProtocol }) => `:${r.entryPort} ${PROTOCOL_LABELS[r.protocol]}`;

/** The host port a server publishes `containerPort` on for `protocol`, from its port map (`{ host: "container[/tcp|udp|tcp+udp]" }`), or null. */
export function publishedHostPort(ports: Record<string, string> | undefined, containerPort: number, protocol: 'tcp' | 'udp'): number | null {
  for (const [host, container] of Object.entries(ports ?? {})) {
    const [port, proto = 'tcp'] = String(container).split('/');
    if (Number(port) === containerPort && proto.split('+').includes(protocol)) return asPort(host);
  }
  return null;
}

export type RouteChange = { containerPort?: number; lanOnly?: boolean; entryPort?: number; protocol?: RouteProtocol };

/**
 * A change to an existing route: its container port, who may use it, and its
 * entry port and protocol. The domain is what the route *is* — DNS,
 * certificates and links point at it — so another name is a new route, not an
 * edit. `current` is the route as it is, so a new port's protocol can follow it.
 */
export function parseRouteChange(body: unknown, current?: { entryPort: number; protocol: RouteProtocol }): RouteChange | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.domain !== undefined) return { error: 'the domain of a route cannot be changed — add the new one and remove this one' };
  const out: RouteChange = {};
  if (b.containerPort !== undefined) {
    const port = asPort(b.containerPort);
    if (port === null) return { error: 'containerPort must be a port number' };
    out.containerPort = port;
  }
  if (b.entryPort !== undefined || b.protocol !== undefined || b.tls !== undefined) {
    const port = b.entryPort ?? current?.entryPort;
    const fixed = [HTTP_ENTRY, HTTPS_ENTRY, GAME_ENTRY].includes(asPort(port) ?? 0);
    // A new port alone keeps the route's protocol where that is allowed; 80, 443 and 25565 decide for themselves.
    const protocol = b.protocol ?? (b.tls !== undefined || fixed ? undefined : current?.protocol);
    const entry = parseEntry(port, protocol, b.tls);
    if ('error' in entry) return entry;
    if (!current || entry.entryPort !== current.entryPort) out.entryPort = entry.entryPort;
    if (!current || entry.protocol !== current.protocol) out.protocol = entry.protocol;
  }
  if (b.lanOnly !== undefined || out.protocol === 'udp') {
    const lan = parseLanOnly(b.lanOnly, [out.protocol ?? current?.protocol ?? 'http']);
    if ('error' in lan) return lan;
    if (b.lanOnly !== undefined || out.protocol === 'udp') out.lanOnly = lan.lanOnly;
  }
  if (Object.keys(out).length === 0) return { error: 'nothing to change: send containerPort, lanOnly, entryPort, protocol or a mix' };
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

type StreamRoute = { domain: string; deploymentId: string; containerPort: number; lanOnly: boolean; entryPort: number; protocol: 'tcp' | 'udp' };

type RemoteStreamRoute = { domain: string; address: string; port: number; lanOnly: boolean; entryPort: number; protocol: 'tcp' | 'udp' };

/** The whole picture one node's agent is handed (node-agent proxy.ts checks it again). */
export interface ProxyState {
  role: ProxyRole;
  lanRanges: string[];
  /** The entry nodes' addresses: the only sources this node's forwarding port answers. */
  entryAddresses: string[];
  /** The extra web entry ports the cluster's routes use; an entry node opens them. */
  entryPorts: number[];
  /** Web domains of servers on this node. */
  routes: Route[];
  /** On an entry node: web domains of servers on other nodes, and where their node's proxy is. */
  remoteRoutes: RemoteRoute[];
  /** The same two for Minecraft servers, which a router of their own carries; `entryPort` is 25565 or one of `gamePorts`. */
  gameRoutes: Route[];
  remoteGameRoutes: RemoteRoute[];
  /** The extra Minecraft entry ports (not 25565); an entry node's game router opens them. */
  gamePorts: number[];
  /** On an entry node: TCP and UDP routes to its own servers, and to other nodes' at the host port they publish. */
  streamRoutes: StreamRoute[];
  remoteStreamRoutes: RemoteStreamRoute[];
}

/** Where a server's routes of one kind can be reached from, or why not everywhere. */
export interface RouteReach {
  /** The node the server is placed on. */
  nodeId: string | null;
  /** The entry nodes that answer for them. */
  entryNodeIds: string[];
  /** Why some or all entry nodes cannot; null when every one can. */
  problem: string | null;
}

export interface ClusterPlan {
  /** What each node with a proxy is handed. */
  states: Map<string, ProxyState>;
  /** Per route id. */
  routeReach: Map<string, RouteReach>;
  /** Per server: every one of its routes' reach put together. */
  reach: Map<string, RouteReach>;
  /** Per node, why no Minecraft route can work there. */
  gameBlocked: Map<string, string>;
}

const NO_ENTRY = 'no node is an entry node yet — make one on the Proxy tab';

/**
 * What every proxy in the cluster should be doing. Pure.
 *
 * `facts` holds what each node's agent reported (its forwarding port, the
 * machine's address); a node without a forwarding port cannot be forwarded to yet.
 */
export function planCluster(
  nodes: NodeRecord[],
  routes: ProxyRouteRecord[],
  deployments: (Pick<DeploymentDetail, 'id' | 'nodeId'> & { type?: string; ports?: Record<string, string>; name?: string })[],
  facts: ReadonlyMap<string, AgentFacts>,
  /** Per node, the server that publishes the Minecraft router's port there. */
  gamePortHeldBy: ReadonlyMap<string, string> = new Map()
): ClusterPlan {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const deploymentOf = new Map(deployments.map((d) => [d.id, d]));
  const ports = entryPortsOf(routes);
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
    states.set(node.id, {
      role: node.proxyRole,
      lanRanges: node.proxyLanRanges ?? DEFAULT_LAN_RANGES,
      entryAddresses,
      entryPorts: ports.web,
      routes: [],
      remoteRoutes: [],
      gameRoutes: [],
      remoteGameRoutes: [],
      gamePorts: ports.game,
      streamRoutes: [],
      remoteStreamRoutes: [],
    });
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

  const routeReach = new Map<string, RouteReach>();
  // By domain, then port: the same picture every time, so an agent rewrites nothing it need not.
  for (const route of [...routes].sort((a, b) => a.domain.localeCompare(b.domain) || a.entryPort - b.entryPort || a.protocol.localeCompare(b.protocol))) {
    const deployment = deploymentOf.get(route.deploymentId);
    const nodeId = deployment?.nodeId ?? null;
    const node = nodeId ? byId.get(nodeId) : undefined;
    const set = (serving: string[], problem: string | null) => routeReach.set(route.id, { nodeId: node?.id ?? null, entryNodeIds: serving, problem });
    if (!node) {
      set([], 'this server is not placed on a node');
      continue;
    }
    if (node.proxyRole === 'off') {
      set([], `the reverse proxy is off on ${node.name}`);
      continue;
    }
    const blocked = unreachable(node);
    const base = { domain: route.domain, lanOnly: route.lanOnly, entryPort: route.entryPort };

    if (route.protocol === 'minecraft') {
      const r: Route = { ...base, deploymentId: route.deploymentId, containerPort: route.containerPort, tls: false };
      const own = gameBlocked.get(node.id);
      if (!own) states.get(node.id)!.gameRoutes.push(r);
      const serving: string[] = [];
      let why: string | null = entries.length ? null : NO_ENTRY;
      for (const entry of entries) {
        const problem = own ?? gameBlocked.get(entry.id) ?? (entry.id === node.id ? null : blocked);
        if (!problem && entry.id !== node.id) {
          states.get(entry.id)!.remoteGameRoutes.push({ ...base, address: addressOf(node)!, port: facts.get(node.id)!.game!, tls: false });
        }
        // Told, but its router could not start: it is tried again on the next sync.
        const failing = problem ?? facts.get(node.id)?.gameProblem ?? facts.get(entry.id)?.gameProblem ?? null;
        if (failing) why ??= failing;
        else serving.push(entry.id);
      }
      set(serving, why);
      continue;
    }

    if (route.protocol === 'tcp' || route.protocol === 'udp') {
      // No name to forward on: an entry node sends straight to the server, here
      // over its proxy network, on another node at the host port it publishes.
      const protocol = route.protocol;
      const hostPort = publishedHostPort(deployment?.ports, route.containerPort, protocol);
      const label = PROTOCOL_LABELS[protocol];
      const serving: string[] = [];
      let why: string | null = entries.length ? null : NO_ENTRY;
      for (const entry of entries) {
        if (entry.id === node.id) {
          states.get(entry.id)!.streamRoutes.push({ ...base, deploymentId: route.deploymentId, containerPort: route.containerPort, protocol });
          serving.push(entry.id);
          continue;
        }
        const problem =
          node.connection === 'outbound'
            ? `${node.name} is behind NAT (its agent dials in), so the entry nodes cannot reach its servers`
            : !addressOf(node)
              ? `no address could be found for ${node.name} — type one on the Proxy tab`
              : !hostPort
                ? `${deployment?.name ?? 'this server'} is on ${node.name}, and publishes no ${label} host port for ${route.containerPort} there — an entry node reaches a server on another node at the port it publishes`
                : null;
        if (problem) {
          why ??= problem;
          continue;
        }
        states.get(entry.id)!.remoteStreamRoutes.push({ ...base, address: addressOf(node)!, port: hostPort!, protocol });
        serving.push(entry.id);
      }
      set(serving, why);
      continue;
    }

    const r: Route = { ...base, deploymentId: route.deploymentId, containerPort: route.containerPort, tls: route.protocol === 'https' };
    states.get(node.id)!.routes.push(r);
    const serving: string[] = [];
    for (const entry of entries) {
      if (entry.id === node.id) {
        serving.push(entry.id);
      } else if (!blocked) {
        states.get(entry.id)!.remoteRoutes.push({ ...base, address: addressOf(node)!, port: facts.get(node.id)!.forward!, tls: r.tls });
        serving.push(entry.id);
      }
    }
    let problem: string | null = null;
    if (!entries.length) problem = NO_ENTRY;
    else if (serving.length < entries.length) problem = serving.length ? `only ${node.name} answers for it: ${blocked}` : blocked;
    set(serving, problem);
  }

  // Per server: the entry nodes that answer for all of its routes, and the first thing in the way.
  const reach = new Map<string, RouteReach>();
  for (const route of routes) {
    const one = routeReach.get(route.id)!;
    const seen = reach.get(route.deploymentId);
    if (!seen) reach.set(route.deploymentId, { ...one, entryNodeIds: [...one.entryNodeIds] });
    else reach.set(route.deploymentId, { nodeId: seen.nodeId, entryNodeIds: seen.entryNodeIds.filter((id) => one.entryNodeIds.includes(id)), problem: seen.problem ?? one.problem });
  }
  return { states, routeReach, reach, gameBlocked };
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
export function entryPortBusy(port: number, on: NodePorts, protocol: RouteProtocol = 'http'): string | null {
  // The proxy's own ports are TCP: a UDP port takes none of them.
  const own: [number | null | undefined, string][] = protocol === 'udp' ? [] : [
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
  if (other && !/nexusinfra-(proxy|games)/.test(other)) return `port ${port} on ${on.node.name} is in use by ${other} (not managed by NexusInfra)`;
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
    const routes = await repo.listProxyRoutes();
    // A TCP or UDP route to another node goes to the host port its server publishes: those servers' port maps.
    const streamed = new Set(routes.filter((r) => !isNameRouted(r.protocol)).map((r) => r.deploymentId));
    const ports = new Map<string, Record<string, string>>();
    for (const id of streamed) {
      const detail = await repo.getDeployment(id);
      if (detail) ports.set(id, detail.ports);
    }
    return planCluster(await repo.listNodes(), routes, deployments.map((d) => ({ ...d, ports: ports.get(d.id) })), facts, held);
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

    const off: ProxyState = {
      role: 'off',
      lanRanges: DEFAULT_LAN_RANGES,
      entryAddresses: [],
      entryPorts: [],
      routes: [],
      remoteRoutes: [],
      gameRoutes: [],
      remoteGameRoutes: [],
      gamePorts: [],
      streamRoutes: [],
      remoteStreamRoutes: [],
    };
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
  const busyOn = async (node: NodeRecord, ports: { port: number; protocol: RouteProtocol }[]): Promise<string | null> => {
    if (!ports.length) return null;
    if (!sync.factsOf(node.id)) await sync.status(node.id);
    const names = new Map((await repo.listDeployments()).map((d) => [d.id, d.name]));
    const servers = new Map((await repo.listPortAllocations({ nodeId: node.id })).map((a) => [a.port, names.get(a.deploymentId) ?? 'another server']));
    const on: NodePorts = { node, facts: sync.factsOf(node.id), servers, external: await hostPortsInUse(node.id) };
    for (const { port, protocol } of ports) {
      const problem = entryPortBusy(port, on, protocol);
      if (problem) return problem;
    }
    return null;
  };

  /** The extra entry ports the routes use, each with a protocol of its kind, for `busyOn`. */
  const extraPortList = (p: EntryPorts): { port: number; protocol: RouteProtocol }[] => [
    ...p.web.map((port) => ({ port, protocol: 'http' as const })),
    ...p.game.map((port) => ({ port, protocol: 'minecraft' as const })),
    ...p.streams.map((x) => ({ port: x.port, protocol: x.protocol })),
  ];

  /** Every route of the platform with its server's name, for `routeConflict`. */
  const routesForConflict = async (exceptRouteIds: string[] = []) => {
    const names = new Map((await repo.listDeployments()).map((d) => [d.id, d.name]));
    return (await repo.listProxyRoutes())
      .filter((r) => !exceptRouteIds.includes(r.id))
      .map((r) => ({ domain: r.domain, entryPort: r.entryPort, protocol: r.protocol, serverName: names.get(r.deploymentId) ?? null }));
  };

  /**
   * Why a route cannot answer on `port` with `protocol`, or null. A port no
   * other route of its kind uses yet is opened on every entry node, so it must
   * be free on each — a taken one would keep that node's proxy, and every
   * domain on it, from starting — and the cluster holds at most
   * MAX_EXTRA_ENTRY_PORTS of them, of every kind together.
   */
  const newPortProblem = async (port: number, protocol: RouteProtocol, others: { entryPort: number; protocol: RouteProtocol }[]): Promise<string | null> => {
    if ([HTTP_ENTRY, HTTPS_ENTRY, GAME_ENTRY].includes(port)) return null;
    const before = entryPortsOf(others);
    const after = entryPortsOf([...others, { entryPort: port, protocol }]);
    if (extraPortCount(after) === extraPortCount(before)) return null;
    if (extraPortCount(after) > MAX_EXTRA_ENTRY_PORTS) return `the cluster's routes already use ${MAX_EXTRA_ENTRY_PORTS} ports besides 80, 443 and 25565, the most it opens`;
    for (const node of (await repo.listNodes()).filter((n) => n.proxyRole === 'entry')) {
      const busy = await busyOn(node, [{ port, protocol }]);
      if (busy) return `${busy} — every entry node opens the ports routes use`;
    }
    return null;
  };

  /** Why `entries` cannot be routes for this server beside `others`, or null: a game's port over HTTP, a clash, or a port that cannot open. */
  const entriesProblem = async (
    serverType: string | undefined,
    domain: string,
    containerPort: number,
    entries: { entryPort: number; protocol: RouteProtocol }[],
    others: ConflictRoute[]
  ): Promise<{ status: number; error: string } | null> => {
    for (const e of entries) {
      const game = gamePortProblem(serverType, containerPort, e.protocol);
      if (game) return { status: 400, error: game };
      const conflict = routeConflict({ domain, ...e }, others);
      if (conflict) return { status: 409, error: conflict };
      const problem = await newPortProblem(e.entryPort, e.protocol, others);
      if (problem) return { status: 409, error: problem };
      others = [...others, { domain, ...e, serverName: null }];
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
  // route with where it answers.
  router.get('/proxy', requirePlatformPermission('proxy.view'), async (_req: Request, res: Response) => {
    const nodes = await repo.listNodes();
    const deployments = await repo.listDeployments();
    const byDeployment = new Map(deployments.map((d) => [d.id, d]));
    const nodeName = new Map(nodes.map((n) => [n.id, n.name]));
    // The agents first: what they say (forwarding port, the machine's address) goes into the plan.
    const agents = await Promise.all(nodes.map((n) => sync.status(n.id)));
    const plan = await sync.plan();
    const routes = (await repo.listProxyRoutes()).map((r) => {
      const d = byDeployment.get(r.deploymentId);
      const reach = plan.routeReach.get(r.id);
      const nodeId = d?.nodeId ?? null;
      const gamePort = gamePortProblem(d?.type, r.containerPort, r.protocol);
      return {
        ...r,
        serverName: d?.name ?? null,
        node: nodeId ? { id: nodeId, name: nodeName.get(nodeId) ?? nodeId } : null,
        entryNodeIds: gamePort ? [] : reach?.entryNodeIds ?? [],
        problem: gamePort ?? reach?.problem ?? null,
      };
    });
    return res.json({
      nodes: nodes.map((n, i) => ({ id: n.id, name: n.name, ...nodeView(n), gameBlocked: plan.gameBlocked.get(n.id) ?? null, agent: agents[i] })),
      // Grouped by domain on the panel, each domain's routes by port.
      routes: routes.sort(byDomainAndPort),
      // The extra ports the routes use: every entry node opens them, and a router must forward them.
      entryPorts: extraEntryPorts(routes),
    });
  });

  router.get('/nodes/:id/proxy', requirePlatformPermission('proxy.view'), async (req: Request, res: Response) => {
    const node = await findNode(req.params.id);
    if (!node) return res.status(404).json({ error: 'node not found' });
    const here = new Map((await repo.listDeployments()).filter((d) => d.nodeId === node.id).map((d) => [d.id, d.name]));
    const routes = (await repo.listProxyRoutes())
      .filter((r) => here.has(r.deploymentId))
      .map((r) => ({ ...r, serverName: here.get(r.deploymentId) ?? null }))
      .sort(byDomainAndPort);
    const entryNodes = (await repo.listNodes()).filter((n) => n.proxyRole === 'entry').map((n) => ({ id: n.id, name: n.name, address: sync.addressOf(n)?.address ?? null }));
    const agent = await sync.status(node.id);
    return res.json({ ...nodeView(node), routes, entryNodes, agent });
  });

  router.patch('/nodes/:id/proxy', requirePlatformPermission('proxy.manage'), async (req: Request, res: Response) => {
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
      const busy = await busyOn(node, extraPortList(entryPortsOf(await repo.listProxyRoutes())));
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
    const found = plan.reach.get(deploymentId);
    const serves = new Set(found?.entryNodeIds ?? []);
    return {
      node: node ? { id: node.id, name: node.name, role: node.proxyRole } : null,
      entryNodes: entries.map((n) => ({ id: n.id, name: n.name, address: sync.addressOf(n)?.address ?? null, serves: serves.has(n.id) })),
      problem: found?.problem ?? null,
      routeReach: plan.routeReach,
    };
  };

  router.get('/deployments/:id/routes', requirePlatformPermission('proxy.view'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const { routeReach, ...reach } = await reachOf(detail.id, detail.nodeId);
    const routes = (await repo.listProxyRoutes(detail.id))
      .map((r) => ({ ...r, gamePortProblem: gamePortProblem(detail.type, r.containerPort, r.protocol), problem: routeReach.get(r.id)?.problem ?? null }))
      .sort(byDomainAndPort);
    // The ports other servers' routes hold on these domains, and every TCP/UDP port (those hold the port for every name), so the panel can say which are taken.
    const domains = new Set(routes.map((r) => r.domain));
    const elsewhere = (await routesForConflict(routes.map((r) => r.id)))
      .filter((r) => domains.has(r.domain) || !isNameRouted(r.protocol))
      .map((r) => ({ domain: r.domain, entryPort: r.entryPort, protocol: r.protocol, serverName: r.serverName }));
    return res.json({ routes, elsewhere, ...reach });
  });

  router.post('/deployments/:id/routes', requirePlatformPermission('proxy.manage'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const input = parseRouteInput(req.body);
    if ('error' in input) return res.status(400).json({ error: input.error });
    const problem = await entriesProblem(detail.type, input.domain, input.containerPort, input.entries, await routesForConflict());
    if (problem) return res.status(problem.status).json({ error: problem.error });
    const created: ProxyRouteRecord[] = [];
    try {
      for (const e of input.entries) {
        created.push(await repo.createProxyRoute({ deploymentId: detail.id, domain: input.domain, containerPort: input.containerPort, lanOnly: input.lanOnly, ...e, createdBy: principalOf(req).id }));
      }
    } catch (err) {
      // Routes made together are all there or none.
      for (const r of created) await repo.deleteProxyRoute(r.id);
      if (err instanceof ProxyDomainTakenError) return res.status(409).json({ error: err.message });
      throw err;
    }
    await repo.appendDeploymentEvent(detail.id, 'route', `${input.domain} on ${created.map(entryText).join(' and ')} now goes to port ${input.containerPort}${input.lanOnly ? ' (LAN only)' : ''}`);
    return res.status(201).json({ route: created[0], routes: created, sync: await sync.syncCluster() });
  });

  router.patch('/deployments/:id/routes/:routeId', requirePlatformPermission('proxy.manage'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const route = (await repo.listProxyRoutes(detail.id)).find((r) => r.id === req.params.routeId);
    if (!route) return res.status(404).json({ error: 'route not found' });
    const change = parseRouteChange(req.body, route);
    if ('error' in change) return res.status(400).json({ error: change.error });
    const next = { entryPort: change.entryPort ?? route.entryPort, protocol: change.protocol ?? route.protocol };
    const others = await routesForConflict([route.id]);
    const problem = await entriesProblem(detail.type, route.domain, change.containerPort ?? route.containerPort, [next], others);
    if (problem) return res.status(problem.status).json({ error: problem.error });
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
      updated.entryPort !== route.entryPort || updated.protocol !== route.protocol ? `${entryText(route)} → ${entryText(updated)}` : '',
    ].filter(Boolean);
    if (what.length) await repo.appendDeploymentEvent(detail.id, 'route', `${route.domain} on ${entryText(route)}: ${what.join(', ')}`);
    return res.json({ route: updated, sync: await sync.syncCluster() });
  });

  router.delete('/deployments/:id/routes/:routeId', requirePlatformPermission('proxy.manage'), async (req: Request, res: Response) => {
    const route = (await repo.listProxyRoutes(req.params.id)).find((r) => r.id === req.params.routeId);
    if (!route) return res.status(404).json({ error: 'route not found' });
    await repo.deleteProxyRoute(route.id);
    await repo.appendDeploymentEvent(route.deploymentId, 'route', `${route.domain} on ${entryText(route)} no longer goes to this server`);
    return res.json({ sync: await sync.syncCluster() });
  });

  return router;
}
