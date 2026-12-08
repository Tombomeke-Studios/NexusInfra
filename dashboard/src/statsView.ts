import { formatBytes } from './format';
import type { NodeGpu } from './api';

// What the stat cards say, for a server (one Docker stats sample) and for a node
// (its heartbeat). Pure, so the wording is tested without rendering.
//
// Percentages alone hid what they were of: "66%" memory does not say whether
// that is 2 GB or 20, and Docker's CPU figure is per core (two busy cores is
// 200%), which read as more than everything.

export interface StatCard {
  value: string;
  note?: string;
}

const MB = 1024 * 1024;

/** A number of cores: whole above ten, two decimals for a sliver, else one. */
export function formatCores(cores: number): string {
  return cores >= 10 ? cores.toFixed(0) : cores.toFixed(cores < 0.1 && cores > 0 ? 2 : 1);
}

/**
 * "1.5 / 4 cores", noting the share: `cpuPercent` is per core, as in `docker stats`.
 *
 * `onlineCpus` is the machine's — Docker reports the host, not the container — so
 * a server's own cap comes separately: `limitCores` (null = uncapped, undefined =
 * an agent that does not say). A cap above the machine is the machine.
 */
export function cpuCard(cpuPercent: number, onlineCpus: number | undefined, limitCores?: number | null): StatCard {
  const busy = Math.max(0, cpuPercent) / 100;
  const cores = formatCores(busy);
  if (limitCores != null && limitCores > 0) {
    const limit = onlineCpus && onlineCpus > 0 ? Math.min(limitCores, onlineCpus) : limitCores;
    const share = Math.min(100, Math.round((busy / limit) * 100));
    return { value: `${cores} / ${formatLimit(limit)} cores`, note: `${share}% of its limit` };
  }
  if (!onlineCpus || onlineCpus <= 0) return { value: `${cores} cores`, note: `${Math.round(cpuPercent)}% of one core` };
  const share = Math.min(100, Math.round((busy / onlineCpus) * 100));
  if (limitCores === null) return { value: `${cores} / ${onlineCpus} cores`, note: `No limit · ${share}% of the node` };
  return { value: `${cores} / ${onlineCpus} cores`, note: `${share}% of all cores` };
}

/** A cap as typed: "2", "1.5" — never "2.0". */
function formatLimit(cores: number): string {
  return String(Math.round(cores * 100) / 100);
}

/**
 * "1.4 GB / 4 GB" with the percentage underneath. `limited: false` means the
 * figure is only the node's RAM — Docker's limit for an uncapped container — so
 * it is not shown as the server's limit.
 */
export function memoryCard(usedMb: number, limitMb: number, limited?: boolean): StatCard {
  if (limited === false) {
    return { value: formatBytes(usedMb * MB), ...(limitMb > 0 ? { note: `No limit · node has ${formatBytes(limitMb * MB)}` } : { note: 'No limit' }) };
  }
  if (!(limitMb > 0)) return { value: formatBytes(usedMb * MB) };
  return { value: `${formatBytes(usedMb * MB)} / ${formatBytes(limitMb * MB)}`, note: `${Math.round((usedMb / limitMb) * 100)}% used` };
}

/** A rate, with what has gone in and out since the container started. */
export function networkCard(kbPerSecond: number, rxKb: number, txKb: number): StatCard {
  const rate = kbPerSecond >= 1024 ? `${(kbPerSecond / 1024).toFixed(1)} MB/s` : `${kbPerSecond} KB/s`;
  return { value: rate, note: `in ${formatBytes(rxKb * 1024)} · out ${formatBytes(txKb * 1024)}` };
}

// ── Nodes ───────────────────────────────────────────────────────────────────
// A node's CPU figure is a share of the whole machine (0–100), not per core as
// a container's is, so it is converted before it reads as cores.

/** "1.2 / 4 cores" for a node; just the percentage when it has not reported its cores. */
export function nodeCpuCard(cpuPercent: number | null, cores: number | null | undefined): StatCard {
  if (cpuPercent == null) return { value: '—' };
  if (!cores || cores <= 0) return { value: `${Math.round(cpuPercent)}%`, note: 'of the machine' };
  return cpuCard(cpuPercent * cores, cores);
}

/** "1.4 GB / 4 GB" for a node's memory; unknown when it has not reported. */
export function nodeMemoryCard(usedMb: number | null, totalMb: number | null): StatCard {
  if (usedMb == null) return { value: '—' };
  return memoryCard(usedMb, totalMb ?? 0);
}

/** "120 GB / 500 GB"; unknown, never empty, when the node cannot measure its disk (#276). */
export function diskCard(usedGb: number | null, totalGb: number | null): StatCard {
  if (usedGb == null || !(totalGb != null && totalGb > 0)) return { value: '—' };
  return memoryCard(usedGb * 1024, totalGb * 1024);
}

// What has been promised to servers (the sum of their caps), as amounts. Null
// when the node has not reported the total, so the card can fall back.

/** "2 / 8 cores" committed. */
export function committedCpu(cap: { cpuCoresCommitted: number; cpuCoresTotal: number | null }): string | null {
  if (!cap.cpuCoresTotal) return null;
  return `${formatCores(cap.cpuCoresCommitted).replace(/\.0$/, '')} / ${cap.cpuCoresTotal} cores`;
}

