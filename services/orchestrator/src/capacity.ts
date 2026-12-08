import type { ResourceLimits } from 'shared';
import type { DeploymentView, NodeRecord } from './types.js';

// What a node has, what it has already promised, and what is left (#275).
//
// Three different numbers get confused with each other constantly, so they are
// named separately here:
//
// - **total** — the hardware. Fixed.
// - **committed** — the sum of the caps handed to the servers placed on this
//   node. What the node has promised.
// - **used** — what is being consumed right now.
//
// Committed counts only servers that hold their cap right now (`holdsCapacity`):
// running, starting, or crashed with a restart policy that will bring them back.
// A stopped server does not use its cap, so it is reported separately as
// **reserved** (every server on the node, today's old figure) and the panel shows
// it beside the committed number instead of counting it.
//
// "How much can I still give a new server" is answered by *committed*, and the
// New Deployment form used to answer it with *used*. That is wrong twice over.
// Four servers capped at a quarter of the RAM each leave nothing to give away,
// but if they are idle the live figure looks almost empty. And Linux spends spare
// memory on page cache, so a node running nothing at all can report most of its
// RAM "used" and look full.
//
// Pure: nodes and deployments in, numbers out.

export interface NodeCapacity {
  ramTotalMb: number | null;
  /** Caps of the servers that hold capacity now (see `holdsCapacity`). */
  ramCommittedMb: number;
  /** Caps of every server on the node, stopped ones included. */
  ramReservedMb: number;
  ramUsedMb: number | null;
  cpuCoresTotal: number | null;
  cpuCoresCommitted: number;
  cpuCoresReserved: number;
  cpuUsedPercent: number | null;
}

/** The memory a single server has been promised, in MB, or 0 when it has no cap. */
export function committedRamMb(limits: ResourceLimits | undefined, nodeTotalMb: number | null | undefined): number {
  if (!limits) return 0;
  if (limits.ramMb && limits.ramMb > 0) return Math.round(limits.ramMb);
  if (limits.ramPercent && limits.ramPercent > 0 && nodeTotalMb && nodeTotalMb > 0) {
    return Math.round((limits.ramPercent / 100) * nodeTotalMb);
  }
  // An uncapped server is not free — it can take the whole node — but there is no
  // honest number to add here, so it counts as zero and the panel says elsewhere
  // that uncapped servers exist. Inventing a figure is what #250 was about.
  return 0;
}

/** The CPU a single server has been promised, in cores, or 0 when it has no cap. */
export function committedCpuCores(limits: ResourceLimits | undefined, nodeCores: number | null | undefined): number {
  if (!limits) return 0;
  if (limits.cpuCores && limits.cpuCores > 0) return limits.cpuCores;
  if (limits.cpuPercent && limits.cpuPercent > 0 && nodeCores && nodeCores > 0) {
    return (limits.cpuPercent / 100) * nodeCores;
  }
  return 0;
}

/** Round to two decimals — cores are fractional and 1.7000000000000002 helps nobody. */
const cores = (n: number) => Math.round(n * 100) / 100;

/**
 * Whether a server is using its cap now: running, starting (pending), or crashed
 * with a restart policy Docker will act on, since it comes back by itself. Failed
 * and stopped servers (suspended ones are stopped) never do. No policy set is
 * Docker's default, `no`; the panel's own auto-restart setting counts as a policy.
 */
export function holdsCapacity(d: Pick<DeploymentView, 'status' | 'resourceLimits'> & { autoRestart?: boolean }): boolean {
  if (d.status === 'running' || d.status === 'pending') return true;
  if (d.status !== 'crashed') return false;
  const policy = d.resourceLimits?.restartPolicy;
  return (policy != null && policy !== 'no') || d.autoRestart === true;
}

/**
 * A node's totals, what it has committed to the servers placed on it, and its
 * live usage.
 *
 * Committed counts the servers that hold capacity now. Stopped servers are not
 * counted but shown as reserved (committed plus their caps), so the panel can say
 * what the node would need if they all started again.
 */
export function nodeCapacity(node: NodeRecord, deployments: DeploymentView[]): NodeCapacity {
  const here = deployments.filter((d) => d.nodeId === node.id);
  const active = here.filter(holdsCapacity);
  const ram = (list: DeploymentView[]) => list.reduce((sum, d) => sum + committedRamMb(d.resourceLimits, node.ramTotalMb), 0);
  const cpu = (list: DeploymentView[]) => cores(list.reduce((sum, d) => sum + committedCpuCores(d.resourceLimits, node.cpuCores), 0));

  return {
    ramTotalMb: node.ramTotalMb ?? null,
    ramCommittedMb: ram(active),
    ramReservedMb: ram(here),
    ramUsedMb: node.ramUsedMb ?? null,
    cpuCoresTotal: node.cpuCores ?? null,
    cpuCoresCommitted: cpu(active),
    cpuCoresReserved: cpu(here),
    cpuUsedPercent: node.cpuPercent ?? null,
  };
}

/**
 * What is left to hand out, or null when the node has not reported its hardware.
 *
 * Never negative: a node can be over-committed (nothing stops you promising more
 * than exists), and "-2048 MB free" is a worse answer than "none".
 */
export function availableRamMb(capacity: NodeCapacity): number | null {
  if (capacity.ramTotalMb == null) return null;
  return Math.max(0, capacity.ramTotalMb - capacity.ramCommittedMb);
}

export function availableCpuCores(capacity: NodeCapacity): number | null {
  if (capacity.cpuCoresTotal == null) return null;
  return cores(Math.max(0, capacity.cpuCoresTotal - capacity.cpuCoresCommitted));
}

/** Whether the node has promised more than it has — possible, and worth saying. */
export function isOverCommitted(capacity: NodeCapacity): boolean {
  const ramOver = capacity.ramTotalMb != null && capacity.ramCommittedMb > capacity.ramTotalMb;
  const cpuOver = capacity.cpuCoresTotal != null && capacity.cpuCoresCommitted > capacity.cpuCoresTotal;
  return ramOver || cpuOver;
}

/** Whether the node would be over its hardware if its stopped servers started too. */
export function isOverReserved(capacity: NodeCapacity): boolean {
  const ramOver = capacity.ramTotalMb != null && capacity.ramReservedMb > capacity.ramTotalMb;
  const cpuOver = capacity.cpuCoresTotal != null && capacity.cpuCoresReserved > capacity.cpuCoresTotal;
  return ramOver || cpuOver;
}
