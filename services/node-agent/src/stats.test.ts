import { describe, it, expect } from 'vitest';
import { parseDockerStats, limitsOf } from './stats.js';

describe('parseDockerStats', () => {
  it('derives CPU% from the delta-over-delta formula across online CPUs', () => {
    const s = parseDockerStats({
      cpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 2000, online_cpus: 4 },
      precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
    });
    // (100/1000) * 4 * 100 = 40
    expect(s.cpuPercent).toBe(40);
    expect(s.onlineCpus).toBe(4);
  });

  // Per core, like `docker stats`: two of four cores fully busy is 200, not 50.
  it('counts CPU per core, so it can pass 100 on a multi-core host', () => {
    const s = parseDockerStats({
      cpu_stats: { cpu_usage: { total_usage: 1500 }, system_cpu_usage: 3000, online_cpus: 4 },
      precpu_stats: { cpu_usage: { total_usage: 1000 }, system_cpu_usage: 2000 },
    });
    expect(s.cpuPercent).toBe(200);
  });

  it('subtracts page cache from memory usage and computes the percentage', () => {
    const s = parseDockerStats({
      memory_stats: { usage: 300 * 1024 * 1024, limit: 1024 * 1024 * 1024, stats: { cache: 100 * 1024 * 1024 } },
    });
    expect(s.memUsedMb).toBe(200);
    expect(s.memLimitMb).toBe(1024);
    // 200 / 1024 ≈ 19.5%
    expect(s.memPercent).toBe(19.5);
  });

  it('sums received/transmitted bytes across all interfaces', () => {
    const s = parseDockerStats({
      networks: {
        eth0: { rx_bytes: 2048, tx_bytes: 1024 },
        eth1: { rx_bytes: 1024, tx_bytes: 0 },
      },
    });
    expect(s.rxKb).toBe(3);
    expect(s.txKb).toBe(1);
  });

  it('returns zeros rather than NaN when counters are missing or out of order', () => {
    const s = parseDockerStats({
      cpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
      precpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 2000 },
    });
    expect(s.cpuPercent).toBe(0);
    expect(s.memPercent).toBe(0);
    expect(s.memUsedMb).toBe(0);
    expect(s.rxKb).toBe(0);
  });
});

// Docker's stats report the machine (online_cpus is every core on the host; an
// uncapped container's memory limit is the host's RAM), so the container's own
// caps come from its HostConfig and travel with each sample.
describe('limitsOf', () => {
  it('reads a CPU cap from NanoCpus, as the agent sets it', () => {
    expect(limitsOf({ NanoCpus: 2_000_000_000, Memory: 4_154_634_240 })).toEqual({ cpuLimitCores: 2, memLimited: true });
    expect(limitsOf({ NanoCpus: 1_500_000_000 }).cpuLimitCores).toBe(1.5);
  });

  it('reads a CPU cap set as quota over period', () => {
    expect(limitsOf({ CpuQuota: 50_000, CpuPeriod: 100_000 }).cpuLimitCores).toBe(0.5);
  });

  it('says uncapped as null and false, not as the host\'s size', () => {
    expect(limitsOf({ NanoCpus: 0, Memory: 0, CpuQuota: 0, CpuPeriod: 0 })).toEqual({ cpuLimitCores: null, memLimited: false });
    expect(limitsOf(undefined)).toEqual({ cpuLimitCores: null, memLimited: false });
  });
});

describe('parseDockerStats with the container\'s caps', () => {
  it('carries the caps into the sample', () => {
    const s = parseDockerStats({ cpu_stats: { online_cpus: 4 } }, { cpuLimitCores: 2, memLimited: true });
    expect(s.onlineCpus).toBe(4);
    expect(s.cpuLimitCores).toBe(2);
    expect(s.memLimited).toBe(true);
  });

  it('leaves the caps out when they are not known', () => {
    const s = parseDockerStats({});
    expect('cpuLimitCores' in s).toBe(false);
    expect('memLimited' in s).toBe(false);
  });
});
