import { buildEnvelope, type EventEnvelope, type ServerMinuteStats } from 'shared';
import type { ContainerStats } from './stats.js';

// Resource history, the agent's half: what each running server used, averaged
// per minute, published as one non-persistent `stats.servers` event per node per
// minute. The Orchestrator stores the rows; nothing here is written to disk.
//
// One sample every SAMPLE_EVERY_MS rather than Docker's one-a-second stream: a
// minute's average does not need sixty readings, and every stats call costs the
// daemon a little.

export const SAMPLE_EVERY_MS = 10_000;
const MINUTE_MS = 60_000;

/** One reading of one server, as `runtime.sampleServers` takes it. */
export interface ServerReading {
  deploymentId: string;
  stats: ContainerStats;
}

interface Sums {
  samples: number;
  cpuPercent: number;
  cpuCores: number;
  memUsedMb: number;
  memLimitMb: number;
  rxKb: number;
  txKb: number;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** The start of the minute `at` falls in. */
export function minuteOf(at: number): number {
  return Math.floor(at / MINUTE_MS) * MINUTE_MS;
}

/**
 * What a server is measured against: its own CPU cap, or the machine's cores
 * when it has none (or the cap could not be read). Memory's limit is already
 * the cap or the host's RAM, as Docker reports it.
 */
function coresOf(stats: ContainerStats): number {
  return stats.cpuLimitCores ?? stats.onlineCpus;
}

/**
 * Collects readings and hands back one row per server per finished minute. Pure
 * apart from the clock the caller passes in.
 *
 * Network counters are cumulative and start over when a container is recreated,
 * so a minute's traffic is the sum of the differences between readings; a
 * counter that went down started over, and counts from zero. The first reading
 * of a server only sets the baseline — it says nothing about the minute before.
 */
export class ServerStatsAccumulator {
  private minutes = new Map<number, Map<string, Sums>>();
  private counters = new Map<string, { rxKb: number; txKb: number }>();

  add(readings: ServerReading[], at: number): void {
    const minute = minuteOf(at);
    let rows = this.minutes.get(minute);
    if (!rows) this.minutes.set(minute, (rows = new Map()));
    const seen = new Set<string>();
    for (const { deploymentId, stats } of readings) {
      seen.add(deploymentId);
      const last = this.counters.get(deploymentId);
      const rx = last ? delta(last.rxKb, stats.rxKb) : 0;
      const tx = last ? delta(last.txKb, stats.txKb) : 0;
      this.counters.set(deploymentId, { rxKb: stats.rxKb, txKb: stats.txKb });

      const sums = rows.get(deploymentId) ?? { samples: 0, cpuPercent: 0, cpuCores: 0, memUsedMb: 0, memLimitMb: 0, rxKb: 0, txKb: 0 };
      sums.samples += 1;
      sums.cpuPercent += stats.cpuPercent;
      sums.cpuCores += coresOf(stats);
      sums.memUsedMb += stats.memUsedMb;
      sums.memLimitMb += stats.memLimitMb;
      sums.rxKb += rx;
      sums.txKb += tx;
      rows.set(deploymentId, sums);
    }
    // A server that stopped has no baseline any more: when it comes back its
    // counters start over, and that is not traffic.
    for (const id of this.counters.keys()) if (!seen.has(id)) this.counters.delete(id);
  }

  /** Every minute that ended before `now`, oldest first, and forgets them. */
  flush(now: number): { minute: string; servers: ServerMinuteStats[] }[] {
    const current = minuteOf(now);
    const done: { minute: string; servers: ServerMinuteStats[] }[] = [];
    for (const minute of [...this.minutes.keys()].sort((a, b) => a - b)) {
      if (minute >= current) continue;
      const rows = this.minutes.get(minute)!;
      this.minutes.delete(minute);
      if (rows.size === 0) continue;
      done.push({
        minute: new Date(minute).toISOString(),
        servers: [...rows].map(([deploymentId, s]) => ({
          deploymentId,
          cpuPercent: round1(s.cpuPercent / s.samples),
          cpuCores: round1(s.cpuCores / s.samples),
          memUsedMb: round1(s.memUsedMb / s.samples),
          memLimitMb: round1(s.memLimitMb / s.samples),
          rxKb: round1(s.rxKb),
          txKb: round1(s.txKb),
        })),
      });
    }
    return done;
  }
}

function delta(previous: number, current: number): number {
  return current >= previous ? current - previous : current;
}

export interface ServerSamplerDeps {
  nodeId: string;
  sampleServers: () => Promise<ServerReading[]>;
  publish: (routingKey: string, envelope: EventEnvelope) => Promise<boolean>;
  now?: () => number;
  everyMs?: number;
}

/**
 * Takes a reading every {@link SAMPLE_EVERY_MS} and publishes each finished
 * minute on `monitoring.stats.node.{nodeId}`. A failed reading is a gap, never
 * a zero. Returns a stop function. `tick` is exposed for tests.
 */
export function startServerSampler(deps: ServerSamplerDeps): { stop: () => void; tick: () => Promise<void> } {
  const now = deps.now ?? Date.now;
  const acc = new ServerStatsAccumulator();
  const routingKey = `monitoring.stats.node.${deps.nodeId}`;
  let busy = false;

  const tick = async () => {
    if (busy) return; // a slow daemon must not pile readings up
    busy = true;
    try {
      try {
        acc.add(await deps.sampleServers(), now());
      } catch {
        // Docker did not answer: this reading is missing, the minute still has the others.
      }
      for (const { minute, servers } of acc.flush(now())) {
        const envelope = buildEnvelope(`node-agent:${deps.nodeId}`, {
          type: 'stats.servers',
          payload: { nodeId: deps.nodeId, minute, servers },
        });
        await deps.publish(routingKey, envelope).catch(() => false);
      }
    } finally {
      busy = false;
    }
  };

  const handle = setInterval(() => void tick(), deps.everyMs ?? SAMPLE_EVERY_MS);
  handle.unref?.();
  return { stop: () => clearInterval(handle), tick };
}
