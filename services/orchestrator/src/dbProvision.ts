import { randomBytes } from 'crypto';
import type { DatabaseEngine } from './types.js';
import type { Principal } from './auth.js';
import { scopeAllowsAdmin } from './apiTokens.js';

// Pure helpers for provisioning a managed database (#109): validating the engine,
// generating db-identifier-safe credentials, and who may expose one (#490). Kept
// side-effect-free so the rules are unit-tested; the container itself is started
// by the owning Node Agent.

export const DB_ENGINES: DatabaseEngine[] = ['mysql', 'mariadb', 'postgres'];

export function isDatabaseEngine(value: unknown): value is DatabaseEngine {
  return typeof value === 'string' && (DB_ENGINES as string[]).includes(value);
}

// Reduce an arbitrary server name to a safe identifier stem (lowercase, a-z0-9_).
function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 16) || 'srv'
  );
}

export interface DatabaseCredentials {
  name: string;
  username: string;
  password: string;
}

/**
 * The next free `_db<n>` for a server, after the highest one it has.
 *
 * It used to be the count plus one, so deleting the first of two databases and
 * adding one made a second `_db2` — and the node replaced the existing one, since
 * a database's container is named after it (#490).
 */
function nextSequence(existingNames: string[]): number {
  let highest = 0;
  for (const name of existingNames) {
    const match = /_db(\d+)$/.exec(name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest + 1;
}

/**
 * Generate a database name, user and password for a server. The name is unique
 * among the server's own databases, which is all it has to be: it is also the
 * name the server reaches it by, on a network only they share.
 */
export function generateDatabaseCredentials(serverName: string, existingNames: string[]): DatabaseCredentials {
  const base = slug(serverName);
  const suffix = randomBytes(3).toString('hex');
  return {
    name: `${base}_db${nextSequence(existingNames)}`,
    username: `u_${base}_${suffix}`.slice(0, 24),
    password: randomBytes(18).toString('base64url'),
  };
}

/**
 * May this caller also expose a database on the node's LAN (#490)?
 *
 * Platform administrators only for now — a host port is a way into the node's
 * network, not just into one server. One named check, so the custom roles redo
 * can turn it into a permission without hunting for it.
 */
export function canExposeDatabases(principal: Pick<Principal, 'platformRole' | 'scopes'>): boolean {
  if (principal.platformRole !== 'owner' && principal.platformRole !== 'admin') return false;
  return !principal.scopes || scopeAllowsAdmin(principal.scopes);
}
