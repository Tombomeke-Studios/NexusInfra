import { PortConflictError, planPorts, rangeOf, type PortPlan, type TakenPorts } from './portPool.js';
import type { NodeRecord, Repository } from './types.js';

// The repository side of host ports (#233): what a node's servers hold, and
// taking a set for one server. Pure decisions live in portPool.ts.

/**
 * Host ports something other than the panel's servers already publishes on a
 * node — another stack's containers — keyed by port, naming the container. The
 * node reports them (`GET /ports/in-use` on its agent); empty when it cannot.
 */
export type ExternalPorts = Map<number, string>;

export async function takenPorts(repo: Repository, nodeId: string, external: ExternalPorts = new Map()): Promise<TakenPorts> {
  const names = new Map((await repo.listDeployments()).map((d) => [d.id, d.name]));
  const taken: TakenPorts = new Map();
  for (const a of await repo.listPortAllocations({ nodeId })) {
    taken.set(a.port, { deploymentId: a.deploymentId, name: names.get(a.deploymentId) ?? 'another server' });
  }
  // Not a server of this panel, so no deployment holds it — but Docker will
  // refuse the bind all the same, and `auto` must step over it.
  for (const [port, container] of external) {
    if (!taken.has(port)) taken.set(port, { deploymentId: '', name: `${container} (not managed by NexusInfra)` });
  }
  return taken;
}

export type Allocation = PortPlan;

/** Options for a check or a claim: `allowOutsideRange` is an administrator's "Continue anyway" (#520). */
export interface PortOptions {
  allowOutsideRange?: boolean;
}

/** Plan a server's ports on a node without writing anything — for a check before other work. */
export async function checkPorts(repo: Repository, node: NodeRecord, ports: Record<string, string>, self?: string, external?: ExternalPorts, options: PortOptions = {}): Promise<Allocation> {
  return planPorts({ ports, range: rangeOf(node), taken: await takenPorts(repo, node.id, external), self, allowOutsideRange: options.allowOutsideRange });
}

/**
 * A game's standard ports where this node can give them out, or else free ones
 * from its range: nobody asked for the standard ones by number, so a node that
 * does not allow them, or a server that has them, is no reason to refuse.
 * Consecutive, as a game like Valheim expects its query port right after its own.
 */
export async function gamePorts(repo: Repository, node: NodeRecord, standard: Record<string, string>, external?: ExternalPorts): Promise<Record<string, string>> {
  const range = rangeOf(node);
  if (!range || (await checkPorts(repo, node, standard, undefined, external)).ok) return standard;
  const taken = await takenPorts(repo, node.id, external);
  const containers = Object.values(standard);
  for (let start = range.start; start + containers.length - 1 <= range.end; start++) {
    if (containers.every((_, i) => !taken.has(start + i))) return Object.fromEntries(containers.map((c, i) => [String(start + i), c]));
  }
  // Nothing fits: let the planner say the range is full.
  return { auto: containers[0] };
}

/** The first of a server's host ports another container on the node already publishes, or null. */
export function externalClash(ports: Record<string, string>, external: ExternalPorts): string | null {
  for (const key of Object.keys(ports)) {
    const holder = external.get(Number(key));
    if (holder) return `port ${key} is already used by ${holder} (not managed by NexusInfra) on this node`;
  }
  return null;
}

/**
 * Plan and write a server's ports on a node. The write can still lose a race to
 * another request that planned the same port a moment earlier; the unique
 * constraint catches that, and it is reported like any other conflict.
 */
export async function allocatePorts(repo: Repository, deploymentId: string, node: NodeRecord, ports: Record<string, string>, external?: ExternalPorts, options: PortOptions = {}): Promise<Allocation> {
  const plan = await checkPorts(repo, node, ports, deploymentId, external, options);
  if (!plan.ok) return plan;
  try {
    await repo.replacePortAllocations(deploymentId, node.id, plan.hostPorts);
  } catch (err) {
    if (err instanceof PortConflictError) return { ok: false, status: 409, error: `port ${err.port} was just taken by another server on this node` };
    throw err;
  }
  return plan;
}

/**
 * Record the ports servers from before #233 already hold, so the check knows
 * about them. Idempotent; a pair of old servers that already clash keeps its
 * first claimant, and the second is left for its owner to fix.
 */
export async function backfillPortAllocations(repo: Repository): Promise<number> {
  let added = 0;
  // Oldest first, so a clash stays with whoever held the port first — the list
  // itself is newest first, which handed it to the newcomer (#358).
  const oldestFirst = (await repo.listDeployments()).sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  );
  for (const d of oldestFirst) {
    if (!d.nodeId) continue;
    if ((await repo.listPortAllocations({ deploymentId: d.id })).length) continue;
    const config = await repo.getDeploymentConfig(d.id);
    const ports = Object.keys(config?.ports ?? {}).map(Number).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535);
    if (!ports.length) continue;
    const taken = await takenPorts(repo, d.nodeId);
    const free = ports.filter((p) => !taken.has(p));
    if (!free.length) continue;
    await repo.replacePortAllocations(d.id, d.nodeId, free).catch(() => undefined);
    added += free.length;
  }
  return added;
}
