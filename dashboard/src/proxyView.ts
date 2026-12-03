import type { NodeProxy, ProxySyncOutcome } from './api';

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

/** What the node's proxy is doing, in one line. */
export function proxyStatusLine(proxy: Pick<NodeProxy, 'enabled' | 'agent'>): { tone: 'ok' | 'off' | 'warn'; text: string } {
  if (!proxy.agent.reachable) return { tone: 'warn', text: `The node could not be asked: ${proxy.agent.error}` };
  const s = proxy.agent.status;
  if (s.problem) return { tone: 'warn', text: `This node's proxy settings are wrong: ${s.problem}` };
  if (!proxy.enabled) return { tone: 'off', text: s.running ? 'Switched off — stopping on the next sync' : 'Off' };
  if (!s.running) return { tone: 'warn', text: 'Switched on, but not running on the node yet' };
  const ports = s.ports ? ` on ports ${s.ports.http} (HTTP) and ${s.ports.https} (HTTPS)` : '';
  return { tone: 'ok', text: `Running${ports}` };
}

/** A save that worked here but not on the node: what to tell the administrator, or null when there is nothing to add. */
export function syncProblem(outcome: ProxySyncOutcome): string | null {
  return outcome.ok ? null : `Saved, but the node did not take it: ${outcome.error}. It is tried again within five minutes.`;
}
