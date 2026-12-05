import { getApp } from './catalogue.js';
import { getEgg } from './eggs.js';

/**
 * A server's environment variables: what may be stored, who sees the values,
 * which ones NexusInfra manages for a catalogue app, and which start out secret.
 * Pure — the routes in api.ts apply it.
 *
 * Values used to go to anyone who could see the server, viewers included, so a
 * share "to watch" handed over the generated database password with it. Values
 * now go only to who may change them (`server.edit`); everyone else gets the
 * names. An operator can still read them from a shell (`console.connect`) —
 * that role is trusted with the running container.
 */

export const ENV_LIMITS = { count: 200, nameLength: 128, valueLength: 32 * 1024 } as const;

/** Letters, digits, `_` and `.` (`spring.profiles.active`), not starting with a digit. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;

export function isEnvName(name: string): boolean {
  return name.length <= ENV_LIMITS.nameLength && ENV_NAME.test(name);
}

export type EnvResult = { ok: true; env: Record<string, string> } | { ok: false; error: string };

/**
 * The checked environment from a request. A number or boolean is taken as its
 * text (that is all a container sees); anything else that is not text is refused,
 * rather than stored as `[object Object]`.
 */
export function parseEnv(value: unknown): EnvResult {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'env must be an object of names and values' };
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > ENV_LIMITS.count) return { ok: false, error: `a server can have at most ${ENV_LIMITS.count} environment variables` };
  const env: Record<string, string> = {};
  for (const [name, raw] of entries) {
    if (!isEnvName(name)) {
      return { ok: false, error: `"${name.slice(0, 40)}" is not a variable name: letters, digits, _ and . only, not starting with a digit` };
    }
    if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') return { ok: false, error: `${name} must be text` };
    const text = String(raw);
    if (text.includes('\u0000')) return { ok: false, error: `${name} contains a NUL character` };
    if (text.length > ENV_LIMITS.valueLength) return { ok: false, error: `${name} is longer than ${ENV_LIMITS.valueLength / 1024} KB` };
    env[name] = text;
  }
  return { ok: true, env };
}

/** Which names to mask in the panel: only names the environment has, once each. */
export function parseSecretKeys(value: unknown, env: Record<string, string>): { ok: true; keys: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value) || !value.every((k) => typeof k === 'string')) {
    return { ok: false, error: 'secretEnvKeys must be a list of variable names' };
  }
  return { ok: true, keys: [...new Set(value as string[])].filter((k) => k in env) };
}

/** The variables a catalogue entry fills in and NexusInfra keeps for it: generated secrets and database ones. */
function managedAppKeys(type: string): { secrets: string[]; database: string[] } {
  const app = type.startsWith('app:') ? getApp(type.slice(4)) : null;
  if (!app) return { secrets: [], database: [] };
  const db = app.database;
  const database = db ? [...new Set([...Object.keys(db.env), ...Object.values(db.envByEngine ?? {}).flatMap((e) => Object.keys(e ?? {}))])] : [];
  return { secrets: [...(app.secrets ?? [])], database };
}

/**
 * The variables of a catalogue app that cannot be edited: its generated secrets
 * and the database variables the server actually has. Changing them would not
 * change the database (its password was set on first start), only break the
 * connection. The app's other defaults (`WEB_DOCUMENT_ROOT`, …) stay editable.
 */
export function appLockedKeys(type: string, env: Record<string, string>): string[] {
  const { secrets, database } = managedAppKeys(type);
  return [...new Set([...secrets, ...database])].filter((k) => k in env);
}

/** Why an edit cannot be stored, or null: a locked variable must keep its value. */
export function lockedKeyProblem(before: Record<string, string>, after: Record<string, string>, locked: string[]): string | null {
  for (const key of locked) {
    if (!(key in after)) return `${key} is managed by NexusInfra for this app and cannot be removed`;
    if (after[key] !== before[key]) return `${key} is managed by NexusInfra for this app and cannot be changed`;
  }
  return null;
}

/** Which variables a new server masks from the start: generated passwords and database passwords. */
export function startingSecretKeys(server: { type: string; env: Record<string, string> }): string[] {
  const { secrets, database } = managedAppKeys(server.type);
  const egg = getEgg(server.type);
  const generated = egg?.variables.filter((v) => v.generate === 'password').map((v) => v.key) ?? [];
  const dbPasswords = database.filter((k) => /PASS/i.test(k));
  return [...new Set([...secrets, ...dbPasswords, ...generated])].filter((k) => k in server.env);
}

/** The environment as one person may see it: values only with `server.edit`. */
export function envFor(
  env: Record<string, string>,
  secretEnvKeys: string[],
  seesValues: boolean
): { env?: Record<string, string>; envKeys: string[]; secretEnvKeys: string[] } {
  const envKeys = Object.keys(env);
  return seesValues ? { env, envKeys, secretEnvKeys } : { envKeys, secretEnvKeys };
}

export interface EnvChanges {
  added: string[];
  changed: string[];
  removed: string[];
}

export function envChanges(before: Record<string, string>, after: Record<string, string>): EnvChanges {
  return {
    added: Object.keys(after).filter((k) => !(k in before)),
    changed: Object.keys(after).filter((k) => k in before && before[k] !== after[k]),
    removed: Object.keys(before).filter((k) => !(k in after)),
  };
}

/** The activity-log line for an environment edit — names only, never a value — or null when nothing changed. */
export function envChangeSummary(c: EnvChanges): string | null {
  const parts = [
    c.added.length ? `added ${c.added.join(', ')}` : '',
    c.changed.length ? `changed ${c.changed.join(', ')}` : '',
    c.removed.length ? `removed ${c.removed.join(', ')}` : '',
  ].filter(Boolean);
  return parts.length ? `environment changed: ${parts.join('; ')}` : null;
}
