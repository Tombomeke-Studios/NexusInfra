import type { NodeSampleRecord, ServerSampleRecord } from './types.js';

// Resource history — the pure half. Nodes beat every few seconds; their
// resources are averaged here, in memory, into one row per node per minute.
// Servers arrive already averaged per minute from their node's agent
// (`stats.servers`). Both are kept for {@link HISTORY_RETENTION_MS} and read
// back grouped into buckets, so a 7-day chart is a few hundred points rather
// than ten thousand.

const MINUTE_MS = 60_000;

/** How long samples are kept. The longest range a chart offers. */
export const HISTORY_RETENTION_MS = 7 * 24 * 60 * MINUTE_MS;

/** The ranges a chart can ask for, and how many minutes each of its points covers. */
export const HISTORY_RANGES = {
  '1h': { minutes: 60, bucketMinutes: 1 },
  '3h': { minutes: 180, bucketMinutes: 1 },
  '24h': { minutes: 1440, bucketMinutes: 5 },
  '7d': { minutes: 10_080, bucketMinutes: 30 },
} as const;
export type HistoryRange = keyof typeof HISTORY_RANGES;

/** The range a query names; anything else is null (a 400), never a silent default. */
export function parseRange(value: unknown): HistoryRange | null {
  if (value === undefined) return '1h';
  return typeof value === 'string' && Object.hasOwn(HISTORY_RANGES, value) ? (value as HistoryRange) : null;
}

export function minuteOf(at: number): number {
  return Math.floor(at / MINUTE_MS) * MINUTE_MS;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const isAmount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

// ── Nodes: averaged from heartbeats ──────────────────────────────────────────

/** The resources one heartbeat carried. */
export interface NodeReading {
  cpuPercent: number;
  cpuCores?: number;
  ramUsedMb: number;
  ramTotalMb?: number;
  diskUsedGb?: number;
  diskTotalGb?: number;
  /** The GPUs summed up (nodeGpus.ts `gpuSummary`); absent on a node without one. */
  gpuPercent?: number;
  gpuMemUsedMb?: number;
  gpuMemTotalMb?: number;
}

interface NodeSums {
  n: number;
  cpuPercent: number;
  ramUsedMb: number;
  /** GPU usage over only the beats that reported it, so a minute a card appeared in is not diluted. */
  gpu: { n: number; sum: number };
  gpuMem: { n: number; sum: number };
  last: NodeReading;
}

/**
 * Averages node heartbeats per minute. Usage (CPU, RAM used) is the minute's
 * mean; capacity and disk are the last value seen — they do not move within a
 * minute, and disk is measured far less often than every beat.
 */
export class NodeMinuteAverager {
  private minutes = new Map<number, Map<string, NodeSums>>();

  add(nodeId: string, reading: NodeReading, at: number): void {
    if (!isAmount(reading.cpuPercent) || !isAmount(reading.ramUsedMb)) return;
    const minute = minuteOf(at);
    let rows = this.minutes.get(minute);
    if (!rows) this.minutes.set(minute, (rows = new Map()));
    const sums = rows.get(nodeId) ?? { n: 0, cpuPercent: 0, ramUsedMb: 0, gpu: { n: 0, sum: 0 }, gpuMem: { n: 0, sum: 0 }, last: reading };
    sums.n += 1;
    sums.cpuPercent += reading.cpuPercent;
    sums.ramUsedMb += reading.ramUsedMb;
    if (isAmount(reading.gpuPercent)) {
      sums.gpu.n += 1;
      sums.gpu.sum += reading.gpuPercent;
    }
    if (isAmount(reading.gpuMemUsedMb)) {
      sums.gpuMem.n += 1;
      sums.gpuMem.sum += reading.gpuMemUsedMb;
    }
    sums.last = { ...sums.last, ...defined(reading) };
    rows.set(nodeId, sums);
  }

  /** Every node row of the minutes that ended before `now`, and forgets them. */
  flush(now: number): NodeSampleRecord[] {
    const current = minuteOf(now);
    const out: NodeSampleRecord[] = [];
    for (const minute of [...this.minutes.keys()].sort((a, b) => a - b)) {
      if (minute >= current) continue;
      for (const [nodeId, s] of this.minutes.get(minute)!) {
        out.push({
          nodeId,
          at: new Date(minute).toISOString(),
          cpuPercent: round1(s.cpuPercent / s.n),
          cpuCores: s.last.cpuCores ?? null,
          ramUsedMb: round1(s.ramUsedMb / s.n),
          ramTotalMb: s.last.ramTotalMb ?? null,
          diskUsedGb: s.last.diskUsedGb ?? null,
          diskTotalGb: s.last.diskTotalGb ?? null,
          gpuPercent: s.gpu.n ? round1(s.gpu.sum / s.gpu.n) : null,
          gpuMemUsedMb: s.gpuMem.n ? round1(s.gpuMem.sum / s.gpuMem.n) : null,
          gpuMemTotalMb: s.last.gpuMemTotalMb ?? null,
        });
      }
      this.minutes.delete(minute);
    }
    return out;
  }
}

function defined(r: NodeReading): Partial<NodeReading> {
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) as Partial<NodeReading>;
}

