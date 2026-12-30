import type { NodeGpu, NodeRouting } from 'shared';
import type { NodeRecord, Repository } from './types.js';

// What every node heartbeat says, kept in memory instead of written per beat.
//
// A node beats once a second, and every beat used to be an upsert of its row:
// on a one-node install that was ~126 MB/hour of database writes (~3 GB/day)
// for a value nobody reads more than a few times a minute. Liveness is only
// ever compared against "now" (healthy < 3 s, offline >= 10 s), so it belongs
// in memory; the row is written when something real changes, and otherwise
// at most once a minute so a restart still starts from recent figures.
//
// Readers do not change: `withLiveNodes` wraps the repository so `listNodes`
// returns each row with the live heartbeat laid over it. This assumes one
// orchestrator per database — two would each only know their own beats.

/** How often a node's row is written while nothing about it changes. */
export const PERSIST_EVERY_MS = 60_000;

/** The part of a node record a heartbeat refreshes. */
export type LiveFields = Pick<
  NodeRecord,
  'lastHeartbeat' | 'cpuPercent' | 'cpuCores' | 'ramUsedMb' | 'ramTotalMb' | 'diskUsedGb' | 'diskTotalGb'
>;

/** What a heartbeat carries; a resource left out means "not in this beat", never "now unknown". */
export interface HeartbeatFields {
  lastHeartbeat: string;
  agentUrl?: string;
  connection?: 'outbound';
  cpuPercent?: number;
  cpuCores?: number;
  ramUsedMb?: number;
  ramTotalMb?: number;
  diskUsedGb?: number;
  diskTotalGb?: number;
  /**
   * The node's GPUs, already checked. Undefined: this beat says nothing about
   * them (a liveness-only beat). An empty list: the node has none to show.
   * Kept in memory only — they change every beat and nothing reads them
   * after a restart before the next beat arrives.
   */
  gpus?: NodeGpu[];
  /** Which messages carry the node id in their key (#604); an older agent says nothing. In memory only. */
  routing?: NodeRouting;
}

const RESOURCE_KEYS = ['cpuPercent', 'cpuCores', 'ramUsedMb', 'ramTotalMb', 'diskUsedGb', 'diskTotalGb'] as const;

/** What was last written for a node, to tell a real change from another beat. */
interface Persisted {
  at: number;
  agentUrl?: string;
  connection?: 'outbound';
  cpuCores?: number;
  ramTotalMb?: number;
  diskTotalGb?: number;
}

/**
 * Whether a beat should be written to the database. Pure.
 *
 * Always for a node not written since this process started; when the agent's
 * address or connection changes, since calls are routed by them; when the
 * node's capacity changes (cores, total RAM or disk), since placement and
 * plan checks read it; and otherwise once {@link PERSIST_EVERY_MS} has passed.
 * Usage figures (CPU %, RAM used) change every beat and wait for the minute.
 */
export function shouldPersist(last: Persisted | undefined, beat: HeartbeatFields, now: number): boolean {
  if (!last) return true;
  if (beat.agentUrl !== undefined && beat.agentUrl !== last.agentUrl) return true;
  if (beat.connection !== undefined && beat.connection !== last.connection) return true;
  for (const key of ['cpuCores', 'ramTotalMb', 'diskTotalGb'] as const) {
    if (beat[key] !== undefined && beat[key] !== last[key]) return true;
  }
  return now - last.at >= PERSIST_EVERY_MS;
}

export class LiveNodes {
  private live = new Map<string, Partial<LiveFields> & { lastHeartbeat: string }>();
  private persisted = new Map<string, Persisted>();
  private gpus = new Map<string, NodeGpu[]>();
  private routing = new Map<string, NodeRouting>();

  /** What the node's last beat said about its keys, or undefined when none arrived since this process started. */
  routingOf(id: string): NodeRouting | undefined {
    return this.routing.get(id);
  }

  /** Take in one beat; returns the node's live fields after it, for writing. */
  record(id: string, beat: HeartbeatFields): Partial<LiveFields> & { lastHeartbeat: string } {
    const next = { ...this.live.get(id), lastHeartbeat: beat.lastHeartbeat };
    for (const key of RESOURCE_KEYS) if (beat[key] !== undefined) next[key] = beat[key];
    this.live.set(id, next);
    // Every beat replaces it: an agent that was rolled back no longer listens on its own key.
    this.routing.set(id, beat.routing ?? { commands: false, reports: false });
    if (beat.gpus?.length) this.gpus.set(id, beat.gpus);
    else if (beat.gpus) this.gpus.delete(id);
    return next;
  }

  shouldPersist(id: string, beat: HeartbeatFields, now: number): boolean {
    return shouldPersist(this.persisted.get(id), beat, now);
  }

  markPersisted(id: string, beat: HeartbeatFields, now: number): void {
    const last = this.persisted.get(id);
    this.persisted.set(id, {
      at: now,
      agentUrl: beat.agentUrl ?? last?.agentUrl,
      connection: beat.connection ?? last?.connection,
      cpuCores: beat.cpuCores ?? last?.cpuCores,
      ramTotalMb: beat.ramTotalMb ?? last?.ramTotalMb,
      diskTotalGb: beat.diskTotalGb ?? last?.diskTotalGb,
    });
  }

  /** Drop everything known about a node — after it is deregistered, its next beat is a first one again. */
  forget(id: string): void {
    this.live.delete(id);
    this.persisted.delete(id);
    this.gpus.delete(id);
    this.routing.delete(id);
  }

  /** `node` with the live heartbeat laid over it; the newer heartbeat time wins. GPUs exist only here. */
  overlay(node: NodeRecord): NodeRecord {
    const live = this.live.get(node.id);
    if (!live) return node;
    const liveIsNewer = new Date(live.lastHeartbeat).getTime() >= new Date(node.lastHeartbeat).getTime();
    if (!liveIsNewer) return node;
    const gpus = this.gpus.get(node.id);
    return { ...node, ...live, ...(gpus ? { gpus } : {}) };
  }
}

/**
 * `repo` with node reads (`listNodes`, and the record `registerNode` returns)
 * showing the live heartbeat, and a deregistration also forgetting it. Every other method passes straight through.
 */
export function withLiveNodes<R extends Repository>(repo: R, live: LiveNodes): R {
  return new Proxy(repo, {
    get(target, prop, receiver) {
      if (prop === 'listNodes') {
        return async () => (await target.listNodes()).map((n) => live.overlay(n));
      }
      if (prop === 'registerNode') {
        // Editing a node returns its row, whose heartbeat may be up to a minute old.
        return async (input: Parameters<Repository['registerNode']>[0]) => live.overlay(await target.registerNode(input));
      }
      if (prop === 'deleteNode') {
        return async (id: string) => {
          live.forget(id);
          await target.deleteNode(id);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
