import { createHash } from 'crypto';
import { isIP } from 'net';
import { isDeploymentId } from './volumes.js';

// The built-in reverse proxy, the pure half: what the node's Traefik looks like
// and what it is told. DockerodeRuntime.applyProxy runs it; proxyRoutes.ts is
// the internal HTTP the orchestrator drives it through.
//
// The proxy is cluster-wide. A node has a role:
//   - entry: carries every domain in the cluster on ports 80/443. A server on
//     this node is reached directly; one on another node through that node's
//     proxy, on its forwarding port, with the Host header kept. LAN only is
//     checked here, where the client's own address is still visible.
//   - internal: answers only forwarded requests, for its own servers.
// Every node with a proxy opens the forwarding port, and only entry nodes'
// addresses get through it. So a server can move node without its domain or
// DNS changing — the orchestrator hands every proxy its new picture.
//
// One Traefik per node, run by the agent. It never gets the Docker socket and
// never talks to the orchestrator: the agent writes its routes into a file on a
// named volume, which Traefik watches. A Traefik that restarts while the agent
// is down still has its routes.
//
// It reaches a server on its own node over a network of that server's own,
// which holds Traefik and the server and nothing else — not the server's
// database network (Traefik would reach the database), and not one network
// shared by every routed server (they would reach each other). So a routed
// server needs no host port at all.

/** Pinned: a proxy that changes under us on a pull is not one to put in front of everything. */
export const TRAEFIK_IMAGE = 'traefik:v3.8.0';

/** Marks the Traefik container, its config volume and every proxy network. Never MANAGED_LABEL: Traefik is not a server. */
export const PROXY_LABEL = 'nexusinfra.proxy';
/** Which agent's proxy a network belongs to — one per Docker daemon in practice, two in the real-Docker test. */
export const PROXY_INSTANCE_LABEL = 'nexusinfra.proxy.instance';
/** The static configuration a Traefik container was made with; another one means it is made again. */
export const PROXY_SPEC_LABEL = 'nexusinfra.proxy.spec';

export const PROXY_CONTAINER = 'nexusinfra-proxy';
export const PROXY_CONFIG_VOLUME = 'nexusinfra-proxy-config';
/** Where the config volume is mounted in Traefik, and the file in it the agent writes. */
export const PROXY_CONFIG_DIR = '/etc/traefik/dynamic';
export const PROXY_CONFIG_FILE = 'routes.yml';

/** Inside the container. Unprivileged ports, so Traefik runs as nobody with no capabilities. */
const WEB_PORT = 8080;
const WEBSECURE_PORT = 8443;
const FORWARD_PORT = 8480;

/** Private, loopback, link-local and unique-local addresses: what "on the LAN" means unless an administrator says otherwise. */
export const DEFAULT_LAN_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10'];

/**
 * How long Traefik takes to apply a changed routes file: its provider throttle
 * (2 s) and a margin. A server's network is removed only after this, or requests
 * still routed there would go nowhere.
 */
export const PROXY_SETTLE_MS = 3_000;

/**
 * Published on IPv4 only. Docker hands an IPv6 visitor to a container on an IPv4
 * network through its own proxy, as the bridge's gateway: a private address, so
 * LAN only would let the whole IPv6 internet in.
 */
export const publishOn = (port: number) => [{ HostIp: '0.0.0.0', HostPort: String(port) }];

/** Enough for any sensible allowlist, and a bound on what one request makes Traefik match. */
export const MAX_LAN_RANGES = 32;
export const MAX_ROUTES = 500;
export const MAX_ENTRY_ADDRESSES = 16;

export type ProxyRole = 'off' | 'entry' | 'internal';
export const PROXY_ROLES: ProxyRole[] = ['off', 'entry', 'internal'];

/** A domain served by a server on this node. */
export interface ProxyRoute {
  domain: string;
  deploymentId: string;
  containerPort: number;
  lanOnly: boolean;
}

