import { describe, it, expect } from 'vitest';
import { cpuTotals, loadBetween, createCpuSampler, type CpuTimes } from './cpuLoad.js';

// One core's counters, in ms since boot (the shape of os.cpus()[n].times).
const core = (busy: number, idle: number): { times: CpuTimes } => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } });

describe('node CPU load', () => {
  it('adds up every core', () => {
    expect(cpuTotals([core(100, 900), core(300, 700)])).toEqual({ idle: 1600, total: 2000 });
  });

  it('measures the load between two samples, not since boot', () => {
    // Busy for days (90%), then idle for the last window: the load is 0, not ~90.
    const before = { idle: 1_000, total: 10_000 };
    const after = { idle: 6_000, total: 15_000 };
    expect(loadBetween(before, after)).toBe(0);
    expect(loadBetween({ idle: 0, total: 0 }, { idle: 250, total: 1000 })).toBe(75);
  });

  it('answers null when no time passed or the counters went backwards', () => {
    expect(loadBetween({ idle: 5, total: 10 }, { idle: 5, total: 10 })).toBeNull();
    expect(loadBetween({ idle: 5, total: 10 }, { idle: 1, total: 4 })).toBeNull();
  });

  it('reports the load since the previous reading', () => {
    const samples = [
      [core(9_000, 1_000)], // since boot: 90% busy
      [core(9_000, 2_000)], // then fully idle
      [core(9_500, 2_500)], // then half busy
    ];
    let i = 0;
    const sample = createCpuSampler(() => samples[i++]);
    expect(sample()).toBe(90); // first reading: nothing earlier to compare with
    expect(sample()).toBe(0);
    expect(sample()).toBe(50);
  });

  it('keeps the last figure when a reading adds no time', () => {
    const samples = [[core(10, 90)], [core(60, 140)], [core(60, 140)]];
    let i = 0;
    const sample = createCpuSampler(() => samples[i++]);
    sample();
    expect(sample()).toBe(50);
    expect(sample()).toBe(50);
  });
});
