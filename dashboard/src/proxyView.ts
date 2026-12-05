import type { NodeProxy, ProxyEntryNode, ProxyRole, ProxySyncOutcome } from './api';

// The reverse proxy's wording, pure (components/ProxyCards.tsx).

/**
 * The TCP ports a server's container listens on, from its port mappings
 * (host → container, the container side in Docker's notation: `80`,
 * `2456/udp`, `27015/tcp+udp`). The proxy speaks HTTP, so UDP-only ports are
 * no use to it. Suggestions only: any port may be typed.
 */
export function tcpContainerPorts(ports: Record<string, string> | undefined): number[] {
  const out = new Set<number>();
  for (const value of Object.values(ports ?? {})) {
    const [port, protocol = 'tcp'] = String(value).split('/');
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) continue;
    if (protocol.split('+').includes('tcp')) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * The host ports that reach a routed container port directly, around the proxy
 * (and so around its LAN-only rule). TCP only: the proxy has no UDP to replace.
 */
export function portsAroundProxy(ports: Record<string, string> | undefined, routedPorts: number[]): string[] {
  return Object.entries(ports ?? {})
    .filter(([, container]) => {
      const [port, protocol = 'tcp'] = String(container).split('/');
      return protocol === 'tcp' && routedPorts.includes(Number(port));
    })
    .map(([host]) => host);
}

/** A domain as the panel will store it, for the preview beside the field. Mirrors the API's parseDomain loosely; the API decides. */
export function normalizeDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/, '');
}

/** LAN ranges typed one per line (or separated by commas or spaces). */
export function parseRangesText(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((r) => r.trim())
    .filter(Boolean);
}

export const PROXY_ROLE_LABELS: Record<ProxyRole, string> = {
  off: 'Off',
  entry: 'Entry — takes the web traffic',
  internal: 'Internal — its own servers only',
};

/** What the node's proxy is doing, in one line. */
export function proxyStatusLine(proxy: Pick<NodeProxy, 'role' | 'agent'>): { tone: 'ok' | 'off' | 'warn'; text: string } {
  if (!proxy.agent.reachable) return { tone: 'warn', text: `The node could not be asked: ${proxy.agent.error}` };
  const s = proxy.agent.status;
  if (s.problem) return { tone: 'warn', text: `This node's proxy settings are wrong: ${s.problem}` };
  if (proxy.role === 'off') return { tone: 'off', text: s.running ? 'Switched off — stopping on the next sync' : 'Off' };
  if (!s.running) return { tone: 'warn', text: 'Set, but not running on the node yet' };
  if (s.role !== proxy.role) return { tone: 'warn', text: `Still running as ${s.role === 'entry' ? 'an entry node' : 'an internal node'} — changing on the next sync` };
  const forward = s.ports ? ` · forwarding on ${s.ports.forward}` : '';
  if (proxy.role === 'entry') {
    const web = s.ports?.http && s.ports.https ? ` on ports ${s.ports.http} (HTTP) and ${s.ports.https} (HTTPS)` : '';
    const extra = s.ports?.extra?.length ? `, and ${s.ports.extra.join(', ')}` : '';
    return { tone: 'ok', text: `Running${web}${extra}${forward}` };
  }
  return { tone: 'ok', text: `Running${forward}` };
}

/** Where a node's address came from, said plainly. */
export const ADDRESS_SOURCE_LABELS: Record<'set' | 'agent-link' | 'machine', string> = {
  set: 'typed in',
  'agent-link': 'from its agent link',
  machine: 'found on the machine',
};

/** Where a domain's DNS should point: the entry nodes' addresses. Null while there is none to point at. */
export function dnsTargets(entryNodes: Array<Pick<ProxyEntryNode, 'address'> & { serves?: boolean }>): string | null {
  const addresses = entryNodes.filter((n) => n.serves !== false && n.address).map((n) => n.address as string);
  return addresses.length ? addresses.join(' or ') : null;
}

/** The protocol a port must speak, or null when it may be either: 80 is HTTP, 443 HTTPS. */
export function fixedTls(port: number): boolean | null {
  return port === 80 ? false : port === 443 ? true : null;
}

/** ":443 HTTPS", ":80 HTTP". */
export const entryText = (route: { entryPort: number; tls: boolean }): string => `:${route.entryPort} ${route.tls ? 'HTTPS' : 'HTTP'}`;

/** "80, 443 and 9000": the ports a router forwards to the entry nodes. */
export function routerPortsText(extra: number[] | undefined): string {
  const ports = [80, 443, ...[...(extra ?? [])].sort((a, b) => a - b)].map(String);
  return `${ports.slice(0, -1).join(', ')} and ${ports[ports.length - 1]}`;
}

/** How a route is named on a button: its domain and, for a website, its entry port. */
export function routeLabel(route: { domain: string; entryPort: number; tls: boolean; game?: boolean }): string {
  return route.game ? route.domain : `${route.domain} on ${entryText(route)}`;
}

/**
 * Whether a typed entry port is one a new row may use, or why not: a number,
 * and not a port this domain already goes somewhere on. The API checks the rest.
 */
export function entryPortProblem(raw: string, taken: number[]): string | null {
  const port = Number(raw);
  if (!raw.trim() || !Number.isInteger(port) || port < 1 || port > 65535) return 'Type a port from 1 to 65535';
  if (taken.includes(port)) return `This domain already answers on :${port}`;
  return null;
}

/** The address a domain answers at on one entry port, for a link: 80 and 443 need no port in the URL. */
export function entryPortUrl(domain: string, port: number, tls: boolean): string {
  const scheme = tls ? 'https' : 'http';
  const standard = (tls && port === 443) || (!tls && port === 80);
  return `${scheme}://${domain}${standard ? '' : `:${port}`}/`;
}

/** Routes grouped by domain, in the order given (the API sorts by domain, then entry port). */
export function groupByDomain<T extends { domain: string }>(routes: T[]): { domain: string; routes: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const r of routes) groups.set(r.domain, [...(groups.get(r.domain) ?? []), r]);
  return [...groups].map(([domain, list]) => ({ domain, routes: list }));
}

/** The entry ports a domain already goes somewhere on, apart from one route of it. */
export function portsTaken(routes: Array<{ id?: string; domain: string; entryPort: number }>, domain: string, exceptId?: string): number[] {
  const name = normalizeDomain(domain);
  return [...new Set(routes.filter((r) => r.domain === name && (exceptId === undefined || r.id !== exceptId)).map((r) => r.entryPort))].sort((a, b) => a - b);
}

/** A port to suggest for a domain's next row: the first of 8080, 8443, 9000… it does not answer on yet. */
export function suggestEntryPort(taken: number[]): number {
  for (const p of [8080, 8443, 9000, 9443]) if (!taken.includes(p)) return p;
  let p = 9001;
  while (taken.includes(p)) p++;
  return p;
}

/** A save that worked here but not on every node: what to tell the administrator, or null when there is nothing to add. */
export function syncProblem(outcome: ProxySyncOutcome | null | undefined): string | null {
  const failed = (outcome?.nodes ?? []).filter((n): n is typeof n & { ok: false; error: string } => !n.ok);
  if (!failed.length) return null;
  const said = failed.map((n) => `${n.name} did not take it: ${n.error}`).join('; ');
  return `Saved, but ${said}. It is tried again within five minutes.`;
}
