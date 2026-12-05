// Client-side user preferences, persisted in localStorage. The single place that
// reads/writes the prefs blob (mirrors session.ts for the token). Starts with the
// first-run intro flag (#123); the customisable form defaults land here too (#124).

import { DEFAULT_SIZES, type SizeId, type SizePreset } from './wizard';

const PREFS_KEY = 'nexusinfra.prefs';

// Customisable defaults for the New Deployment form (#124). Changing these lets a
// user tailor the panel to how they usually deploy, so the form starts pre-filled.
export interface DeploymentDefaults {
  type: 'app' | 'game' | 'website';
  /** The size the wizard starts on; `custom` starts on the limits below. */
  size: SizeId | 'custom';
  /** What Small, Medium and Large mean on this panel. */
  sizes: Record<SizeId, SizePreset>;
  cpu: number;
  ram: number;
  disk: number;
  swap: number;
  io: 'low' | 'normal' | 'high';
  restart: 'no' | 'on-failure' | 'always';
  oom: boolean;
}

export const DEFAULT_DEPLOYMENT: DeploymentDefaults = {
  type: 'app',
  size: 'medium',
  sizes: DEFAULT_SIZES,
  cpu: 50,
  ram: 50,
  disk: 50,
  swap: 0,
  io: 'normal',
  restart: 'on-failure',
  oom: false,
};

export interface Prefs {
  introSeen?: boolean;
  deploymentDefaults?: Partial<DeploymentDefaults>;
}

export function getPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Prefs) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function setPrefs(patch: Partial<Prefs>): Prefs {
  const next = { ...getPrefs(), ...patch };
  localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  return next;
}

export function hasSeenIntro(): boolean {
  return getPrefs().introSeen === true;
}

export function markIntroSeen(): void {
  setPrefs({ introSeen: true });
}

/** The effective deployment defaults: the built-in defaults with the user's overrides applied. */
export function getDeploymentDefaults(): DeploymentDefaults {
  const saved = getPrefs().deploymentDefaults ?? {};
  // Sizes merge one by one, so a panel that saved only Large keeps the built-in Small.
  return { ...DEFAULT_DEPLOYMENT, ...saved, sizes: { ...DEFAULT_SIZES, ...(saved.sizes ?? {}) } };
}

export function setDeploymentDefaults(patch: Partial<DeploymentDefaults>): void {
  setPrefs({ deploymentDefaults: { ...getPrefs().deploymentDefaults, ...patch } });
}

/** Clear the user's deployment-default overrides, reverting to the built-ins. */
export function resetDeploymentDefaults(): void {
  setPrefs({ deploymentDefaults: {} });
}
