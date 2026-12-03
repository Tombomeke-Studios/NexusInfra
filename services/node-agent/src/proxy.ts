import { isIP } from 'net';
import { isDeploymentId } from './volumes.js';

// The built-in reverse proxy, the pure half: what the node's Traefik looks like
// and what it is told. DockerodeRuntime.applyProxy runs it; proxyRoutes.ts is
// the internal HTTP the orchestrator drives it through.
//
// One Traefik per node, run by the agent. It never gets the Docker socket and
// never talks to the orchestrator: the agent writes its routes into a file on a
// named volume, which Traefik watches. A Traefik that restarts while the agent
// is down still has its routes.
//
// It reaches a server over a network of that server's own, which holds Traefik
// and the server and nothing else — not the server's database network (Traefik
// would reach the database), and not one network shared by every routed server
// (they would reach each other). So a routed server needs no host port at all.

/** Pinned: a proxy that changes under us on a pull is not one to put in front of everything. */
export const TRAEFIK_IMAGE = 'traefik:v3.8.0';

/** Marks the Traefik container, its config volume and every proxy network. Never MANAGED_LABEL: Traefik is not a server. */
export const PROXY_LABEL = 'nexusinfra.proxy';

export const PROXY_CONTAINER = 'nexusinfra-proxy';
export const PROXY_CONFIG_VOLUME = 'nexusinfra-proxy-config';
/** Where the config volume is mounted in Traefik, and the file in it the agent writes. */
export const PROXY_CONFIG_DIR = '/etc/traefik/dynamic';
export const PROXY_CONFIG_FILE = 'routes.yml';

/** Inside the container. Unprivileged ports, so Traefik runs as nobody with no capabilities. */
const WEB_PORT = 8080;
const WEBSECURE_PORT = 8443;

/** Private, loopback, link-local and unique-local addresses: what "on the LAN" means unless an administrator says otherwise. */
export const DEFAULT_LAN_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10'];

/**
 * How long Traefik takes to apply a changed routes file: its provider throttle
 * (2 s) and a margin. A server's network is removed only after this, or requests
 * still routed there would go nowhere.
 */
export const PROXY_SETTLE_MS = 3_000;

/** Enough for any sensible allowlist, and a bound on what one request makes Traefik match. */
export const MAX_LAN_RANGES = 32;
export const MAX_ROUTES = 500;

export interface ProxyRoute {
  domain: string;
  deploymentId: string;
  containerPort: number;
  lanOnly: boolean;
}

export interface ProxyState {
  enabled: boolean;
  lanRanges: string[];
  routes: ProxyRoute[];
}

/** The private network one routed server shares with Traefik. */
export function proxyNetworkFor(deploymentId: string): string {
  return `nexusinfra-proxy-${deploymentId}`;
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

/**
 * The orchestrator's request, checked — or why it is refused. The orchestrator
 * checked it too; this node checks again because it is the one whose ports and
 * networks the answer changes, and a request crosses a network to get here.
 */
export function parseProxyState(body: unknown): { state: ProxyState } | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.enabled !== 'boolean') return { error: 'enabled must be true or false' };
  const lanRanges = b.lanRanges === undefined || b.lanRanges === null ? DEFAULT_LAN_RANGES : b.lanRanges;
  if (!Array.isArray(lanRanges) || lanRanges.length === 0 || lanRanges.length > MAX_LAN_RANGES || !lanRanges.every(isCidr)) {
    return { error: `lanRanges must be 1 to ${MAX_LAN_RANGES} address ranges` };
  }
  if (!Array.isArray(b.routes) || b.routes.length > MAX_ROUTES) return { error: `routes must be a list of at most ${MAX_ROUTES}` };
  const routes: ProxyRoute[] = [];
  const domains = new Set<string>();
  for (const raw of b.routes as unknown[]) {
    const r = (raw ?? {}) as Record<string, unknown>;
    if (!isRouteDomain(r.domain)) return { error: 'a route has an invalid domain' };
    if (typeof r.deploymentId !== 'string' || !isDeploymentId(r.deploymentId)) return { error: `route ${r.domain} has an invalid server id` };
    if (!Number.isInteger(r.containerPort) || (r.containerPort as number) < 1 || (r.containerPort as number) > 65535) {
      return { error: `route ${r.domain} has an invalid port` };
    }
    if (typeof r.lanOnly !== 'boolean') return { error: `route ${r.domain} must say whether it is LAN only` };
    if (domains.has(r.domain)) return { error: `${r.domain} is routed twice` };
    domains.add(r.domain);
    routes.push({ domain: r.domain, deploymentId: r.deploymentId, containerPort: r.containerPort as number, lanOnly: r.lanOnly });
  }
  return { state: { enabled: b.enabled, lanRanges: [...lanRanges] as string[], routes } };
}