/** On an entry node: a domain served by a server on another node, reached through that node's forwarding port. */
export interface RemoteRoute {
  domain: string;
  address: string;
  port: number;
  lanOnly: boolean;
}

export interface ProxyState {
  role: ProxyRole;
  lanRanges: string[];
  /** The entry nodes' addresses: the only sources the forwarding port answers. */
  entryAddresses: string[];
  routes: ProxyRoute[];
  remoteRoutes: RemoteRoute[];
  /** The same two for Minecraft servers, which the game router carries (gameRouter.ts). */
  gameRoutes: ProxyRoute[];
  remoteGameRoutes: RemoteRoute[];
}

/**
 * The private network one routed server shares with Traefik. `instance` names
 * a second proxy on the same Docker daemon — only the real-Docker test has one.
 */
export function proxyNetworkFor(deploymentId: string, instance = ''): string {
  return instance ? `nexusinfra-proxy-${instance}-${deploymentId}` : `nexusinfra-proxy-${deploymentId}`;
}

/** The name Traefik reaches a server by. Unique across all of Traefik's networks, since it is on every one. */
export function proxyAliasFor(deploymentId: string): string {
  return `nexusinfra-route-${deploymentId}`;
}

/**
 * A domain as a route may name it, or null. Lower-case ASCII only (an
 * internationalised name in its `xn--` form), at least two labels, no wildcard,
 * no IP address. Strict because it ends up inside a Traefik rule between
 * backticks: anything looser is a way to write a rule of one's own.
 */
export function isRouteDomain(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 253) return false;
  const labels = value.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return false;
  // The last label is never all digits: that is an address, not a name.
  return !/^[0-9]+$/.test(labels[labels.length - 1]);
}

/** One CIDR range (`192.168.0.0/16`, `fd00::/8`), or a bare address as its own range. */
export function isCidr(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const [address, bits, ...rest] = value.split('/');
  if (rest.length) return false;
  const family = isIP(address);
  if (!family) return false;
  if (bits === undefined) return true;
  if (!/^[0-9]{1,3}$/.test(bits)) return false;
  return Number(bits) <= (family === 4 ? 32 : 128);
}

/** A node address another proxy may be sent to: one concrete IP, never "every interface". */
export function isNodeAddress(value: unknown): value is string {
  return typeof value === 'string' && isIP(value) !== 0 && !['0.0.0.0', '::', '0:0:0:0:0:0:0:0'].includes(value);
}

const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;

/**
 * The orchestrator's request, checked — or why it is refused. The orchestrator
 * checked it too; this node checks again because it is the one whose ports and
 * networks the answer changes, and a request crosses a network to get here.
 */
