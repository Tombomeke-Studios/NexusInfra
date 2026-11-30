import { formatBytes } from './format';

// What the server page's stat cards say, from one Docker stats sample. Pure, so
// the wording is tested without rendering.
//
// Percentages alone hid what they were of: "66%" memory does not say whether
// that is 2 GB or 20, and Docker's CPU figure is per core (two busy cores is
// 200%), which read as more than everything.

export interface StatCard {
  value: string;
  note?: string;
}

const MB = 1024 * 1024;

/** "1.5 / 4 cores", noting the share of the whole machine: `cpuPercent` is per core, as in `docker stats`. */
export function cpuCard(cpuPercent: number, onlineCpus: number | undefined): StatCard {
  const busy = Math.max(0, cpuPercent) / 100;
  const cores = busy >= 10 ? busy.toFixed(0) : busy.toFixed(busy < 0.1 && busy > 0 ? 2 : 1);
  if (!onlineCpus || onlineCpus <= 0) return { value: `${cores} cores`, note: `${Math.round(cpuPercent)}% of one core` };
  const share = Math.min(100, Math.round((busy / onlineCpus) * 100));
  return { value: `${cores} / ${onlineCpus} cores`, note: `${share}% of all cores` };
}

/** "1.4 GB / 4 GB" with the percentage underneath. */
export function memoryCard(usedMb: number, limitMb: number): StatCard {
  if (!(limitMb > 0)) return { value: formatBytes(usedMb * MB) };
  return { value: `${formatBytes(usedMb * MB)} / ${formatBytes(limitMb * MB)}`, note: `${Math.round((usedMb / limitMb) * 100)}% used` };
}

/** A rate, with what has gone in and out since the container started. */
export function networkCard(kbPerSecond: number, rxKb: number, txKb: number): StatCard {
  const rate = kbPerSecond >= 1024 ? `${(kbPerSecond / 1024).toFixed(1)} MB/s` : `${kbPerSecond} KB/s`;
  return { value: rate, note: `in ${formatBytes(rxKb * 1024)} · out ${formatBytes(txKb * 1024)}` };
}
