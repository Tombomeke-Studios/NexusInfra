import { openCredentialSecret } from './registryRoutes.js';
import type { SecretBox } from './secretBox.js';
import type { Repository } from './types.js';

// Pulling a server's image with its registry login, before the node is told to
// start it (private registries).
//
// A start command travels over RabbitMQ, which stores it, so a login must never
// ride in one. Instead, when a server has a login attached, the orchestrator
// opens it here, in memory, and asks the node's agent over the internal HTTP
// channel to pull the image with it (`POST /images/pull`). The agent answers
// 202 with a job and is asked until it is done, since a large image outlasts a
// proxy's patience. Then the start command goes out as before and the agent
// finds the image already there. Nothing of the login is kept, logged or
// returned.
//
// A server without a login does nothing here: Docker pulls a public image
// itself at start, as it always has.

export type AgentFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface RegistryPullDeps {
  repo: Repository;
  /** Null when SECRETS_KEY is missing or invalid. */
  box: SecretBox | null;
  /** The orchestrator → agent call with the internal token (`agentFetch`). */
  fetch: AgentFetch;
  /** Between two questions about a running pull; default 2 s. */
  pollMs?: number;
  /** How long a pull may take in all; default 30 minutes. */
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface EnsureImageTarget {
  agentUrl: string;
  deploymentId: string;
  image: string;
  registryCredentialId: string | null | undefined;
  /** Pull even when the image is already on the node: what an update wants. Default: only when missing. */
  force?: boolean;
}

/** A pull that could not be done; its message is safe to show and to store in the server's activity. */
export class RegistryPullError extends Error {}

export const OLD_AGENT = "this node's agent is too old to pull with a registry login — update the node agent";

/**
 * Make sure `image` is on the node, pulled with the server's login. Returns
 * null when the server has no login (nothing done), else whether the image was
 * pulled and its digest. Throws `RegistryPullError` with a reason a person can act on.
 */
export async function ensureImageOnNode(deps: RegistryPullDeps, target: EnsureImageTarget): Promise<{ pulled: boolean; digest: string | null } | null> {
  if (!target.registryCredentialId) return null;
  const { repo, box } = deps;
  const pollMs = deps.pollMs ?? 2000;
  const timeoutMs = deps.timeoutMs ?? 30 * 60 * 1000;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;

  const credential = await repo.getCredential(target.registryCredentialId);
  if (!credential) throw new RegistryPullError('the registry login attached to this server no longer exists');
  if (!box) throw new RegistryPullError('SECRETS_KEY is not set, so the panel cannot open the registry login this server pulls with');
  const password = openCredentialSecret(box, credential);
  if (password === null) throw new RegistryPullError(`the registry login ${credential.label} was stored with another SECRETS_KEY; type its password again on the System page`);

  const body = JSON.stringify({
    image: target.image,
    ifMissing: !target.force,
    auth: { username: credential.username, password, serveraddress: credential.host },
  });
  let r: Response;
  try {
    r = await deps.fetch(`${target.agentUrl}/images/pull`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  } catch (err) {
    throw new RegistryPullError(`could not reach the node's agent: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (r.status === 404) throw new RegistryPullError(OLD_AGENT);
  let job = (await r.json().catch(() => ({}))) as { id?: string | null; status?: string; pulled?: boolean; digest?: string | null; error?: string | null };
  if (!r.ok) throw new RegistryPullError(`the node refused the pull: ${job.error ?? r.status}`);

  const started = now();
  while (job.status === 'pulling') {
    if (now() - started > timeoutMs) throw new RegistryPullError(`pulling ${target.image} took too long`);
    await sleep(pollMs);
    const poll = await deps.fetch(`${target.agentUrl}/images/pull/${encodeURIComponent(String(job.id))}`).catch(() => null);
    if (!poll) continue; // a blip; ask again
    if (poll.status === 404) throw new RegistryPullError("the node's agent lost track of the pull (did it restart?)");
    job = (await poll.json().catch(() => ({ status: 'pulling', id: job.id }))) as typeof job;
  }
  if (job.status !== 'done') throw new RegistryPullError(`pulling ${target.image} with login ${credential.label} failed: ${job.error ?? 'unknown error'}`);

  if (job.pulled) {
    await repo.touchCredential(credential.id, new Date(now()).toISOString());
    await repo.appendDeploymentEvent(target.deploymentId, 'image-pulled', `pulled ${target.image} with login ${credential.label}`);
  }
  return { pulled: job.pulled === true, digest: job.digest ?? null };
}

/** `ensureImageOnNode` with its dependencies bound — what api.ts, reconcile and migrate are handed. */
export type EnsureImage = (target: EnsureImageTarget) => Promise<{ pulled: boolean; digest: string | null } | null>;

export function createEnsureImage(deps: RegistryPullDeps): EnsureImage {
  return (target) => ensureImageOnNode(deps, target);
}