export function parseProxyState(body: unknown): { state: ProxyState } | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.role !== 'string' || !(PROXY_ROLES as string[]).includes(b.role)) return { error: 'role must be off, entry or internal' };
  const role = b.role as ProxyRole;

  const lanRanges = b.lanRanges === undefined || b.lanRanges === null ? DEFAULT_LAN_RANGES : b.lanRanges;
  if (!Array.isArray(lanRanges) || lanRanges.length === 0 || lanRanges.length > MAX_LAN_RANGES || !lanRanges.every(isCidr)) {
    return { error: `lanRanges must be 1 to ${MAX_LAN_RANGES} address ranges` };
  }
  const entryAddresses = b.entryAddresses ?? [];
  if (!Array.isArray(entryAddresses) || entryAddresses.length > MAX_ENTRY_ADDRESSES || !entryAddresses.every(isNodeAddress)) {
    return { error: `entryAddresses must be at most ${MAX_ENTRY_ADDRESSES} node addresses` };
  }

  const lists = [b.routes ?? [], b.remoteRoutes ?? [], b.gameRoutes ?? [], b.remoteGameRoutes ?? []];
  if (!lists.every(Array.isArray) || lists.reduce((n: number, l) => n + (l as unknown[]).length, 0) > MAX_ROUTES) {
    return { error: `routes must be lists of at most ${MAX_ROUTES} in all` };
  }
  const domains = new Set<string>();
  const claim = (domain: string) => {
    if (domains.has(domain)) return false;
    domains.add(domain);
    return true;
  };

  const readLocal = (list: unknown[], into: ProxyRoute[]): string | null => {
    for (const raw of list) {
      const r = (raw ?? {}) as Record<string, unknown>;
      if (!isRouteDomain(r.domain)) return 'a route has an invalid domain';
      if (typeof r.deploymentId !== 'string' || !isDeploymentId(r.deploymentId)) return `route ${r.domain} has an invalid server id`;
      if (!isPort(r.containerPort)) return `route ${r.domain} has an invalid port`;
      if (typeof r.lanOnly !== 'boolean') return `route ${r.domain} must say whether it is LAN only`;
      if (!claim(r.domain)) return `${r.domain} is routed twice`;
      into.push({ domain: r.domain, deploymentId: r.deploymentId, containerPort: r.containerPort, lanOnly: r.lanOnly });
    }
    return null;
  };
  const readRemote = (list: unknown[], into: RemoteRoute[]): string | null => {
    for (const raw of list) {
      const r = (raw ?? {}) as Record<string, unknown>;
      if (!isRouteDomain(r.domain)) return 'a remote route has an invalid domain';
      if (!isNodeAddress(r.address)) return `remote route ${r.domain} has an invalid node address`;
      if (!isPort(r.port)) return `remote route ${r.domain} has an invalid port`;
      if (typeof r.lanOnly !== 'boolean') return `remote route ${r.domain} must say whether it is LAN only`;
      if (!claim(r.domain)) return `${r.domain} is routed twice`;
      into.push({ domain: r.domain, address: r.address, port: r.port, lanOnly: r.lanOnly });
    }
    return null;
  };
  const routes: ProxyRoute[] = [];
  const remoteRoutes: RemoteRoute[] = [];
  const gameRoutes: ProxyRoute[] = [];
  const remoteGameRoutes: RemoteRoute[] = [];
  const [localIn, remoteIn, gamesIn, remoteGamesIn] = lists as unknown[][];
  const bad = readLocal(localIn, routes) ?? readRemote(remoteIn, remoteRoutes) ?? readLocal(gamesIn, gameRoutes) ?? readRemote(remoteGamesIn, remoteGameRoutes);
  if (bad) return { error: bad };
  // Only an entry node sends anything onwards; anything else would be a node
  // relaying requests it was never meant to see.
  if (role !== 'entry' && remoteRoutes.length + remoteGameRoutes.length) return { error: 'only an entry node has routes to other nodes' };
  if (role === 'off' && routes.length + gameRoutes.length) return { error: 'a node without a proxy has no routes' };

  return { state: { role, lanRanges: [...lanRanges] as string[], entryAddresses: [...entryAddresses] as string[], routes, remoteRoutes, gameRoutes, remoteGameRoutes } };
}

/** Every server that has a route here, once each. */
export function routedDeployments(routes: ProxyRoute[]): string[] {
  return [...new Set(routes.map((r) => r.deploymentId))].sort();
}

/** A literal IPv6 address goes in brackets in a URL. */
const hostOf = (address: string) => (isIP(address) === 6 ? `[${address}]` : address);

/**
 * Traefik's dynamic configuration for this node. Pure.
 *
 * On an entry node every domain gets a router on `web` and `websecure`: to the
 * server directly when it is here, to its node's forwarding port when not. On
 * every node with a proxy, each of its own domains also gets a router on
 * `forward`, open to the entry nodes' addresses only. HTTPS answers with
 * Traefik's own self-signed certificate until certificates exist.
 *
 * Written as JSON: Traefik's file provider wants a `.yml`, and JSON is YAML.
 */
