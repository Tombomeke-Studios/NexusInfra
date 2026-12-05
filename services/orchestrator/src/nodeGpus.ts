import type { NodeGpu } from 'shared';

// A node's GPUs as its heartbeat reports them — checked, never trusted. An
// agent can run on another machine (and dial in over an agent link), so what
// it says is shown to every account that sees the node: the list is bounded,
// names are plain text of a sane length, and figures are finite and in range.
// Pure.

export const MAX_GPUS = 16;
const MAX_NAME = 128;

function figure(value: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;
}

/**
 * The GPUs in a heartbeat's resources, cleaned: an entry without a usable
 * index and name is dropped, a figure out of range is left out, duplicates of
 * an index keep the first. No list, or nothing usable in it, is an empty list
 * — the node has no GPU to show.
 */
export function checkedGpus(value: unknown): NodeGpu[] {
  if (!Array.isArray(value)) return [];
  const gpus: NodeGpu[] = [];
  const seen = new Set<number>();
  for (const raw of value as Record<string, unknown>[]) {
    if (gpus.length >= MAX_GPUS) break;
    if (!raw || typeof raw !== 'object') continue;
    const index = figure(raw.index, 1023);
    // eslint-disable-next-line no-control-regex
    const name = typeof raw.name === 'string' ? raw.name.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '').trim().slice(0, MAX_NAME) : '';
    if (index === undefined || !Number.isInteger(index) || seen.has(index) || !name) continue;
    seen.add(index);
    const util = figure(raw.utilPercent, 100);
    const memUsed = figure(raw.memUsedMb);
    const memTotal = figure(raw.memTotalMb);
    const temp = figure(raw.temperatureC, 200);
    gpus.push({
      index,
      name,
      ...(util !== undefined ? { utilPercent: util } : {}),
      ...(memUsed !== undefined ? { memUsedMb: memUsed } : {}),
      ...(memTotal !== undefined ? { memTotalMb: memTotal } : {}),
      ...(temp !== undefined ? { temperatureC: temp } : {}),
    });
  }
  return gpus.sort((a, b) => a.index - b.index);
}

/** A node's GPUs as one line of history: the cards' average utilisation and their memory added up. */
export interface GpuSummary {
  gpuPercent?: number;
  gpuMemUsedMb?: number;
  gpuMemTotalMb?: number;
}

/** Undefined for no GPUs; a figure no card reported stays out rather than becoming 0. */
export function gpuSummary(gpus: readonly NodeGpu[]): GpuSummary | undefined {
  if (gpus.length === 0) return undefined;
  const utils = gpus.map((g) => g.utilPercent).filter((n): n is number => n !== undefined);
  const used = gpus.map((g) => g.memUsedMb).filter((n): n is number => n !== undefined);
  const total = gpus.map((g) => g.memTotalMb).filter((n): n is number => n !== undefined);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  return {
    ...(utils.length ? { gpuPercent: Math.round((sum(utils) / utils.length) * 10) / 10 } : {}),
    ...(used.length ? { gpuMemUsedMb: sum(used) } : {}),
    ...(total.length ? { gpuMemTotalMb: sum(total) } : {}),
  };
}
