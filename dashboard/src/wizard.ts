import type { AppEntry, AppVersion, ImageSource } from './api';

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
 * One cell of the CPU preview: how much of it other active servers hold, how much
 * stopped servers would take if started (drawn, not counted), and how much this
 * one would, each from 0 to 1. Cells are cores, or groups of cores on a machine
 * too big to draw one per core.
 */
export interface CpuCell {
  other: number;
  stopped: number;
  mine: number;
}

const MAX_CELLS = 16;

/**
 * Cells in order: other active servers, then this server, then stopped ones.
 * Stopped servers are not counted, so they only get the room this server leaves:
 * a request that fits is never pushed off the end by them.
 */
export function cpuCells(total: number, committed: number, requested: number, stopped = 0): { cells: CpuCell[]; coresPerCell: number } {
  if (!(total > 0)) return { cells: [], coresPerCell: 1 };
  const coresPerCell = total <= MAX_CELLS ? 1 : Math.ceil(total / MAX_CELLS);
  const count = Math.ceil(total / coresPerCell);
  const other = Math.max(0, committed) / coresPerCell;
  const mine = Math.max(0, requested) / coresPerCell;
  const idle = Math.max(0, Math.min(stopped, total - committed - requested)) / coresPerCell;
  const cells: CpuCell[] = [];
  for (let i = 0; i < count; i++) {
    const o = clamp01(other - i);
    const m = clamp01(other + mine - i) - o;
    const s = clamp01(other + mine + idle - i) - o - m;
    cells.push({ other: round2(o), stopped: round2(Math.max(0, s)), mine: round2(Math.max(0, m)) });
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

/** Where an image added by hand comes from. `host: null` is a registry you type. */
export interface Registry {
  id: string;
  label: string;
  host: string | null;
  example: string;
}
export const REGISTRIES: Registry[] = [
  { id: 'docker-hub', label: 'Docker Hub', host: '', example: 'org/app' },
  { id: 'ghcr', label: 'GitHub (ghcr.io)', host: 'ghcr.io', example: 'org/app' },
  { id: 'quay', label: 'Quay (quay.io)', host: 'quay.io', example: 'org/app' },
  { id: 'gitlab', label: 'GitLab (registry.gitlab.com)', host: 'registry.gitlab.com', example: 'group/project/app' },
  { id: 'other', label: 'Another registry…', host: null, example: 'team/app' },
];

const PATH_PART = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const REGISTRY_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;
const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/**
 * The image reference the "another image" form builds, or what is wrong with
 * it. A blank tag means `latest`, as Docker reads it.
 *
 * A registry address needs a dot, a port or to be `localhost`: Docker reads a
 * first part without one as a Docker Hub account, so `myregistry/app` would
 * be pulled from Docker Hub — from whoever owns that name there.
 */
export function imageReference(input: { registry: string; host: string; name: string; tag: string }): { ref: string | null; problem: string | null } {
  const registry = REGISTRIES.find((r) => r.id === input.registry);
  if (!registry) return { ref: null, problem: 'Choose a registry.' };
  let host = registry.host ?? input.host.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (registry.host === null) {
    if (!host) return { ref: null, problem: 'Type the registry address, e.g. registry.example.com or 192.168.1.10:5000.' };
    if (!REGISTRY_HOST.test(host)) return { ref: null, problem: 'A registry address is a host name with an optional port, e.g. registry.example.com:5000.' };
    if (!host.includes('.') && !host.includes(':') && host !== 'localhost') {
      return { ref: null, problem: 'Docker would read that as a Docker Hub account. Add the domain or the port, e.g. registry.lan or registry:5000.' };
    }
    if (host === 'docker.io' || host === 'index.docker.io' || host === 'registry-1.docker.io') host = '';
  }
  const name = input.name.trim().replace(/^\/+|\/+$/g, '');
  if (!name) return { ref: null, problem: 'Type the image name.' };
  const parts = name.split('/');
  if (!parts.every((p) => PATH_PART.test(p))) {
    return { ref: null, problem: 'An image name is lower-case letters, digits and . _ - separated by /, without the registry or the tag.' };
  }
  const tag = input.tag.trim() || 'latest';
  if (!IMAGE_TAG.test(tag)) return { ref: null, problem: 'A tag is letters, digits and . _ - (at most 128), not starting with . or -.' };
  const ref = `${host ? `${host}/` : ''}${name}:${tag}`;
  return looksLikeImage(ref) ? { ref, problem: null } : { ref: null, problem: 'That is not an image Docker can pull.' };
}

/** Docker Hub's own names for itself: a reference naming one is a Docker Hub image. */
const DOCKER_HUB_HOSTS = ['docker.io', 'index.docker.io', 'registry-1.docker.io'];

/**
 * A whole reference pasted into the "another image" form's Image field
 * (`ghcr.io/fluxerapp/fluxer:2026.1204.133614`), split into the form's fields,
 * so nobody has to take a registry's copy-paste line apart by hand.
 *
 * `registry: null` means the text named no registry: only the tag is split off
 * and the registry already chosen stays. A known host picks its entry; any other
 * becomes "Another registry…" with that address — `imageReference` still checks
 * it. Null when there is nothing to split (a plain name, an empty field) or the
 * reference pins a digest, which the form has no field for.
 */
export function splitImageReference(text: string): { registry: string | null; host: string; name: string; tag: string } | null {
  let rest = text.trim().replace(/^docker\s+pull\s+/i, '').replace(/^(?:docker|https?):\/\//i, '');
  if (!rest || /\s/.test(rest) || rest.includes('@')) return null;
  let host: string | null = null;
  const slash = rest.indexOf('/');
  if (slash > 0) {
    const first = rest.slice(0, slash);
    // Docker's own rule: a first part with a dot or a port, or localhost, is a registry.
    if (first.includes('.') || first.includes(':') || first.toLowerCase() === 'localhost') {
      host = first.toLowerCase();
      rest = rest.slice(slash + 1);
    }
  }
  let tag = '';
  const colon = rest.lastIndexOf(':');
  if (colon > rest.lastIndexOf('/')) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  if (host === null && !tag) return null;
  if (host === null) return { registry: null, host: '', name: rest, tag };
  if (DOCKER_HUB_HOSTS.includes(host)) return { registry: 'docker-hub', host: '', name: rest.replace(/^library\//, ''), tag };
  const known = REGISTRIES.find((r) => r.host === host && r.host !== '');
  return known ? { registry: known.id, host: '', name: rest, tag } : { registry: 'other', host, name: rest, tag };
}

export const SOURCE_LABELS: Record<ImageSource, string> = {
  official: 'Official image',
  verified: 'Verified publisher',
  'open-source': 'Open source',
  community: 'Community',
};

/** `registry.lan:5000/team/app:1.4` → `app`: a short name for a logo's initials. */
export function shortImageName(ref: string): string {
  return (ref.split('/').pop() ?? ref).split(/[:@]/)[0];
}
