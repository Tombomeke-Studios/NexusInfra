import { isIP } from 'net';
import { isDeploymentId } from './volumes.js';

// Managed databases (#109, #490), the pure half: what a database container looks
// like. DockerodeRuntime.startDatabase runs it.
//
// A database belongs to one server and lives on that server's own network
// (`serverNetworkFor`): the server reaches it by name, and nothing else does. It
// used to publish its port on every interface of the host, so the whole LAN — and
// the internet, wherever the port was forwarded — could knock on it, with the
// app's password as the root password.

export type DatabaseEngine = 'mysql' | 'mariadb' | 'postgres';

export const DATABASE_ENGINES: DatabaseEngine[] = ['mysql', 'mariadb', 'postgres'];

/**
 * Marks a database container, its volume and its server's network; the value is
 * the server's deployment id. Deliberately not DEPLOYMENT_LABEL: that one makes a
 * container count as *the server*, and a database that stopped would be reported
 * as the server crashing.
 */
export const DATABASE_LABEL = 'nexusinfra.database';

const IMAGE: Record<DatabaseEngine, string> = {
  mysql: 'mysql:8',
  mariadb: 'mariadb:11',
  postgres: 'postgres:16',
};

const CONTAINER_PORT: Record<DatabaseEngine, number> = {
  mysql: 3306,
  mariadb: 3306,
  postgres: 5432,
};

/** Where each engine keeps its data — the named volume is mounted here. */
const DATA_DIR: Record<DatabaseEngine, string> = {
  mysql: '/var/lib/mysql',
  mariadb: '/var/lib/mysql',
  postgres: '/var/lib/postgresql/data',
};

/** What the orchestrator generates (dbProvision.ts); also the name the server reaches it by. */
const DATABASE_NAME = /^[a-z0-9_]{1,48}$/;

export function isDatabaseEngine(value: unknown): value is DatabaseEngine {
  return typeof value === 'string' && (DATABASE_ENGINES as string[]).includes(value);
}

export function isDatabaseName(value: unknown): value is string {
  return typeof value === 'string' && DATABASE_NAME.test(value);
}

/** The private network a server shares with its databases. */
export function serverNetworkFor(deploymentId: string): string {
  return `nexusinfra-srv-${deploymentId}`;
}

/**
 * The container (and volume) name of one database. The server's id is in it: the
 * name used to come from the server's *name* alone, and starting a container
 * removes whatever holds its name — so a second server called the same thing
 * deleted the first one's database.
 */
export function databaseContainerName(deploymentId: string, name: string): string {
  return `nexusinfra-db-${deploymentId}-${name}`;
}

/**
 * The address a database may be exposed on, from `DATABASE_EXPOSE_ADDRESS`, or
 * null when exposing is off. Only a concrete address: `0.0.0.0` and `::` are
 * every interface, which is the problem this replaced.
 */
export function parseExposeAddress(value: string | undefined): string | null {
  const address = value?.trim();
  if (!address || !isIP(address)) return null;
  if (address === '0.0.0.0' || address === '::' || address === '0:0:0:0:0:0:0:0') return null;
  return address;
}

export interface DatabaseProvisionRequest {
  engine: DatabaseEngine;
  name: string;
  username: string;
  password: string;
  deploymentId: string;
  /** Also publish the port on this address — the node's LAN address — or null. */
  expose: { address: string; hostPort: number } | null;
}

export interface DatabaseSpec {
  image: string;
  containerName: string;
  volume: string;
  dataDir: string;
  network: string;
  /** The name the server reaches it by on `network`. */
  alias: string;
  deploymentId: string;
  env: Record<string, string>;
  containerPort: number;
  expose: { address: string; hostPort: number } | null;
}

/** Everything about a database container except running it. Throws on a request that should never get this far. */
export function buildDatabaseSpec(req: DatabaseProvisionRequest): DatabaseSpec {
  if (!isDatabaseEngine(req.engine)) throw new Error('engine must be mysql, mariadb or postgres');
  if (!isDatabaseName(req.name)) throw new Error('invalid database name');
  if (!isDeploymentId(req.deploymentId)) throw new Error('invalid server id');

  const env: Record<string, string> =
    req.engine === 'postgres'
      ? { POSTGRES_DB: req.name, POSTGRES_USER: req.username, POSTGRES_PASSWORD: req.password }
      : req.engine === 'mariadb'
        ? {
            MARIADB_DATABASE: req.name,
            MARIADB_USER: req.username,
            MARIADB_PASSWORD: req.password,
            // A root password nobody is given. It was the app's password, so the
            // app's login was also root.
            MARIADB_RANDOM_ROOT_PASSWORD: 'yes',
          }
        : {
            MYSQL_DATABASE: req.name,
            MYSQL_USER: req.username,
            MYSQL_PASSWORD: req.password,
            MYSQL_RANDOM_ROOT_PASSWORD: 'yes',
          };

  const containerName = databaseContainerName(req.deploymentId, req.name);
  return {
    image: IMAGE[req.engine],
    containerName,
    volume: containerName,
    dataDir: DATA_DIR[req.engine],
    network: serverNetworkFor(req.deploymentId),
    alias: req.name,
    deploymentId: req.deploymentId,
    env,
    containerPort: CONTAINER_PORT[req.engine],
    expose: req.expose,
  };
}

/** A host port for an exposed database, from a high, unprivileged range. */
export function pickDatabasePort(): number {
  return 30000 + Math.floor(Math.random() * 10000);
}