/** "6 GB / 8 GB" committed. */
export function committedRam(cap: { ramCommittedMb: number; ramTotalMb: number | null }): string | null {
  if (!cap.ramTotalMb) return null;
  return `${formatBytes(cap.ramCommittedMb * MB)} / ${formatBytes(cap.ramTotalMb * MB)}`;
}

// Stopped servers are not counted as committed; the card says beside it how much
// more they would take if started. Null when they add nothing.

/** "+1.5 cores stopped" — short enough to sit beside the label on a narrow card. */
export function stoppedCpu(cap: { cpuCoresCommitted: number; cpuCoresReserved?: number }): string | null {
  const extra = (cap.cpuCoresReserved ?? 0) - cap.cpuCoresCommitted;
  if (!(extra > 0.004)) return null;
  return `+${formatCores(extra).replace(/\.0$/, '')} ${extra === 1 ? 'core' : 'cores'} stopped`;
}

/** "+6.5 GB stopped". */
export function stoppedRam(cap: { ramCommittedMb: number; ramReservedMb?: number }): string | null {
  const extra = (cap.ramReservedMb ?? 0) - cap.ramCommittedMb;
  if (!(extra > 0)) return null;
  return `+${formatBytes(extra * MB)} stopped`;
}

// ── GPUs ────────────────────────────────────────────────────────────────────

/** "GTX 1050" for "NVIDIA GeForce GTX 1050": on a narrow card the vendor and brand say little. The full name stays in a tooltip. */
export function shortGpuName(name: string): string {
  return name.replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '') || name;
}

/** The node's cards in one phrase for its spec line: "GTX 1050", "2× RTX A4000", "GTX 1050 + RTX A4000". */
export function gpuSummaryLabel(gpus: readonly NodeGpu[] | undefined): string | null {
  if (!gpus?.length) return null;
  const counts = new Map<string, number>();
  for (const g of gpus) counts.set(shortGpuName(g.name), (counts.get(shortGpuName(g.name)) ?? 0) + 1);
  return [...counts].map(([name, n]) => (n > 1 ? `${n}× ${name}` : name)).join(' + ');
}

/** "GPU" when the node has one card, "GPU 0", "GPU 1"… when it has several. */
export function gpuLabel(gpu: NodeGpu, count: number): string {
  return count > 1 ? `GPU ${gpu.index}` : 'GPU';
}

function gpuMemory(gpu: NodeGpu): string | null {
  if (gpu.memUsedMb == null) return null;
  return gpu.memTotalMb ? `${formatBytes(gpu.memUsedMb * MB)} / ${formatBytes(gpu.memTotalMb * MB)}` : formatBytes(gpu.memUsedMb * MB);
}

/** How busy the card is, with its memory and temperature underneath; unknown, never 0, when the driver did not say. */
export function gpuCard(gpu: NodeGpu): StatCard {
  const note = [shortGpuName(gpu.name), gpuMemory(gpu) && `${gpuMemory(gpu)} memory`, gpu.temperatureC != null ? `${Math.round(gpu.temperatureC)}\u00a0°C` : null]
    .filter(Boolean)
    .join(' · ');
  return { value: gpu.utilPercent != null ? `${Math.round(gpu.utilPercent)}%` : '—', note };
}

/** One line for a meter: "7% · 379 MB / 2 GB". */
export function gpuMeterText(gpu: NodeGpu): string {
  return [gpu.utilPercent != null ? `${Math.round(gpu.utilPercent)}%` : '—', gpuMemory(gpu)].filter(Boolean).join(' · ');
}

export interface FleetMeter extends StatCard {
  /** How full the bar is, 0–100. */
  pct: number;
}

/**
 * The whole fleet as one machine: busy cores over all cores, used memory over
 * all memory. Averaging each node's percentage counted a 4 GB node the same as
 * a 64 GB one. A node that has not reported a figure is left out of that sum.
 */
export function fleetUsage(
  nodes: ReadonlyArray<{ cpuPercent: number | null; cpuCores?: number | null; ramUsedMb: number | null; ramTotalMb: number | null }>
): { cpu: FleetMeter; ram: FleetMeter } {
  let busy = 0;
  let cores = 0;
  let used = 0;
  let total = 0;
  for (const n of nodes) {
    if (n.cpuPercent != null && n.cpuCores) {
      busy += (n.cpuPercent / 100) * n.cpuCores;
      cores += n.cpuCores;
    }
    if (n.ramUsedMb != null && n.ramTotalMb) {
      used += n.ramUsedMb;
      total += n.ramTotalMb;
    }
  }
  const pct = (a: number, b: number) => (b > 0 ? Math.min(100, Math.round((a / b) * 100)) : 0);
  return {
    cpu: cores > 0 ? { value: `${formatCores(busy)} / ${cores} cores`, note: `${pct(busy, cores)}%`, pct: pct(busy, cores) } : { value: '—', pct: 0 },
    ram: total > 0 ? { value: `${formatBytes(used * MB)} / ${formatBytes(total * MB)}`, note: `${pct(used, total)}%`, pct: pct(used, total) } : { value: '—', pct: 0 },
  };
}
