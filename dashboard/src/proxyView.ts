import type { NodeProxy, ProxyEntryNode, ProxyRole, ProxySyncOutcome, RouteProtocol } from './api';

// The reverse proxy's wording, pure (components/ProxyCards.tsx).

/**
 * The ports a server's container listens on, from its port mappings (host →
 * container, the container side in Docker's notation: `80`, `2456/udp`,
 * `27015/tcp+udp`). Suggestions only: any port may be typed.
 */
export function containerPortsOf(ports: Record<string, string> | undefined): number[] {
  const out = new Set<number>();
  for (const value of Object.values(ports ?? {})) {
    const n = Number(String(value).split('/')[0]);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

/** UDP is its own socket; the rest is TCP underneath. */
const transportOf = (protocol: RouteProtocol) => (protocol === 'udp' ? 'udp' : 'tcp');

/**
 * The host ports that reach a routed container port directly, around the proxy
 * (and so around its LAN-only rule): published over the transport the route uses.
 */
export function portsAroundProxy(ports: Record<string, string> | undefined, routed: Array<{ containerPort: number; protocol: RouteProtocol }>): string[] {
  return Object.entries(ports ?? {})
    .filter(([, container]) => {
      const [port, protocol = 'tcp'] = String(container).split('/');
      return routed.some((r) => r.containerPort === Number(port) && protocol.split('+').includes(transportOf(r.protocol)));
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
    const others = [...(s.ports?.extra ?? []).map(String), ...(s.ports?.streams ?? []).map((p) => `${p.port}/${p.protocol}`)];
    const extra = others.length ? `, and ${others.join(', ')}` : '';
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

/** What the form's protocol select offers: the five, and TCP + UDP (two routes, one line). */
export type ProtocolChoice = RouteProtocol | 'tcp+udp';
export const PROTOCOL_CHOICES: ProtocolChoice[] = ['http', 'https', 'minecraft', 'tcp', 'udp', 'tcp+udp'];
export const PROTOCOL_LABELS: Record<ProtocolChoice, string> = { http: 'HTTP', https: 'HTTPS', minecraft: 'Minecraft', tcp: 'TCP', udp: 'UDP', 'tcp+udp': 'TCP + UDP' };

/** The protocol a port must speak, or null when it may be any: the entry nodes' own 80, 443 and 25565. */
export function fixedProtocol(port: number): RouteProtocol | null {
  return port === 80 ? 'http' : port === 443 ? 'https' : port === 25565 ? 'minecraft' : null;
}

/** Whether a choice is routed by the name a client used (so one port carries many domains). */
export const isNameRouted = (p: ProtocolChoice) => p === 'http' || p === 'https' || p === 'minecraft';

/** Whether a choice can be held to the LAN: UDP cannot, the proxy cannot see where it comes from. */
export const canBeLanOnly = (p: ProtocolChoice) => p !== 'udp' && p !== 'tcp+udp';

/** ":443 HTTPS", ":7777 TCP + UDP". */
export const entryText = (route: { entryPort: number; protocol: ProtocolChoice }): string => `:${route.entryPort} ${PROTOCOL_LABELS[route.protocol]}`;

/** "80, 443, 25565 and 7777/udp": the ports a router forwards to the entry nodes. `extra` as the API gives them. */
export function routerPortsText(extra: Array<string | number> | undefined, minecraft = false): string {
  const rest = (extra ?? []).map(String).sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b));
  const ports = ['80', '443', ...(minecraft ? ['25565'] : []), ...rest];
  return `${ports.slice(0, -1).join(', ')} and ${ports[ports.length - 1]}`;
}

/** How a route is named on a button: its domain and its entry port. */
export function routeLabel(route: { domain: string; entryPort: number; protocol: ProtocolChoice }): string {
  return `${route.domain} on ${entryText(route)}`;
}

/** A route as a list shows it: TCP and UDP on one port to one server are one line, `tcp+udp`, with both routes in `members`. */
export type RouteLine<T> = Omit<T, 'protocol'> & { protocol: ProtocolChoice; members: T[] };

/** Routes as lines: a TCP and a UDP route that differ in nothing else become one `tcp+udp` line. */
export function routeLines<T extends { domain: string; deploymentId: string; entryPort: number; containerPort: number; lanOnly: boolean; protocol: RouteProtocol }>(routes: T[]): RouteLine<T>[] {
  const out: RouteLine<T>[] = [];
  const used = new Set<T>();
  for (const r of routes) {
    if (used.has(r)) continue;
    const twin =
      r.protocol === 'tcp' || r.protocol === 'udp'
        ? routes.find(
            (o) =>
              !used.has(o) &&
              o !== r &&
              o.protocol === (r.protocol === 'tcp' ? 'udp' : 'tcp') &&
              o.domain === r.domain &&
              o.deploymentId === r.deploymentId &&
              o.entryPort === r.entryPort &&
              o.containerPort === r.containerPort &&
              o.lanOnly === r.lanOnly,
          )
        : undefined;
    used.add(r);
    if (twin) {
      used.add(twin);
      const [tcp, udp] = r.protocol === 'tcp' ? [r, twin] : [twin, r];
      out.push({ ...tcp, protocol: 'tcp+udp', members: [tcp, udp] });
    } else {
      out.push({ ...r, members: [r] });
    }
  }
  return out;
}

type KnownRoute = { id?: string; domain: string; entryPort: number; protocol: RouteProtocol; serverName?: string | null };

const kindOf = (p: RouteProtocol) => (p === 'http' || p === 'https' ? 'web' : p);

/**
 * Whether a typed entry port and protocol may be used for `domain`, or why not
 * — the API's own rules, so the form can say so before saving: one kind per
 * port (web, Minecraft or TCP; UDP apart), a name once per web or Minecraft
 * port, and a TCP or UDP port to one server for every name. `except`: the
 * routes being changed. The API decides.
 */
export function entryPortProblem(raw: string, choice: ProtocolChoice, domain: string, known: KnownRoute[], except: string[] = []): string | null {
  const port = Number(raw);
  if (!raw.trim() || !Number.isInteger(port) || port < 1 || port > 65535) return 'Type a port from 1 to 65535';
  const fixed = fixedProtocol(port);
  const wanted: RouteProtocol[] = choice === 'tcp+udp' ? ['tcp', 'udp'] : [choice];
  if (fixed && wanted.some((p) => p !== fixed)) return `:${port} is always ${PROTOCOL_LABELS[fixed]}`;
  const name = normalizeDomain(domain);
  for (const protocol of wanted) {
    for (const o of known) {
      if ((o.id && except.includes(o.id)) || o.entryPort !== port || transportOf(o.protocol) !== transportOf(protocol)) continue;
      const who = o.serverName ?? 'another server';
      if (kindOf(o.protocol) !== kindOf(protocol)) return `:${port} is already a ${kindOf(o.protocol) === 'web' ? 'web' : PROTOCOL_LABELS[o.protocol]} port (${o.domain})`;
      if (!isNameRouted(protocol)) return `:${port} ${PROTOCOL_LABELS[protocol]} already goes to ${who} (as ${o.domain}) — a ${PROTOCOL_LABELS[protocol]} port reaches one server whatever the name`;
      if (o.domain === name) return `${name} on :${port} already goes to ${who}`;
    }
  }
  return null;
}

/** A port to suggest for a domain's next line, for that protocol: one it may use. */
export function suggestEntryPort(choice: ProtocolChoice, domain: string, known: KnownRoute[], containerPort?: number): number {
  const fixed: Partial<Record<ProtocolChoice, number>> = { http: 80, https: 443, minecraft: 25565 };
  const candidates = [
    ...(fixed[choice] ? [fixed[choice]!] : []),
    ...(!isNameRouted(choice) && containerPort ? [containerPort] : []),
    ...(choice === 'minecraft' ? [25566, 25567, 25568] : choice === 'http' || choice === 'https' ? [8080, 8443, 9000, 9443] : []),
  ];
  for (const p of candidates) if (!entryPortProblem(String(p), choice, domain, known)) return p;
  let p = choice === 'minecraft' ? 25569 : 9001;
  while (entryPortProblem(String(p), choice, domain, known) && p < 65535) p++;
  return p;
}

/** Whether saving this port opens a new one on the entry nodes (they restart their proxy for it). */
export function opensNewPort(raw: string, choice: ProtocolChoice, known: KnownRoute[]): boolean {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || fixedProtocol(port)) return false;
  const wanted: RouteProtocol[] = choice === 'tcp+udp' ? ['tcp', 'udp'] : [choice];
  return wanted.some((p) => !known.some((o) => o.entryPort === port && kindOf(o.protocol) === kindOf(p)));
}

/** The address a route answers at, for a link: only a website has one; 80 and 443 need no port in the URL. */
export function entryPortUrl(domain: string, port: number, protocol: RouteProtocol): string | null {
  if (protocol !== 'http' && protocol !== 'https') return null;
  const standard = (protocol === 'https' && port === 443) || (protocol === 'http' && port === 80);
  return `${protocol}://${domain}${standard ? '' : `:${port}`}/`;
}

/** Routes grouped by domain, in the order given (the API sorts by domain, then entry port). */
export function groupByDomain<T extends { domain: string }>(routes: T[]): { domain: string; routes: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const r of routes) groups.set(r.domain, [...(groups.get(r.domain) ?? []), r]);
  return [...groups].map(([domain, list]) => ({ domain, routes: list }));
}

/** A save that worked here but not on every node: what to tell the administrator, or null when there is nothing to add. */
export function syncProblem(outcome: ProxySyncOutcome | null | undefined): string | null {
  const failed = (outcome?.nodes ?? []).filter((n): n is typeof n & { ok: false; error: string } => !n.ok);
  if (!failed.length) return null;
  const said = failed.map((n) => `${n.name} did not take it: ${n.error}`).join('; ');
  return `Saved, but ${said}. It is tried again within five minutes.`;
}