// ── Servers: what an agent reported ──────────────────────────────────────────

export interface ServerStatsPayload {
  nodeId?: unknown;
  minute?: unknown;
  servers?: unknown;
}

/**
 * The rows a `stats.servers` event may write. Checked, never trusted: a node
 * only reports for servers our records place on **that** node — so one agent
 * cannot write another node's servers' history, nor rows for servers that do
 * not exist — every figure is a finite, non-negative number, and the minute is
 * a real minute no further ahead than the next one.
 */
export function serverSampleRows(payload: ServerStatsPayload, nodeOf: (deploymentId: string) => string | null | undefined, now: number): ServerSampleRecord[] {
  if (typeof payload.nodeId !== 'string' || typeof payload.minute !== 'string' || !Array.isArray(payload.servers)) return [];
  const at = Date.parse(payload.minute);
  if (!Number.isFinite(at) || at !== minuteOf(at) || at > now + MINUTE_MS) return [];
  const rows: ServerSampleRecord[] = [];
  const seen = new Set<string>();
  for (const s of payload.servers as Record<string, unknown>[]) {
    if (!s || typeof s.deploymentId !== 'string' || seen.has(s.deploymentId)) continue;
    if (nodeOf(s.deploymentId) !== payload.nodeId) continue;
    const figures = [s.cpuPercent, s.cpuCores, s.memUsedMb, s.memLimitMb, s.rxKb, s.txKb];
    if (!figures.every(isAmount)) continue;
    seen.add(s.deploymentId);
    rows.push({
      deploymentId: s.deploymentId,
      at: new Date(at).toISOString(),
      cpuPercent: s.cpuPercent as number,
      cpuCores: s.cpuCores as number,
      memUsedMb: s.memUsedMb as number,
      memLimitMb: s.memLimitMb as number,
      rxKb: s.rxKb as number,
      txKb: s.txKb as number,
    });
  }
  return rows;
}

// ── Reading back: buckets ────────────────────────────────────────────────────

export interface NodeHistoryPoint {
  at: string;
  cpuPercent: number;
  cpuCores: number | null;
  ramUsedMb: number;
  ramTotalMb: number | null;
  diskUsedGb: number | null;
  diskTotalGb: number | null;
  /** Null for a bucket in which the node reported no GPU. */
  gpuPercent: number | null;
  gpuMemUsedMb: number | null;
  gpuMemTotalMb: number | null;
}

export interface ServerHistoryPoint {
  at: string;
  cpuPercent: number;
  cpuCores: number;
  memUsedMb: number;
  memLimitMb: number;
  /** Average traffic over the bucket, in KB per second. */
  rxKbps: number;
  txKbps: number;
}

export interface History<P> {
  range: HistoryRange;
  bucketMinutes: number;
  /** The window the points fall in; a bucket with no point is a gap (offline, stopped). */
  from: string;
  to: string;
  points: P[];
}

/** Where a range's window starts. */
export function rangeStart(range: HistoryRange, now: number): number {
  const { minutes, bucketMinutes } = HISTORY_RANGES[range];
  const bucketMs = bucketMinutes * MINUTE_MS;
  // Aligned to a bucket, so the same minute always falls in the same bucket.
  return Math.floor((now - minutes * MINUTE_MS) / bucketMs) * bucketMs + bucketMs;
}

function bucketsOf<S extends { at: string }>(samples: S[], range: HistoryRange, now: number): { at: number; rows: S[] }[] {
  const bucketMs = HISTORY_RANGES[range].bucketMinutes * MINUTE_MS;
  const from = rangeStart(range, now);
  const buckets = new Map<number, S[]>();
  for (const s of samples) {
    const t = Date.parse(s.at);
    if (!(t >= from) || t > now) continue;
    const key = Math.floor(t / bucketMs) * bucketMs;
    const list = buckets.get(key);
    if (list) list.push(s);
    else buckets.set(key, [s]);
  }
  return [...buckets].sort(([a], [b]) => a - b).map(([at, rows]) => ({ at, rows }));
}

