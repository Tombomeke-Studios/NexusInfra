import type { ServerDatabase } from './api';

// How a managed database is described on the Databases tab (#490). Pure, so the
// wording is tested without rendering.

/**
 * A database from before #490: published on every interface of the node, and
 * listed with an address (`DATABASE_PUBLIC_HOST`, usually `localhost`) its own
 * server cannot reach it at. A new one's host is its own name on the server's
 * private network.
 */
export function isLegacyDatabase(db: Pick<ServerDatabase, 'name' | 'host'>): boolean {
  return db.host !== db.name;
}

/** How the server connects: `user@name:port`. */
export function serverConnection(db: Pick<ServerDatabase, 'username' | 'host' | 'port'>): string {
  return `${db.username}@${db.host}:${db.port}`;
}

/** Where it is also reachable on the node's LAN, or null when it is not exposed. */
export function lanConnection(db: Pick<ServerDatabase, 'lanHost' | 'lanPort'>): string | null {
  return db.lanHost && db.lanPort ? `${db.lanHost}:${db.lanPort}` : null;
}
