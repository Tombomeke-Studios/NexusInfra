// The node's CPU load (pure, so it is tested without a machine).
//
// os.cpus() reports counters that run from boot. Reading them once gives the
// average load since the machine started, which on a host that has been up for
// days barely moves: a node at full load for the last minute still read as idle.
// The load is the change between two readings.

export interface CpuTimes {
  user: number;
  nice: number;
  sys: number;
  idle: number;
  irq: number;
}

export interface CpuTotals {
  idle: number;
  total: number;
}

/** Idle and total time over every core. */
export function cpuTotals(cpus: ReadonlyArray<{ times: CpuTimes }>): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    for (const t of Object.values(cpu.times)) total += t;
    idle += cpu.times.idle;
  }
  return { idle, total };
}

/** Percent of the whole machine busy between two readings (one decimal); null when the window is empty. */
export function loadBetween(before: CpuTotals, after: CpuTotals): number | null {
  const total = after.total - before.total;
  const idle = after.idle - before.idle;
  if (!(total > 0) || idle < 0) return null;
  return Math.round(Math.min(1, Math.max(0, 1 - idle / total)) * 1000) / 10;
}

/**
 * A reader that answers the load since its previous call. The first call has
 * nothing to compare with, so it answers the average since boot; a call that
 * adds no time keeps the last figure.
 */
export function createCpuSampler(read: () => ReadonlyArray<{ times: CpuTimes }>): () => number {
  let previous: CpuTotals = { idle: 0, total: 0 };
  let last = 0;
  return () => {
    const now = cpuTotals(read());
    const load = loadBetween(previous, now);
    if (load != null) {
      last = load;
      previous = now;
    }
    return last;
  };
}
