import type { IncomingMessage } from 'http';
import type { Request, Response, NextFunction } from 'express';
import { acceptedInternalTokens, DEV_INTERNAL_TOKEN, INTERNAL_TOKEN_HEADER, tokenAccepted } from 'shared';

// Guards the Node Agent's internal surface (#169). These endpoints drive Docker
// directly — exec, file writes, an interactive shell — so they must only be
// callable by the Orchestrator over the private network. Without this, anyone who
// can reach the agent's port has unauthenticated command execution in every
// container, bypassing the Orchestrator's JWT entirely.
//
// Mount AFTER /health so probes stay open.

/** Express middleware requiring the shared internal token. */
export function requireInternalToken(expected: string | string[] = acceptedInternalTokens()) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const provided = req.headers[INTERNAL_TOKEN_HEADER];
    if (tokenAccepted(typeof provided === 'string' ? provided : undefined, expected)) {
      next();
      return;
    }
    res.status(401).json({ error: 'invalid or missing internal token' });
  };
}

/**
 * Same check for a WebSocket upgrade, which can't run Express middleware.
 * Browsers can't set headers on a WS handshake, but this hop is Orchestrator →
 * Agent (a server-side client), so the header is available here.
 */
export function upgradeAuthorized(req: IncomingMessage, expected: string | string[] = acceptedInternalTokens()): boolean {
  const provided = req.headers[INTERNAL_TOKEN_HEADER];
  return tokenAccepted(typeof provided === 'string' ? provided : undefined, expected);
}

// A token of this node's own (#582). With AGENT_TOKEN set the agent accepts that
// token and nothing else: the shared INTERNAL_API_TOKEN, which every node used to
// hold, no longer opens it. The orchestrator mints it (`POST /nodes/:id/agent-token`)
// and sends it on every call to this node. Unset: the shared token, as before.
const MIN_AGENT_TOKEN_LENGTH = 32;

function ownToken(env: Record<string, string | undefined>): string | undefined {
  const token = env.AGENT_TOKEN?.trim();
  return token ? token : undefined;
}

/** Every token this agent accepts: its own when it has one, else the shared one(s). */
export function agentAcceptedTokens(env: Record<string, string | undefined> = process.env): string[] {
  const own = ownToken(env);
  if (own) return [own];
  const shared = env.INTERNAL_API_TOKEN || DEV_INTERNAL_TOKEN;
  const previous = env.INTERNAL_API_TOKEN_PREVIOUS;
  return previous && previous !== shared ? [shared, previous] : [shared];
}

/** Why AGENT_TOKEN cannot be used, in one sentence that never contains it; null when it can (or is unset). */
export function agentTokenProblem(env: Record<string, string | undefined> = process.env): string | null {
  const own = ownToken(env);
  if (own === undefined) return null;
  if (own.length < MIN_AGENT_TOKEN_LENGTH) return `AGENT_TOKEN is shorter than ${MIN_AGENT_TOKEN_LENGTH} characters; use the token the orchestrator minted (POST /nodes/:id/agent-token).`;
  return null;
}
