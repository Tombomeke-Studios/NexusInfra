import { randomBytes } from 'node:crypto';
import { linkNodeOf } from './agentLink.js';
import { resolveAgentUrl } from './agentUrl.js';
import { getInternalToken } from 'shared';
import type { NodeRecord } from './types.js';
import type { SecretBox } from './secretBox.js';

// A token per node for the orchestrator's calls to that node's agent (#582).
//
// Every agent used to accept the one shared INTERNAL_API_TOKEN, so whoever took
// over one node could call every other node's agent — files, exec, root shells.
// A node may now hold a token of its own: the orchestrator mints it
// (`POST /nodes/:id/agent-token`), the agent gets it as AGENT_TOKEN and then
// accepts nothing else. The orchestrator must *send* it, so it is stored sealed
// with SECRETS_KEY (secretBox.ts), never as a digest, and kept open in memory.
//
// Call sites keep building URLs from `agentUrlFor(nodeId)`; `agentTokenFor`
// finds the node again from the URL — by the link host for an outbound node, by
// origin for a direct one. A node without its own token keeps the shared one,
// so existing nodes are untouched. A node *with* one is never sent the shared
// token: an address that a token-holding node answers on, but that cannot be
// told apart from another node's, is refused rather than guessed.

export const AGENT_TOKEN_PREFIX = 'nxa_';

/** A fresh agent token: 256 random bits. */
export function mintAgentToken(): string {
  return `${AGENT_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/** The associated data a node's token is sealed with: a sealed token moved to another node does not open. */
export function agentTokenAad(nodeId: string): string {
  return `node-agent-token:${nodeId}`;
}

export class AgentTokenError extends Error {}

/** The open tokens, by node id. `null`: the node has one, but this installation cannot open it. */
export class AgentTokens {
  private readonly tokens = new Map<string, string | null>();

  set(nodeId: string, token: string): void {
    this.tokens.set(nodeId, token);
  }

  setUnreadable(nodeId: string): void {
    this.tokens.set(nodeId, null);
  }

  delete(nodeId: string): void {
    this.tokens.delete(nodeId);
  }

  has(nodeId: string): boolean {
    return this.tokens.has(nodeId);
  }

  get(nodeId: string): string | null | undefined {
    return this.tokens.get(nodeId);
  }

  get size(): number {
    return this.tokens.size;
  }
}

/** The process's tokens, filled at start and by the token routes. */
export const agentTokens = new AgentTokens();

export type AgentTokenNode = Pick<NodeRecord, 'id' | 'agentUrl'> & Partial<Pick<NodeRecord, 'connection'>>;

export interface AgentTokenDeps {
  tokens: AgentTokens;
  /** The shared INTERNAL_API_TOKEN. */
  shared: string;
  /** NODE_AGENT_URL, the single-node fallback `agentUrlFor` uses. */
  fallback: string;
  listNodes: () => Promise<AgentTokenNode[]>;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function tokenOf(tokens: AgentTokens, nodeId: string): string {
  const token = tokens.get(nodeId);
  if (token === null) throw new AgentTokenError(`the agent token of node ${nodeId} cannot be opened (SECRETS_KEY changed?); mint a new one`);
  return token as string;
}

/**
 * The value of the internal-token header for a call to `url`: the node's own
 * token when it has one, else the shared token.
 */
export async function agentTokenFor(url: string, deps: AgentTokenDeps): Promise<string> {
  const { tokens, shared } = deps;
  if (tokens.size === 0) return shared;

  const linked = linkNodeOf(url);
  if (linked !== null) return tokens.has(linked) ? tokenOf(tokens, linked) : shared;

  const origin = originOf(url);
  if (origin === null) return shared;
  const matching = (await deps.listNodes()).filter((n) => originOf(resolveAgentUrl(n, deps.fallback)) === origin);
  const withToken = matching.filter((n) => tokens.has(n.id));
  if (withToken.length === 0) return shared;
  if (matching.length > 1) {
    throw new AgentTokenError(`several nodes answer on ${origin} and one of them has its own agent token; give each node its own agent URL`);
  }
  return tokenOf(tokens, withToken[0].id);
}

export interface LoadedAgentTokens {
  loaded: number;
  /** Nodes whose token did not open; the orchestrator sends them nothing until a new one is minted. */
  unreadable: string[];
  /** Tokens still sealed with SECRETS_KEY_PREVIOUS, sealed again with the current key — to store. */
  rewrap: { id: string; sealed: string }[];
}

/** Open every stored token into `tokens`. Without a box, every one is unreadable. */
export function loadAgentTokens(tokens: AgentTokens, box: SecretBox | null, stored: { id: string; sealed: string }[]): LoadedAgentTokens {
  const result: LoadedAgentTokens = { loaded: 0, unreadable: [], rewrap: [] };
  for (const { id, sealed } of stored) {
    if (!box) {
      tokens.setUnreadable(id);
      result.unreadable.push(id);
      continue;
    }
    try {
      const token = box.open(sealed, agentTokenAad(id));
      tokens.set(id, token);
      result.loaded++;
      if (box.needsRewrap(sealed)) result.rewrap.push({ id, sealed: box.seal(token, agentTokenAad(id)) });
    } catch {
      tokens.setUnreadable(id);
      result.unreadable.push(id);
    }
  }
  return result;
}

let nodeSource: () => Promise<AgentTokenNode[]> = async () => [];
let nodeFallback = process.env.NODE_AGENT_URL || 'http://node-agent:9100';

/** Where `currentAgentToken` reads the nodes from — the wrapped repository's `listNodes`, set once at start. */
export function configureAgentTokens(listNodes: () => Promise<AgentTokenNode[]>, fallback: string = nodeFallback): void {
  nodeSource = listNodes;
  nodeFallback = fallback;
}

/** The internal-token header for a call to `url`, from the process's tokens. Used by `agentFetch` and the terminal. */
export function currentAgentToken(url: string): Promise<string> {
  return agentTokenFor(url, { tokens: agentTokens, shared: getInternalToken(), fallback: nodeFallback, listNodes: nodeSource });
}
