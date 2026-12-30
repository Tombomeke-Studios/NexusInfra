import { readPayload, type EventEnvelope } from 'shared';
import type { NodeHealth, NodeRecord, Repository } from './types.js';
import { LiveNodes, type HeartbeatFields } from './liveNodes.js';
import { checkedGpus } from './nodeGpus.js';

// Node registry — keeps nodes current from the heartbeat stream
// (monitoring.heartbeat.node.#). Every heartbeat refreshes lastHeartbeat; the ones
// that carry a resource snapshot (every 5s) also update CPU/RAM/disk. Beats land in
// memory (liveNodes.ts); the `nodes` row is written on a real change or once a minute.

// Health thresholds match Control Room (services/control-room/src/index.ts) so both
// derive the same status from a node's last-seen time.
export const DEGRADED_MS = 3000;
export const OFFLINE_MS = 10000;

/** Derives a node's health from how long ago its last heartbeat arrived. */
export function nodeHealth(node: NodeRecord, now: number): NodeHealth {
  const age = now - new Date(node.lastHeartbeat).getTime();
  if (age >= OFFLINE_MS) return 'offline';
  if (age >= DEGRADED_MS) return 'degraded';
  return 'healthy';
}

interface NodeHeartbeatPayload {
  nodeId?: string;
  timestamp?: string;
  /** Where this node's agent API is reachable, so calls route to the owning node (#171). */
  agentUrl?: string;
  /** `outbound`: the agent dials in over an agent link and has no address (#416). */
  connection?: string;
  /** Which messages carry the node id in their routing key (#604). */
  routing?: { commands?: unknown; reports?: unknown };
  resources?: {
    cpuPercent?: number;
    cpuCores?: number;
    ramUsedMb?: number;
    ramTotalMb?: number;
    diskUsedGb?: number;
    diskTotalGb?: number;
    gpus?: unknown;
  };
}

export interface NodeRegistry {
  handleHeartbeat(envelope: EventEnvelope): Promise<void>;
}

/**
 * Creates a node registry backed by `repo`. `handleHeartbeat` decodes a
 * heartbeat.node event (transparently decrypting the payload), records it in
 * `live` and, when `live` says so, upserts the node. Resource fields are only
 * carried when the pulse has them, so liveness-only beats never wipe the last
 * known capacity. Read nodes through `withLiveNodes(repo, live)` to see beats
 * that have not been written yet.
 */
export function createNodeRegistry(repo: Repository, live: LiveNodes = new LiveNodes(), now: () => number = Date.now): NodeRegistry {
  async function handleHeartbeat(envelope: EventEnvelope): Promise<void> {
    if (envelope.event.type !== 'heartbeat.node') return;
    const payload = readPayload(envelope.event) as NodeHeartbeatPayload;
    const nodeId = payload.nodeId;
    if (!nodeId) return;

    const r = payload.resources;
    const beat: HeartbeatFields = {
      lastHeartbeat: payload.timestamp ?? new Date(now()).toISOString(),
      // Only carried when advertised, so a node registered with an explicit URL
      // isn't cleared by an older agent that doesn't report one.
      agentUrl: payload.agentUrl,
      // An agent that dials in says so; one that says nothing leaves the record
      // as registered, so a direct node is never turned into anything else.
      connection: payload.connection === 'outbound' ? 'outbound' : undefined,
      cpuPercent: r?.cpuPercent,
      cpuCores: r?.cpuCores,
      ramUsedMb: r?.ramUsedMb,
      ramTotalMb: r?.ramTotalMb,
      diskUsedGb: r?.diskUsedGb,
      diskTotalGb: r?.diskTotalGb,
      // A beat with resources always says what GPUs there are — none included;
      // one without says nothing, and the last known list stands.
      gpus: r ? checkedGpus(r.gpus) : undefined,
      routing: { commands: payload.routing?.commands === true, reports: payload.routing?.reports === true },
    };
    const current = live.record(nodeId, beat);
    const at = now();
    if (!live.shouldPersist(nodeId, beat, at)) return;

    // Don't send name/location: a heartbeat only refreshes liveness/resources, so a
    // node registered with a custom name or location (#113) keeps it. On first sight
    // the create path defaults the name to the id. The resources written are the
    // latest known, not only this beat's, so a liveness-only beat that happens to
    // fall on the minute still writes current figures.
    await repo.upsertNode({
      id: nodeId,
      agentUrl: beat.agentUrl,
      connection: beat.connection,
      ...current,
    });
    live.markPersisted(nodeId, beat, at);
  }

  return { handleHeartbeat };
}
