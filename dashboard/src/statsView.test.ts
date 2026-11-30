import { describe, it, expect } from 'vitest';
import { cpuCard, memoryCard, networkCard } from './statsView';

describe('server stat cards', () => {
  it('shows CPU as cores busy out of cores available, and the share of the machine', () => {
    // docker stats is per core: two of four cores busy is 200.
    expect(cpuCard(200, 4)).toEqual({ value: '2.0 / 4 cores', note: '50% of all cores' });
    expect(cpuCard(37, 4)).toEqual({ value: '0.4 / 4 cores', note: '9% of all cores' });
    expect(cpuCard(3, 8).value).toBe('0.03 / 8 cores');
  });

  it('still says something useful for an agent that does not report its cores', () => {
    expect(cpuCard(150, undefined)).toEqual({ value: '1.5 cores', note: '150% of one core' });
  });

  it('shows memory as used out of the limit', () => {
    expect(memoryCard(1433.6, 4096)).toEqual({ value: '1.4 GB / 4 GB', note: '35% used' });
    expect(memoryCard(512, 0)).toEqual({ value: '512 MB' });
  });

  it('shows the network rate with what went in and out', () => {
    expect(networkCard(12, 2048, 512)).toEqual({ value: '12 KB/s', note: 'in 2 MB · out 512 KB' });
    expect(networkCard(2048, 0, 0).value).toBe('2.0 MB/s');
  });
});