/** Every server that has a route, once each. */
export function routedDeployments(routes: ProxyRoute[]): string[] {
  return [...new Set(routes.map((r) => r.deploymentId))].sort();
}

/**
 * Traefik's dynamic configuration for these routes: one router per domain on
 * each entry point, one service per server and port. HTTPS answers with
 * Traefik's own self-signed certificate until certificates exist.
 *
 * Written as JSON: Traefik's file provider wants a `.yml`, and JSON is YAML.
 */
export function traefikDynamicConfig(state: ProxyState): string {
  const routers: Record<string, unknown> = {};
  const services: Record<string, unknown> = {};
  const lanOnly = 'lan-only';

  state.routes.forEach((route, i) => {
    const service = `srv-${route.deploymentId}-${route.containerPort}`;
    services[service] = { loadBalancer: { servers: [{ url: `http://${proxyAliasFor(route.deploymentId)}:${route.containerPort}` }] } };
    const common = {
      rule: `Host(\`${route.domain}\`)`,
      service,
      ...(route.lanOnly ? { middlewares: [lanOnly] } : {}),
    };
    routers[`r${i}-http`] = { ...common, entryPoints: ['web'] };
    routers[`r${i}-https`] = { ...common, entryPoints: ['websecure'], tls: {} };
  });

  const config: Record<string, unknown> = { http: { routers, services } };
  if (state.routes.some((r) => r.lanOnly)) {
    // The address the connection came from, never a forwarded header: a header
    // is whatever the client wrote in it.
    (config.http as Record<string, unknown>).middlewares = { [lanOnly]: { ipAllowList: { sourceRange: state.lanRanges } } };
  }
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Ports the node publishes Traefik on, from `PROXY_HTTP_PORT` / `PROXY_HTTPS_PORT` (80/443 by default). */
export interface ProxyPorts {
  http: number;
  https: number;
}

export function proxyPortsFromEnv(env: Record<string, string | undefined>): ProxyPorts | { problem: string } {
  const read = (name: string, fallback: number) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    return /^[0-9]{1,5}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 65535 ? Number(raw) : null;
  };
  const http = read('PROXY_HTTP_PORT', 80);
  const https = read('PROXY_HTTPS_PORT', 443);
  if (http === null) return { problem: 'PROXY_HTTP_PORT must be a port number' };
  if (https === null) return { problem: 'PROXY_HTTPS_PORT must be a port number' };
  if (http === https) return { problem: 'PROXY_HTTP_PORT and PROXY_HTTPS_PORT must differ' };
  return { http, https };
}

/** What the Traefik container is, apart from running it. Pure, so the hardening is tested rather than trusted. */
export function traefikContainerSpec(ports: ProxyPorts) {
  const web = `${WEB_PORT}/tcp`;
  const websecure = `${WEBSECURE_PORT}/tcp`;
  return {
    Image: TRAEFIK_IMAGE,
    name: PROXY_CONTAINER,
    Labels: { [PROXY_LABEL]: 'traefik', 'nexusinfra.proxy.ports': `${ports.http},${ports.https}` },
    // No API, no dashboard, no ping, no Docker provider: the only way to change
    // what it does is the file the agent writes.
    Cmd: [
      `--entrypoints.web.address=:${WEB_PORT}`,
      `--entrypoints.websecure.address=:${WEBSECURE_PORT}`,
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
    ],
    User: '65534:65534',
    ExposedPorts: { [web]: {}, [websecure]: {} },
    HostConfig: {
      PortBindings: { [web]: [{ HostPort: String(ports.http) }], [websecure]: [{ HostPort: String(ports.https) }] },
      RestartPolicy: { Name: 'unless-stopped' },
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=16m' },
      Mounts: [{ Type: 'volume' as const, Source: PROXY_CONFIG_VOLUME, Target: PROXY_CONFIG_DIR, ReadOnly: false }],
    },
  };
}
