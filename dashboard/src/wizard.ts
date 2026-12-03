import type { AppEntry, AppVersion } from './api';

// The New Deployment wizard's rules, pure so they are tested without rendering:
// the steps, the size presets, the hardware preview's cells and the image
// picker's search.

export type DeploymentKind = 'game' | 'website' | 'app';

export const WIZARD_STEPS = ['Type', 'Source', 'Settings', 'Resources', 'Review'] as const;
export type WizardStep = 0 | 1 | 2 | 3 | 4;

export type SizeId = 'small' | 'medium' | 'large';
export interface SizePreset {
  cores: number;
  ramMb: number;
}
export const SIZE_IDS: SizeId[] = ['small', 'medium', 'large'];
export const SIZE_LABELS: Record<SizeId, string> = { small: 'Small', medium: 'Medium', large: 'Large' };
/** Editable under Preferences. */
export const DEFAULT_SIZES: Record<SizeId, SizePreset> = {
  small: { cores: 1, ramMb: 1024 },
  medium: { cores: 2, ramMb: 4096 },
  large: { cores: 4, ramMb: 8192 },
};

/** `4 GB`, `1.5 GB`, `512 MB`. */
export function formatMemory(mb: number): string {
  if (mb < 1024) return `${Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${Number.isInteger(gb) ? gb : Math.round(gb * 10) / 10} GB`;
}

export function formatCores(cores: number): string {
  const n = Math.round(cores * 100) / 100;
  return `${n} ${n === 1 ? 'core' : 'cores'}`;
}

/**
 * One cell of the CPU preview: how much of it other servers hold and how much
 * this one would, each from 0 to 1. Cells are cores, or groups of cores on a
 * machine too big to draw one per core.
 */
export interface CpuCell {
  other: number;
  mine: number;
}

const MAX_CELLS = 16;

export function cpuCells(total: number, committed: number, requested: number): { cells: CpuCell[]; coresPerCell: number } {
  if (!(total > 0)) return { cells: [], coresPerCell: 1 };
  const coresPerCell = total <= MAX_CELLS ? 1 : Math.ceil(total / MAX_CELLS);
  const count = Math.ceil(total / coresPerCell);
  const other = Math.max(0, committed) / coresPerCell;
  const mine = Math.max(0, requested) / coresPerCell;
  const cells: CpuCell[] = [];
  for (let i = 0; i < count; i++) {
    const o = clamp01(other - i);
    const m = clamp01(other + mine - i) - o;
    cells.push({ other: round2(o), mine: round2(Math.max(0, m)) });
  }
  return { cells, coresPerCell };
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const round2 = (n: number) => Math.round(n * 100) / 100;

export type PickerFilter = 'all' | AppEntry['category'];
export const PICKER_FILTERS: { id: PickerFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'web', label: 'Web' },
  { id: 'tools', label: 'Tools' },
  { id: 'database', label: 'Databases' },
  { id: 'admin', label: 'Database admin' },
];

/** The picker's list: apps only (websites have their own step), by category and search. */
export function filterApps(apps: AppEntry[], filter: PickerFilter, query: string): AppEntry[] {
  const q = query.trim().toLowerCase();
  return apps.filter(
    (a) =>
      a.kind === 'app' &&
      (filter === 'all' || a.category === filter) &&
      (!q || a.name.toLowerCase().includes(q) || a.image.toLowerCase().includes(q) || a.description.toLowerCase().includes(q))
  );
}

/**
 * Could this be an image reference? `nginx`, `ghcr.io/org/app:1.2`,
 * `registry.lan:5000/site@sha256:…`. Docker has the last word; this only
 * decides whether the picker offers "use it as the image".
 */
export function looksLikeImage(value: string): boolean {
  return /^(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::\d+)?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/.test(
    value.trim()
  );
}

export function supportNote(v: Pick<AppVersion, 'support' | 'eol'>): string {
  const until = v.eol ? ` until ${v.eol}` : '';
  if (v.support === 'active') return `Supported${until}`;
  if (v.support === 'security') return `Security fixes only${until}`;
  return '';
}

/** Blank and `auto` both ask the node for a free port from its range. */
export function isAutoPort(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v === '' || v === 'auto';
}

/** `auto`, or a port from 1 to 65535. Anything else is a problem worth saying. */
export function hostPortProblem(value: string): string | null {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'auto') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? null : 'A port is a number from 1 to 65535, or auto.';
}
