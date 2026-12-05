import { describe, it, expect } from 'vitest';
import type { EventEnvelope } from 'shared';
import { ServerStatsAccumulator, minuteOf, startServerSampler, type ServerReading } from './serverSamples.js';
import type { ContainerStats } from './stats.js';

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

function stats(over: Partial<ContainerStats> = {}): ContainerStats {
  return { cpuPercent: 50, onlineCpus: 4, cpuLimitCores: 2, memUsedMb: 1000, memLimitMb: 4000, memLimited: true, memPercent: 25, rxKb: 0, txKb: 0, ...over };
}
const reading = (deploymentId: string, over: Partial<ContainerStats> = {}): ServerReading => ({ deploymentId, stats: stats(over) });

describe('minuteOf', () => {
  it('is the start of the minute', () => {
    expect(minuteOf(T0 + 59_999)).toBe(T0);
    expect(minuteOf(T0 + 60_000)).toBe(T0 + 60_000);
  });
});

describe('ServerStatsAccumulator', () => {
  it('averages a minute of readings per server', () => {
    const acc = new ServerStatsAccumulator();
    acc.add([reading('a', { cpuPercent: 40, memUsedMb: 1000 }), reading('b', { cpuPercent: 10 })], T0);
    acc.add([reading('a', { cpuPercent: 80, memUsedMb: 2000 })], T0 + 10_000);
    const [minute] = acc.flush(T0 + 60_000);
    expect(minute.minute).toBe(new Date(T0).toISOString());
    const a = minute.servers.find((s) => s.deploymentId === 'a')!;
    expect(a).toMatchObject({ cpuPercent: 60, cpuCores: 2, memUsedMb: 1500, memLimitMb: 4000 });
    expect(minute.servers.find((s) => s.deploymentId === 'b')!.cpuPercent).toBe(10);
  });

  it('measures an uncapped server against the machine', () => {
    const acc = new ServerStatsAccumulator();
    acc.add([reading('a', { cpuLimitCores: null })], T0);
    expect(acc.flush(T0 + 60_000)[0].servers[0].cpuCores).toBe(4);
  });

  it('keeps the current minute until it is over', () => {
    const acc = new ServerStatsAccumulator();
    acc.add([reading('a')], T0);
    expect(acc.flush(T0 + 59_000)).toEqual([]);
    expect(acc.flush(T0 + 60_000)).toHaveLength(1);
    expect(acc.flush(T0 + 120_000)).toEqual([]);
  });

  it('counts traffic as the difference between readings, across minutes', () => {
    const acc = new ServerStatsAccumulator();
    acc.add([reading('a', { rxKb: 1000, txKb: 500 })], T0 + 50_000); // baseline only
    acc.add([reading('a', { rxKb: 1600, txKb: 600 })], T0 + 60_000);
    acc.add([reading('a', { rxKb: 1700, txKb: 650 })], T0 + 70_000);
    const minutes = acc.flush(T0 + 120_000);
    expect(minutes[0].servers[0]).toMatchObject({ rxKb: 0, txKb: 0 });
    expect(minutes[1].servers[0]).toMatchObject({ rxKb: 700, txKb: 150 });
  });

  it('treats a counter that went down as one that started over', () => {
    const acc = new ServerStatsAccumulator();
    acc.add([reading('a', { rxKb: 5000 })], T0);
    acc.add([reading('a', { rxKb: 30 })], T0 + 10_000);
    expect(acc.flush(T0 + 60_000)[0].servers[0].rxKb).toBe(30);
  });

  it('forgets the baseline of a server that stopped, so its restart is not traffic', () => {
    const acc = new ServerStatsAccumulator();
    acc.add([reading('a', { rxKb: 100 })], T0);
    acc.add([], T0 + 10_000);
    acc.add([reading('a', { rxKb: 900 })], T0 + 20_000);
    expect(acc.flush(T0 + 60_000)[0].servers[0].rxKb).toBe(0);
  });
});

describe('startServerSampler', () => {
  it('publishes each finished minute once, non-persistently keyed per node', async () => {
    let now = T0;
    const published: { key: string; envelope: EventEnvelope }[] = [];
    const sampler = startServerSampler({
      nodeId: 'node-1',
      sampleServers: async () => [reading('a')],
      publish: async (key, envelope) => {
        published.push({ key, envelope });
        return true;
      },
      now: () => now,
      everyMs: 1_000_000,
    });
    await sampler.tick();
    now = T0 + 30_000;
    await sampler.tick();
    expect(published).toHaveLength(0);
    now = T0 + 60_000;
    await sampler.tick();
    sampler.stop();
    expect(published).toHaveLength(1);
    expect(published[0].key).toBe('monitoring.stats.node.node-1');
    expect(published[0].envelope.event).toMatchObject({ type: 'stats.servers', payload: { nodeId: 'node-1', minute: new Date(T0).toISOString() } });
  });

  it('skips a reading Docker did not answer instead of recording zeros', async () => {
    let now = T0;
    let fail = false;
    const published: EventEnvelope[] = [];
    const sampler = startServerSampler({
      nodeId: 'n',
      sampleServers: async () => {
        if (fail) throw new Error('daemon busy');
        return [reading('a', { cpuPercent: 80 })];
      },
      publish: async (_k, e) => {
        published.push(e);
        return true;
      },
      now: () => now,
      everyMs: 1_000_000,
    });
    await sampler.tick();
    fail = true;
    now = T0 + 10_000;
    await sampler.tick();
    fail = false;
    now = T0 + 60_000;
    await sampler.tick();
    sampler.stop();
    const payload = published[0].event.payload as { servers: { cpuPercent: number }[] };
    expect(payload.servers[0].cpuPercent).toBe(80);
  });
});
