import { describe, it, expect } from 'vitest';
import { NodeMinuteAverager, nodeHistory, parseRange, rangeStart, serverHistory, serverSampleRows } from './resourceHistory.js';
import { groupHistory } from './resourceHistory.js';
import type { NodeSampleRecord, ServerSampleRecord } from './types.js';

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();

describe('parseRange', () => {
  it('takes the four ranges and defaults to the past hour', () => {
    for (const r of ['1h', '3h', '24h', '7d']) expect(parseRange(r)).toBe(r);
    expect(parseRange(undefined)).toBe('1h');
  });

  it('refuses anything else instead of guessing', () => {
    for (const r of ['30d', '', 'constructor', '__proto__', ['1h'], 1]) expect(parseRange(r)).toBeNull();
  });
});

describe('NodeMinuteAverager', () => {
  it('averages usage per minute and keeps the latest capacity', () => {
    const avg = new NodeMinuteAverager();
    avg.add('n1', { cpuPercent: 10, ramUsedMb: 1000, ramTotalMb: 8000, cpuCores: 4 }, T0);
    avg.add('n1', { cpuPercent: 30, ramUsedMb: 2000 }, T0 + 5_000);
    avg.add('n1', { cpuPercent: 99, ramUsedMb: 9000 }, T0 + MIN); // next minute, still open
    const rows = avg.flush(T0 + MIN + 1);
    expect(rows).toEqual([
      { nodeId: 'n1', at: iso(T0), cpuPercent: 20, cpuCores: 4, ramUsedMb: 1500, ramTotalMb: 8000, diskUsedGb: null, diskTotalGb: null, gpuPercent: null, gpuMemUsedMb: null, gpuMemTotalMb: null },
    ]);
    expect(avg.flush(T0 + MIN + 1)).toEqual([]);
    expect(avg.flush(T0 + 2 * MIN)).toHaveLength(1);
  });

  it('averages GPU use over the beats that reported it, and keeps the latest GPU memory total', () => {
    const avg = new NodeMinuteAverager();
    avg.add('n1', { cpuPercent: 10, ramUsedMb: 1, gpuPercent: 20, gpuMemUsedMb: 400, gpuMemTotalMb: 2048 }, T0);
    avg.add('n1', { cpuPercent: 10, ramUsedMb: 1 }, T0 + 5_000); // the card was not read this beat
    avg.add('n1', { cpuPercent: 10, ramUsedMb: 1, gpuPercent: 60, gpuMemUsedMb: 600, gpuMemTotalMb: 2048 }, T0 + 10_000);
    expect(avg.flush(T0 + MIN)[0]).toMatchObject({ gpuPercent: 40, gpuMemUsedMb: 500, gpuMemTotalMb: 2048 });
  });

  it('ignores a beat whose figures are not amounts', () => {
    const avg = new NodeMinuteAverager();
    avg.add('n1', { cpuPercent: Number.NaN, ramUsedMb: 1 }, T0);
    avg.add('n1', { cpuPercent: -1, ramUsedMb: 1 }, T0);
    expect(avg.flush(T0 + MIN)).toEqual([]);
  });
});

describe('serverSampleRows', () => {
  const server = { deploymentId: 'd1', cpuPercent: 50, cpuCores: 2, memUsedMb: 1000, memLimitMb: 4000, rxKb: 600, txKb: 60 };
  const nodeOf = (id: string) => ({ d1: 'n1', d2: 'n2' })[id];

  it('keeps a well-formed row for a server on the reporting node', () => {
    expect(serverSampleRows({ nodeId: 'n1', minute: iso(T0), servers: [server] }, nodeOf, T0 + MIN)).toEqual([{ ...server, at: iso(T0) }]);
  });

  it('drops rows for another node’s server or one that does not exist', () => {
    const rows = serverSampleRows({ nodeId: 'n1', minute: iso(T0), servers: [{ ...server, deploymentId: 'd2' }, { ...server, deploymentId: 'ghost' }] }, nodeOf, T0 + MIN);
    expect(rows).toEqual([]);
  });

  it('drops a row whose figures are not finite, non-negative numbers', () => {
    for (const bad of [{ cpuPercent: -5 }, { memUsedMb: 'lots' }, { rxKb: Number.POSITIVE_INFINITY }, { txKb: undefined }]) {
      expect(serverSampleRows({ nodeId: 'n1', minute: iso(T0), servers: [{ ...server, ...bad }] }, nodeOf, T0 + MIN)).toEqual([]);
    }
  });

  it('refuses a minute that is not a minute, or is in the future', () => {
    for (const minute of ['yesterday', iso(T0 + 1_000), iso(T0 + 5 * MIN)]) {
      expect(serverSampleRows({ nodeId: 'n1', minute, servers: [server] }, nodeOf, T0 + MIN)).toEqual([]);
    }
  });

  it('keeps one row per server even if one is reported twice', () => {
    expect(serverSampleRows({ nodeId: 'n1', minute: iso(T0), servers: [server, { ...server, cpuPercent: 1 }] }, nodeOf, T0 + MIN)).toHaveLength(1);
  });

  it('answers nothing for a payload of the wrong shape', () => {
    expect(serverSampleRows({ nodeId: 'n1', minute: iso(T0), servers: 'all' }, nodeOf, T0)).toEqual([]);
    expect(serverSampleRows({}, nodeOf, T0)).toEqual([]);
  });
});

function nodeSample(at: number, over: Partial<NodeSampleRecord> = {}): NodeSampleRecord {
  return {
    nodeId: 'n1', at: iso(at), cpuPercent: 10, cpuCores: 4, ramUsedMb: 1000, ramTotalMb: 8000, diskUsedGb: 50, diskTotalGb: 100,
    gpuPercent: null, gpuMemUsedMb: null, gpuMemTotalMb: null, ...over,
  };
}