const mean = (xs: number[]): number => round1(xs.reduce((a, b) => a + b, 0) / xs.length);
function meanOrNull(xs: (number | null)[]): number | null {
  const known = xs.filter((x): x is number => x !== null);
  return known.length ? mean(known) : null;
}
const last = <T>(xs: T[]): T => xs[xs.length - 1];

function envelope<P>(range: HistoryRange, now: number, points: P[]): History<P> {
  return {
    range,
    bucketMinutes: HISTORY_RANGES[range].bucketMinutes,
    from: new Date(rangeStart(range, now)).toISOString(),
    to: new Date(now).toISOString(),
    points,
  };
}

/** A node's samples as the chart reads them: one point per bucket that has data. */
export function nodeHistory(samples: NodeSampleRecord[], range: HistoryRange, now: number): History<NodeHistoryPoint> {
  const points = bucketsOf(samples, range, now).map(({ at, rows }) => ({
    at: new Date(at).toISOString(),
    cpuPercent: mean(rows.map((r) => r.cpuPercent)),
    cpuCores: last(rows).cpuCores,
    ramUsedMb: mean(rows.map((r) => r.ramUsedMb)),
    ramTotalMb: meanOrNull(rows.map((r) => r.ramTotalMb)),
    diskUsedGb: meanOrNull(rows.map((r) => r.diskUsedGb)),
    diskTotalGb: meanOrNull(rows.map((r) => r.diskTotalGb)),
    gpuPercent: meanOrNull(rows.map((r) => r.gpuPercent)),
    gpuMemUsedMb: meanOrNull(rows.map((r) => r.gpuMemUsedMb)),
    gpuMemTotalMb: meanOrNull(rows.map((r) => r.gpuMemTotalMb)),
  }));
  return envelope(range, now, points);
}

/** A server's samples as the chart reads them. Traffic becomes a rate over the minutes it was measured. */
export function serverHistory(samples: ServerSampleRecord[], range: HistoryRange, now: number): History<ServerHistoryPoint> {
  const points = bucketsOf(samples, range, now).map(({ at, rows }) => {
    const seconds = rows.length * 60;
    return {
      at: new Date(at).toISOString(),
      cpuPercent: mean(rows.map((r) => r.cpuPercent)),
      cpuCores: mean(rows.map((r) => r.cpuCores)),
      memUsedMb: mean(rows.map((r) => r.memUsedMb)),
      memLimitMb: mean(rows.map((r) => r.memLimitMb)),
      rxKbps: round1(rows.reduce((a, r) => a + r.rxKb, 0) / seconds),
      txKbps: round1(rows.reduce((a, r) => a + r.txKb, 0) / seconds),
    };
  });
  return envelope(range, now, points);
}

/** A group's history (group extras): each member's own series, and the group's summed. */
export interface GroupHistory {
  range: HistoryRange;
  bucketMinutes: number;
  from: string;
  to: string;
  /** Per bucket, the members that reported in it added up; a bucket none reported in is a gap. */
  total: ServerHistoryPoint[];
  members: Array<{ deploymentId: string; name: string; points: ServerHistoryPoint[] }>;
}

/** Add the members' series bucket by bucket. Only the members that have a point count: never a 0 for one that does not. */
export function groupHistory(range: HistoryRange, now: number, members: Array<{ deploymentId: string; name: string; history: History<ServerHistoryPoint> }>): GroupHistory {
  const sums = new Map<string, ServerHistoryPoint>();
  for (const m of members) {
    for (const p of m.history.points) {
      const s = sums.get(p.at);
      sums.set(
        p.at,
        s
          ? {
              at: p.at,
              cpuPercent: round1(s.cpuPercent + p.cpuPercent),
              cpuCores: round1(s.cpuCores + p.cpuCores),
              memUsedMb: round1(s.memUsedMb + p.memUsedMb),
              memLimitMb: round1(s.memLimitMb + p.memLimitMb),
              rxKbps: round1(s.rxKbps + p.rxKbps),
              txKbps: round1(s.txKbps + p.txKbps),
            }
          : { ...p }
      );
    }
  }
  const frame = envelope<ServerHistoryPoint>(range, now, []);
  return {
    range: frame.range,
    bucketMinutes: frame.bucketMinutes,
    from: frame.from,
    to: frame.to,
    total: [...sums.values()].sort((a, b) => a.at.localeCompare(b.at)),
    members: members.map((m) => ({ deploymentId: m.deploymentId, name: m.name, points: m.history.points })),
  };
}
