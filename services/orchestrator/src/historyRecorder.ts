import { readPayload, type EventEnvelope } from 'shared';
import type { Repository } from './types.js';
import { gpuSummary, checkedGpus } from './nodeGpus.js';
import { HISTORY_RETENTION_MS, NodeMinuteAverager, serverSampleRows, type ServerStatsPayload } from './resourceHistory.js';

// Resource history, the side that writes: node heartbeats go into a per-minute
// average in memory, written once a minute in one batch; each node's
// `stats.servers` summary is checked and written as it arrives; a sweep drops
// what is older than the retention. See resourceHistory.ts for the pure half.

interface NodeBeatPayload {
  nodeId?: string;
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

export interface HistoryRecorder {
  /** A `heartbeat.node` event; only the beats that carry resources count. */
  recordNodeBeat(envelope: EventEnvelope): void;
  /** A `stats.servers` event from a node's agent. */
  recordServerStats(envelope: EventEnvelope): Promise<number>;
  /** Write every node minute that has ended. */
  flushNodes(): Promise<number>;
  /** Drop samples past the retention. */
  sweep(): Promise<number>;
}

export function createHistoryRecorder(repo: Repository, now: () => number = Date.now): HistoryRecorder {
  const nodes = new NodeMinuteAverager();

  return {
    recordNodeBeat(envelope) {
      if (envelope.event.type !== 'heartbeat.node') return;
      const { nodeId, resources: r } = readPayload(envelope.event) as NodeBeatPayload;
      if (!nodeId || r?.cpuPercent === undefined || r.ramUsedMb === undefined) return;
      const { gpus, ...rest } = r;
      nodes.add(nodeId, { ...rest, cpuPercent: r.cpuPercent, ramUsedMb: r.ramUsedMb, ...gpuSummary(checkedGpus(gpus)) }, now());
    },

    async recordServerStats(envelope) {
      if (envelope.event.type !== 'stats.servers') return 0;
      const payload = readPayload(envelope.event) as ServerStatsPayload;
      const owner = new Map((await repo.listDeployments()).map((d) => [d.id, d.nodeId]));
      const rows = serverSampleRows(payload, (id) => owner.get(id), now());
      await repo.addServerSamples(rows);
      return rows.length;
    },

    async flushNodes() {
      const rows = nodes.flush(now());
      // A row for a node deregistered this minute would come back as history of
      // a node that is gone — keep only the ones still registered.
      const known = new Set((await repo.listNodes()).map((n) => n.id));
      const kept = rows.filter((r) => known.has(r.nodeId));
      await repo.addNodeSamples(kept);
      return kept.length;
    },

    async sweep() {
      return repo.deleteSamplesBefore(new Date(now() - HISTORY_RETENTION_MS).toISOString());
    },
  };
}
