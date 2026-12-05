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
    return { tone: 'ok', text: `Running${web}${forward}` };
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

/** A save that worked here but not on every node: what to tell the administrator, or null when there is nothing to add. */
export function syncProblem(outcome: ProxySyncOutcome | null | undefined): string | null {
  const failed = (outcome?.nodes ?? []).filter((n): n is typeof n & { ok: false; error: string } => !n.ok);
  if (!failed.length) return null;
  const said = failed.map((n) => `${n.name} did not take it: ${n.error}`).join('; ');
  return `Saved, but ${said}. It is tried again within five minutes.`;
}