export function traefikDynamicConfig(state: ProxyState): string {
  const routers: Record<string, unknown> = {};
  const services: Record<string, unknown> = {};
  const middlewares: Record<string, unknown> = {};
  const lanOnly = 'lan-only';
  const fromEntry = 'from-entry';
  const entry = state.role === 'entry';

  const front = (name: string, rule: string, service: string, isLanOnly: boolean) => {
    const common = { rule, service, ...(isLanOnly ? { middlewares: [lanOnly] } : {}) };
    routers[`${name}-http`] = { ...common, entryPoints: ['web'] };
    routers[`${name}-https`] = { ...common, entryPoints: ['websecure'], tls: {} };
  };

  state.routes.forEach((route, i) => {
    const service = `srv-${route.deploymentId}-${route.containerPort}`;
    services[service] = { loadBalancer: { servers: [{ url: `http://${proxyAliasFor(route.deploymentId)}:${route.containerPort}` }] } };
    const rule = `Host(\`${route.domain}\`)`;
    if (entry) front(`r${i}`, rule, service, route.lanOnly);
    // Forwarded by an entry node, which already checked LAN only.
    if (state.entryAddresses.length) routers[`r${i}-fwd`] = { rule, service, entryPoints: ['forward'], middlewares: [fromEntry] };
  });

  if (entry) {
    state.remoteRoutes.forEach((route, i) => {
      const service = `node-${route.address.replace(/[^0-9a-f]/gi, '-')}-${route.port}`;
      // passHostHeader (Traefik's default) keeps the domain, which is what the other node routes on.
      services[service] = { loadBalancer: { servers: [{ url: `http://${hostOf(route.address)}:${route.port}` }], passHostHeader: true } };
      front(`x${i}`, `Host(\`${route.domain}\`)`, service, route.lanOnly);
    });
  }

  // The address the connection came from, never a forwarded header: a header
  // is whatever the client wrote in it.
  if (entry && [...state.routes, ...state.remoteRoutes].some((r) => r.lanOnly)) middlewares[lanOnly] = { ipAllowList: { sourceRange: state.lanRanges } };
  if (state.entryAddresses.length && state.routes.length) middlewares[fromEntry] = { ipAllowList: { sourceRange: state.entryAddresses } };

  // Empty sections are left out: Traefik refuses a file with an empty
  // `routers` ("cannot be a standalone element") and then serves nothing from it.
  const http: Record<string, unknown> = {};
  if (Object.keys(routers).length) http.routers = routers;
  if (Object.keys(services).length) http.services = services;
  if (Object.keys(middlewares).length) http.middlewares = middlewares;
  return `${JSON.stringify(Object.keys(http).length ? { http } : {}, null, 2)}\n`;
}

/** Ports the node publishes its proxy on, from `PROXY_HTTP_PORT` / `PROXY_HTTPS_PORT` / `PROXY_FORWARD_PORT` / `PROXY_GAME_PORT`. */
export interface ProxyPorts {
  http: number;
  https: number;
  forward: number;
  /** Minecraft by domain (gameRouter.ts), opened only while a domain needs it. */
  game: number;
}

export function proxyPortsFromEnv(env: Record<string, string | undefined>): ProxyPorts | { problem: string } {
  const read = (name: string, fallback: number) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    return /^[0-9]{1,5}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 65535 ? Number(raw) : null;
  };
  const http = read('PROXY_HTTP_PORT', 80);
  const https = read('PROXY_HTTPS_PORT', 443);
  const forward = read('PROXY_FORWARD_PORT', 8480);
  if (http === null) return { problem: 'PROXY_HTTP_PORT must be a port number' };
  if (https === null) return { problem: 'PROXY_HTTPS_PORT must be a port number' };
  if (forward === null) return { problem: 'PROXY_FORWARD_PORT must be a port number' };
  const game = read('PROXY_GAME_PORT', 25565);
  if (game === null) return { problem: 'PROXY_GAME_PORT must be a port number' };
  if (new Set([http, https, forward, game]).size !== 4) return { problem: 'PROXY_HTTP_PORT, PROXY_HTTPS_PORT, PROXY_FORWARD_PORT and PROXY_GAME_PORT must all differ' };
  return { http, https, forward, game };
}