describe('nodeHistory', () => {
  it('gives one point per minute for the past hour, and leaves the gaps out', () => {
    const now = T0 + 60 * MIN;
    const samples = [nodeSample(T0 + 10 * MIN, { cpuPercent: 20 }), nodeSample(T0 + 40 * MIN, { cpuPercent: 60 })];
    const h = nodeHistory(samples, '1h', now);
    expect(h.bucketMinutes).toBe(1);
    expect(h.points.map((p) => p.cpuPercent)).toEqual([20, 60]);
    expect(h.from).toBe(iso(rangeStart('1h', now)));
  });

  it('averages the minutes of a bucket for the longer ranges', () => {
    const now = T0 + 24 * 60 * MIN;
    const start = rangeStart('24h', now);
    const h = nodeHistory([nodeSample(start, { cpuPercent: 10 }), nodeSample(start + MIN, { cpuPercent: 30 }), nodeSample(start + 5 * MIN, { cpuPercent: 90 })], '24h', now);
    expect(h.bucketMinutes).toBe(5);
    expect(h.points.map((p) => p.cpuPercent)).toEqual([20, 90]);
  });

  it('keeps a 7-day chart to a few hundred points', () => {
    const now = T0;
    const samples = Array.from({ length: 7 * 24 * 60 }, (_, i) => nodeSample(now - i * MIN));
    const h = nodeHistory(samples, '7d', now);
    expect(h.points.length).toBeLessThanOrEqual(336);
    expect(h.points.length).toBeGreaterThan(300);
  });

  it('leaves out samples before the window', () => {
    const now = T0 + 60 * MIN;
    expect(nodeHistory([nodeSample(T0 - MIN)], '1h', now).points).toEqual([]);
  });

  it('keeps an unknown disk unknown', () => {
    const now = T0 + 2 * MIN;
    const h = nodeHistory([nodeSample(T0 + MIN, { diskUsedGb: null, diskTotalGb: null })], '1h', now);
    expect(h.points[0].diskUsedGb).toBeNull();
  });

  it('averages GPU figures per bucket, and keeps a minute without a GPU out of the mean', () => {
    const now = T0 + 24 * 60 * MIN;
    const start = rangeStart('24h', now);
    const h = nodeHistory(
      [
        nodeSample(start, { gpuPercent: 10, gpuMemUsedMb: 300, gpuMemTotalMb: 2048 }),
        nodeSample(start + MIN, { gpuPercent: 30, gpuMemUsedMb: 500, gpuMemTotalMb: 2048 }),
        nodeSample(start + 2 * MIN),
      ],
      '24h',
      now
    );
    expect(h.points[0]).toMatchObject({ gpuPercent: 20, gpuMemUsedMb: 400, gpuMemTotalMb: 2048 });
  });

  it('answers null GPU figures for a node without one', () => {
    const h = nodeHistory([nodeSample(T0 + MIN)], '1h', T0 + 2 * MIN);
    expect(h.points[0]).toMatchObject({ gpuPercent: null, gpuMemUsedMb: null, gpuMemTotalMb: null });
  });
});

describe('serverHistory', () => {
  const sample = (at: number, over: Partial<ServerSampleRecord> = {}): ServerSampleRecord => ({
    deploymentId: 'd1', at: iso(at), cpuPercent: 50, cpuCores: 2, memUsedMb: 1000, memLimitMb: 4000, rxKb: 600, txKb: 60, ...over,
  });

  it('turns a minute of traffic into KB per second', () => {
    const h = serverHistory([sample(T0)], '1h', T0 + MIN);
    expect(h.points[0]).toMatchObject({ cpuPercent: 50, cpuCores: 2, memUsedMb: 1000, memLimitMb: 4000, rxKbps: 10, txKbps: 1 });
  });

  it('averages traffic over the minutes a bucket has, not the bucket length', () => {
    const now = T0 + 24 * 60 * MIN;
    const start = rangeStart('24h', now);
    const h = serverHistory([sample(start, { rxKb: 600 }), sample(start + MIN, { rxKb: 1200 })], '24h', now);
    expect(h.points[0].rxKbps).toBe(15);
  });
});

describe('groupHistory (group extras)', () => {
  const point = (at: string, cpu: number) => ({ at, cpuPercent: cpu, cpuCores: 1, memUsedMb: 100, memLimitMb: 512, rxKbps: 1, txKbps: 2 });
  const of = (points: ReturnType<typeof point>[]) => ({ range: '1h' as const, bucketMinutes: 1, from: '', to: '', points });
  it('adds the members up per bucket, leaving a bucket nobody reported in a gap', () => {
    const now = Date.parse('2026-12-08T12:00:00Z');
    const h = groupHistory('1h', now, [
      { deploymentId: 'a', name: 'db', history: of([point('2026-12-08T11:58:00.000Z', 10), point('2026-12-08T11:59:00.000Z', 20)]) },
      { deploymentId: 'b', name: 'web', history: of([point('2026-12-08T11:59:00.000Z', 5)]) },
    ]);
    expect(h.total.map((p) => [p.at.slice(11, 16), p.cpuPercent, p.memUsedMb])).toEqual([['11:58', 10, 100], ['11:59', 25, 200]]);
    expect(h.members.map((m) => m.points.length)).toEqual([2, 1]);
    expect(h).toMatchObject({ range: '1h', bucketMinutes: 1 });
    expect(h).not.toHaveProperty('points');
  });
});
