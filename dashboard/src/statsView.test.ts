import { describe, it, expect } from 'vitest';
import { cpuCard, memoryCard, networkCard, nodeCpuCard, nodeMemoryCard, diskCard, committedCpu, committedRam, stoppedCpu, stoppedRam, fleetUsage, gpuCard, gpuLabel, gpuMeterText, gpuSummaryLabel, shortGpuName } from './statsView';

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

  // Docker reports the machine's cores; a server capped at 2 of 4 used to read "x / 4 cores".
  it('measures CPU against the server\'s own cap when it has one', () => {
    expect(cpuCard(100, 4, 2)).toEqual({ value: '1.0 / 2 cores', note: '50% of its limit' });
    expect(cpuCard(75, 4, 1.5)).toEqual({ value: '0.8 / 1.5 cores', note: '50% of its limit' });
    // A cap above what the machine has cannot be used: the machine is the limit.
    expect(cpuCard(200, 4, 8)).toEqual({ value: '2.0 / 4 cores', note: '50% of its limit' });
  });

  it('says an uncapped server has no CPU limit, measured against the node', () => {
    expect(cpuCard(200, 4, null)).toEqual({ value: '2.0 / 4 cores', note: 'No limit · 50% of the node' });
  });

  it('says an uncapped server has no memory limit, rather than showing the node\'s RAM as its limit', () => {
    expect(memoryCard(1433.6, 7924, false)).toEqual({ value: '1.4 GB', note: 'No limit · node has 7.7 GB' });
    expect(memoryCard(1433.6, 4096, true)).toEqual({ value: '1.4 GB / 4 GB', note: '35% used' });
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

describe('node stat cards', () => {
  it('shows a node\'s CPU as cores busy: its figure is a share of the whole machine, not per core', () => {
    expect(nodeCpuCard(30, 4)).toEqual({ value: '1.2 / 4 cores', note: '30% of all cores' });
    expect(nodeCpuCard(100, 8)).toEqual({ value: '8.0 / 8 cores', note: '100% of all cores' });
  });

  it('falls back to the percentage without a core count, and to unknown without a figure', () => {
    expect(nodeCpuCard(42.4, null)).toEqual({ value: '42%', note: 'of the machine' });
    expect(nodeCpuCard(null, 4)).toEqual({ value: '—' });
  });

  it('shows memory and disk as used out of total', () => {
    expect(nodeMemoryCard(2048, 4096)).toEqual({ value: '2 GB / 4 GB', note: '50% used' });
    expect(nodeMemoryCard(null, 4096)).toEqual({ value: '—' });
    expect(diskCard(20, 100)).toEqual({ value: '20 GB / 100 GB', note: '20% used' });
  });

  it('shows an unmeasured disk as unknown, never as empty', () => {
    expect(diskCard(null, null)).toEqual({ value: '—' });
    expect(diskCard(0, 0)).toEqual({ value: '—' });
  });

  it('states what is promised to servers as amounts', () => {
    expect(committedCpu({ cpuCoresCommitted: 2, cpuCoresTotal: 8 })).toBe('2 / 8 cores');
    expect(committedCpu({ cpuCoresCommitted: 1.5, cpuCoresTotal: 4 })).toBe('1.5 / 4 cores');
    expect(committedRam({ ramCommittedMb: 3993.6, ramTotalMb: 7924 })).toBe('3.9 GB / 7.7 GB');
  });

  it('says nothing about a total the node has not reported', () => {
    expect(committedCpu({ cpuCoresCommitted: 0, cpuCoresTotal: null })).toBeNull();
    expect(committedRam({ ramCommittedMb: 0, ramTotalMb: null })).toBeNull();
  });

  it('says how much more the stopped servers would take, only when they add any', () => {
    expect(stoppedRam({ ramCommittedMb: 2048, ramReservedMb: 2048 + 6656 })).toBe('+ 6.5 GB with stopped');
    expect(stoppedCpu({ cpuCoresCommitted: 1, cpuCoresReserved: 2.5 })).toBe('+ 1.5 cores with stopped');
    expect(stoppedCpu({ cpuCoresCommitted: 1, cpuCoresReserved: 2 })).toBe('+ 1 core with stopped');
    expect(stoppedRam({ ramCommittedMb: 2048, ramReservedMb: 2048 })).toBeNull();
    expect(stoppedCpu({ cpuCoresCommitted: 1 })).toBeNull(); // an older orchestrator sends no reserved figure
  });

  it('adds the fleet up as one machine instead of averaging percentages', () => {
    const fleet = fleetUsage([
      { cpuPercent: 50, cpuCores: 4, ramUsedMb: 2048, ramTotalMb: 4096 },
      { cpuPercent: 0, cpuCores: 12, ramUsedMb: 0, ramTotalMb: 61440 },
    ]);
    // An average would say 25% for both.
    expect(fleet.cpu).toEqual({ value: '2.0 / 16 cores', note: '13%', pct: 13 });
    expect(fleet.ram).toEqual({ value: '2 GB / 64 GB', note: '3%', pct: 3 });
  });

  it('leaves out a node that has not reported, and says unknown with nothing to add', () => {
    const fleet = fleetUsage([
      { cpuPercent: 25, cpuCores: 4, ramUsedMb: 1024, ramTotalMb: 2048 },
      { cpuPercent: null, cpuCores: null, ramUsedMb: null, ramTotalMb: null },
    ]);
    expect(fleet.cpu.value).toBe('1.0 / 4 cores');
    expect(fleetUsage([]).ram).toEqual({ value: '—', pct: 0 });
  });
});

describe('GPU cards', () => {
  const card = { index: 0, name: 'NVIDIA GeForce GTX 1050', utilPercent: 7, memUsedMb: 379, memTotalMb: 2048, temperatureC: 38 };

  it('shortens the model to what tells cards apart', () => {
    expect(shortGpuName('NVIDIA GeForce GTX 1050')).toBe('GTX 1050');
    expect(shortGpuName('NVIDIA RTX A4000')).toBe('RTX A4000');
    expect(shortGpuName('Tesla T4')).toBe('Tesla T4');
  });

  it('sums a node\'s cards up in one phrase, and says nothing without one', () => {
    expect(gpuSummaryLabel([card])).toBe('GTX 1050');
    expect(gpuSummaryLabel([card, { ...card, index: 1 }])).toBe('2× GTX 1050');
    expect(gpuSummaryLabel([card, { ...card, index: 1, name: 'NVIDIA RTX A4000' }])).toBe('GTX 1050 + RTX A4000');
    expect(gpuSummaryLabel(undefined)).toBeNull();
    expect(gpuSummaryLabel([])).toBeNull();
  });

  it('numbers the cards only when there are several', () => {
    expect(gpuLabel(card, 1)).toBe('GPU');
    expect(gpuLabel({ ...card, index: 1 }, 2)).toBe('GPU 1');
  });

  it('shows how busy a card is, with its model, memory and temperature', () => {
    expect(gpuCard(card)).toEqual({ value: '7%', note: 'GTX 1050 · 379 MB / 2 GB memory · 38\u00a0°C' });
    expect(gpuMeterText(card)).toBe('7% · 379 MB / 2 GB');
  });

  it('keeps what the driver did not report unknown, not 0', () => {
    expect(gpuCard({ index: 0, name: 'Tesla T4' })).toEqual({ value: '—', note: 'Tesla T4' });
    expect(gpuMeterText({ index: 0, name: 'Tesla T4' })).toBe('—');
  });
});