/**
 * What the Traefik container is, apart from running it. Pure, so the hardening
 * is tested rather than trusted. An entry node publishes 80/443 and the
 * forwarding port; an internal node only the forwarding port.
 *
 * The forwarding entry point trusts `X-Forwarded-*` from the entry nodes only,
 * so a server sees its visitor's address rather than the entry node's.
 */
export function traefikContainerSpec(opts: { name: string; volume: string; role: Exclude<ProxyRole, 'off'>; ports: ProxyPorts; entryAddresses: string[] }) {
  const entry = opts.role === 'entry';
  const web = `${WEB_PORT}/tcp`;
  const websecure = `${WEBSECURE_PORT}/tcp`;
  const forward = `${FORWARD_PORT}/tcp`;
  const trusted = opts.entryAddresses.length ? [`--entrypoints.forward.forwardedheaders.trustedips=${[...opts.entryAddresses].sort().join(',')}`] : [];
  // No API, no dashboard, no ping, no Docker provider: the only way to change
  // what it does is the file the agent writes.
  const Cmd = [
    ...(entry ? [`--entrypoints.web.address=:${WEB_PORT}`, `--entrypoints.websecure.address=:${WEBSECURE_PORT}`] : []),
    `--entrypoints.forward.address=:${FORWARD_PORT}`,
    ...trusted,
    `--providers.file.directory=${PROXY_CONFIG_DIR}`,
    '--providers.file.watch=true',
    '--global.checknewversion=false',
    '--global.sendanonymoususage=false',
    // A header whose name only aliases another (X_Forwarded_For) is dropped:
    // PHP, nginx and CGI read it as the real one, so a client could spoof the
    // headers Traefik sets.
    '--global.aliasheadersstrategy=delete',
    // Traefik waits forever for a server by default, and a request to one
    // whose network just went never ends. 600 s for the headers, as slow PHP
    // pages and long imports need; a server that cannot be reached fails in 10 s.
    '--serverstransport.forwardingtimeouts.dialtimeout=10s',
    '--serverstransport.forwardingtimeouts.responseheadertimeout=600s',
    '--log.level=INFO',
  ];
  const PortBindings: Record<string, ReturnType<typeof publishOn>> = { [forward]: publishOn(opts.ports.forward) };
  const ExposedPorts: Record<string, Record<string, never>> = { [forward]: {} };
  if (entry) {
    PortBindings[web] = publishOn(opts.ports.http);
    PortBindings[websecure] = publishOn(opts.ports.https);
    ExposedPorts[web] = {};
    ExposedPorts[websecure] = {};
  }
  const spec = createHash('sha256').update(JSON.stringify({ image: TRAEFIK_IMAGE, Cmd, PortBindings })).digest('hex').slice(0, 16);
  return {
    Image: TRAEFIK_IMAGE,
    name: opts.name,
    Labels: {
      [PROXY_LABEL]: 'traefik',
      [PROXY_SPEC_LABEL]: spec,
      'nexusinfra.proxy.role': opts.role,
      'nexusinfra.proxy.ports': `${opts.ports.http},${opts.ports.https},${opts.ports.forward}`,
    },
    Cmd,
    User: '65534:65534',
    ExposedPorts,
    HostConfig: {
      PortBindings,
      RestartPolicy: { Name: 'unless-stopped' },
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=16m' },
      Mounts: [{ Type: 'volume' as const, Source: opts.volume, Target: PROXY_CONFIG_DIR, ReadOnly: false }],
    },
  };
}
