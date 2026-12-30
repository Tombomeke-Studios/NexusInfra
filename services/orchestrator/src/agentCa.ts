import { X509Certificate } from 'node:crypto';
import { Agent, fetch as undiciFetch } from 'undici';
import { linkNodeOf } from './agentLink.js';
import { resolveAgentUrl } from './agentUrl.js';
import type { AgentTokenNode } from './agentToken.js';

// The CA of one node's agent (#608).
//
// An agent behind TLS with a certificate of a private CA (NexusFleet makes one)
// was only reachable with NODE_EXTRA_CA_CERTS: a file on this server, a restart,
// and from then on that CA was believed for every address the orchestrator
// calls. A node may now carry its own CA (`PUT /nodes/:id/agent-ca`). Calls to
// that node accept certificates of that CA and of no other; every other call is
// untouched. A CA certificate is public, so it is stored as it is.
//
// The node is found from the URL, like its agent token (agentToken.ts).

export class AgentCaError extends Error {}

export interface AgentCa {
  pem: string;
  /** SHA-256 of the certificate, lower-case hex: what `GET /nodes` shows. */
  fingerprint: string;
}

const MAX_PEM_LENGTH = 10_000;

/** One CA certificate in PEM, or an {@link AgentCaError} that says what is wrong with it. */
export function parseAgentCa(value: unknown, now: number = Date.now()): AgentCa {
  if (typeof value !== 'string' || value.length > MAX_PEM_LENGTH) throw new AgentCaError('certificate must be one CA certificate in PEM');
  if (value.includes('PRIVATE KEY')) throw new AgentCaError('certificate holds a private key; send only the certificate');
  if ((value.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length !== 1) throw new AgentCaError('certificate must be one CA certificate in PEM');
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(value);
  } catch {
    throw new AgentCaError('certificate cannot be read; it must be one CA certificate in PEM');
  }
  if (!certificate.ca) throw new AgentCaError('certificate is not a CA certificate');
  if (Date.parse(certificate.validTo) <= now) throw new AgentCaError('certificate has expired');
  return { pem: certificate.toString(), fingerprint: certificate.fingerprint256.replaceAll(':', '').toLowerCase() };
}

/** The CAs by node id. */
export class AgentCas {
  private readonly cas = new Map<string, AgentCa>();
  /** One connection pool per set of trusted CAs; `connect.ca` is fixed when the pool is made. */
  private readonly dispatchers = new Map<string, Agent>();

  set(nodeId: string, ca: AgentCa): void {
    this.cas.set(nodeId, ca);
  }

  delete(nodeId: string): void {
    this.cas.delete(nodeId);
  }

  get(nodeId: string): AgentCa | undefined {
    return this.cas.get(nodeId);
  }

  get size(): number {
    return this.cas.size;
  }

  dispatcherFor(ca: string[]): Agent {
    const key = ca.join('');
    let dispatcher = this.dispatchers.get(key);
    if (!dispatcher) {
      dispatcher = new Agent({ connect: { ca } });
      this.dispatchers.set(key, dispatcher);
    }
    return dispatcher;
  }
}

/** The process's CAs, filled at start and by the routes. */
export const agentCas = new AgentCas();

export interface AgentCaDeps {
  cas: AgentCas;
  /** NODE_AGENT_URL, the single-node fallback `agentUrlFor` uses. */
  fallback: string;
  listNodes: () => Promise<AgentTokenNode[]>;
}

/** The CAs a call to `url` must accept instead of the public ones, or null for an address of no node with a CA. */
export async function agentCaFor(url: string, deps: AgentCaDeps): Promise<string[] | null> {
  if (deps.cas.size === 0 || linkNodeOf(url) !== null) return null;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:') return null;
  const pems = (await deps.listNodes())
    .filter((n) => deps.cas.get(n.id) !== undefined && originOf(resolveAgentUrl(n, deps.fallback)) === target.origin)
    .map((n) => (deps.cas.get(n.id) as AgentCa).pem);
  return pems.length > 0 ? [...new Set(pems)].sort() : null;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Load the stored CAs. One that no longer reads (expired) is left out: calls to that node then fail, never pass unchecked. */
export function loadAgentCas(cas: AgentCas, stored: { id: string; pem: string }[]): { loaded: number; unusable: string[] } {
  const unusable: string[] = [];
  for (const { id, pem } of stored) {
    try {
      cas.set(id, parseAgentCa(pem));
    } catch {
      unusable.push(id);
    }
  }
  return { loaded: stored.length - unusable.length, unusable };
}

let nodeSource: () => Promise<AgentTokenNode[]> = async () => [];
let nodeFallback = process.env.NODE_AGENT_URL || 'http://node-agent:9100';

/** Where `currentAgentCa` reads the nodes from; set once at start. */
export function configureAgentCas(listNodes: () => Promise<AgentTokenNode[]>, fallback: string = nodeFallback): void {
  nodeSource = listNodes;
  nodeFallback = fallback;
}

/** The CAs for a call to `url`, from the process's registry. Used by `agentFetch` and the terminal. */
export function currentAgentCa(url: string): Promise<string[] | null> {
  return agentCaFor(url, { cas: agentCas, fallback: nodeFallback, listNodes: nodeSource });
}

/** `fetch` that trusts only `ca`. undici's own fetch, so the dispatcher is one it understands (as in agentLink.ts). */
export async function fetchWithCa(cas: AgentCas, ca: string[], url: string, init: RequestInit): Promise<globalThis.Response> {
  const response = await undiciFetch(url, { ...(init as Record<string, unknown>), dispatcher: cas.dispatcherFor(ca) } as Parameters<typeof undiciFetch>[1]);
  return response as unknown as globalThis.Response;
}
