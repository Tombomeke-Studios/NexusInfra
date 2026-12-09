import type { DatabaseEngine } from './types.js';
import type { VersionRule } from './imageVersions.js';
import { generateSecret } from './eggs.js';

// The app catalogue: what the New Deployment wizard offers besides game servers
// — websites, popular self-hosted apps, databases.
//
// **To add an app, add an entry to APPS.** Nothing else lists them: the panel
// draws its picker from `GET /apps`, and the versions come from the registry
// (imageVersions.ts). To take one out of the picker without breaking servers
// already made from it, set `hidden: true` — phpMyAdmin and Adminer go that way
// once the panel has its own SQL manager.
//
// Like the eggs, this is the server's recipe, not the browser's: the image,
// the port, the data directories, generated secrets and the database variables
// are decided here, so a caller that skips the wizard cannot skip them.

export type AppKind = 'website' | 'app';
export type AppCategory = 'web' | 'tools' | 'database' | 'admin';

/**
 * The variables an app reads its database from. Values are templates:
 * `{host}`, `{port}`, `{name}`, `{user}`, `{password}`.
 */
export interface AppDatabase {
  engines: DatabaseEngine[];
  /** The app cannot run without one, so the wizard does not ask. */
  required: boolean;
  env: Record<string, string>;
  /** Per-engine variables, over `env`. */
  envByEngine?: Partial<Record<DatabaseEngine, Record<string, string>>>;
}

export interface AppEntry {
  id: string;
  name: string;
  kind: AppKind;
  category: AppCategory;
  /** A logo the panel bundles (simple-icons slug); the panel draws initials for an unknown one. */
  logo: string;
  description: string;
  /** The repository to pull, without a tag: `nginx`, `webdevops/php-nginx`. */
  image: string;
  versions: VersionRule;
  /** The container port the app serves on. */
  port: number;
  /** Directories that must outlive the container. */
  persistPaths: string[];
  env?: Record<string, string>;
  /** Variables filled with a fresh random secret at creation. */
  secrets?: string[];
  database?: AppDatabase;
  /** Kept for servers made from it; no longer offered. */
  hidden?: boolean;
  /**
   * Where the site's files go, for a server that serves files you upload: the
   * wizard offers a folder or .zip for it, and the Files tab opens there. `uid`
   * and `gid` own what is uploaded — the image's web user — when the image
   * needs that; without them uploads are root's (the official images read
   * root's files fine). Not on WordPress: its files are its own.
   */
  webRoot?: WebRoot;
}

export interface WebRoot {
  path: string;
  uid?: number;
  gid?: number;
}

/** The variables the PHP website and any generic app get: one name each, no surprises. */
const GENERIC_DB_ENV = { DB_HOST: '{host}', DB_PORT: '{port}', DB_NAME: '{name}', DB_USER: '{user}', DB_PASSWORD: '{password}' };

export const APPS: AppEntry[] = [
  // ── Websites ───────────────────────────────────────────────────────────────
  {
    id: 'static-site',
    name: 'Static website',
    kind: 'website',
    category: 'web',
    logo: 'html5',
    description: 'HTML, CSS and JavaScript served by nginx. Upload your files to the web root.',
    image: 'nginx',
    versions: { hubRepo: 'library/nginx', tagPattern: '^(\\d+\\.\\d+)-alpine$', tagTemplate: '{v}-alpine', fallback: ['1.31', '1.30'], max: 2 },
    port: 80,
    persistPaths: ['/usr/share/nginx/html'],
    webRoot: { path: '/usr/share/nginx/html' },
  },
  {
    // webdevops/php-nginx: nginx and PHP-FPM in one image, with the extensions a
    // typical site needs already built in (mysqli, PDO for MySQL and PostgreSQL,
    // gd, intl, imagick, zip, redis, opcache). The official php image has none of
    // them, and the slimmer images we looked at lacked mysqli, gd and intl.
    id: 'php-site',
    name: 'PHP website',
    kind: 'website',
    category: 'web',
    logo: 'php',
    description: 'PHP with nginx and the common extensions (PDO, mysqli, gd, intl, imagick, zip). Optional database.',
    image: 'webdevops/php-nginx',
    versions: { hubRepo: 'webdevops/php-nginx', tagPattern: '^(\\d+\\.\\d+)-alpine$', tagTemplate: '{v}-alpine', eolProduct: 'php', fallback: ['8.6', '8.5', '8.4', '8.3'] },
    port: 80,
    persistPaths: ['/app'],
    env: { WEB_DOCUMENT_ROOT: '/app' },
    // PHP-FPM runs as the image's `application` user, uid/gid 1000
    // (APPLICATION_UID/GID in the image), so a site that writes its own files
    // (uploads, caches) can.
    webRoot: { path: '/app', uid: 1000, gid: 1000 },
    database: { engines: ['mariadb', 'mysql', 'postgres'], required: false, env: GENERIC_DB_ENV },
  },

  // ── Apps ───────────────────────────────────────────────────────────────────
  {
    id: 'wordpress',
    name: 'WordPress',
    kind: 'app',
    category: 'web',
    logo: 'wordpress',
    description: 'Blog and website builder. Comes with its own MariaDB database.',
    image: 'wordpress',
    versions: { hubRepo: 'library/wordpress', tagPattern: '^(\\d+\\.\\d+)-apache$', tagTemplate: '{v}-apache', eolProduct: 'wordpress', fallback: ['7.1'], max: 2 },
    port: 80,
    persistPaths: ['/var/www/html'],
    database: {
      engines: ['mariadb', 'mysql'],
      required: true,
      env: { WORDPRESS_DB_HOST: '{host}:{port}', WORDPRESS_DB_NAME: '{name}', WORDPRESS_DB_USER: '{user}', WORDPRESS_DB_PASSWORD: '{password}' },
    },
  },
  {
    id: 'ghost',
    name: 'Ghost',
    kind: 'app',
    category: 'web',
    logo: 'ghost',
    description: 'Publishing platform for blogs and newsletters. Comes with its own MySQL database.',
    image: 'ghost',
    versions: { hubRepo: 'library/ghost', tagPattern: '^(\\d+)-alpine$', tagTemplate: '{v}-alpine', fallback: ['6'], max: 2 },
    port: 2368,
    persistPaths: ['/var/lib/ghost/content'],
    database: {
      // Ghost supports MySQL 8 only in production.
      engines: ['mysql'],
      required: true,
      env: {
        database__client: 'mysql',
        database__connection__host: '{host}',
        database__connection__port: '{port}',
        database__connection__user: '{user}',
        database__connection__password: '{password}',
        database__connection__database: '{name}',
      },
    },
  },
  {
    id: 'nextcloud',
    name: 'Nextcloud',
    kind: 'app',
    category: 'tools',
    logo: 'nextcloud',
    description: 'Files, calendar and contacts in your own cloud. SQLite without a database.',
    image: 'nextcloud',
    versions: { hubRepo: 'library/nextcloud', tagPattern: '^(\\d+)-apache$', tagTemplate: '{v}-apache', eolProduct: 'nextcloud', fallback: ['35', '34', '33'], max: 3 },
    port: 80,
    persistPaths: ['/var/www/html'],
    database: {
      engines: ['mariadb', 'mysql', 'postgres'],
      required: false,
      env: {},
      envByEngine: {
        mariadb: { MYSQL_HOST: '{host}:{port}', MYSQL_DATABASE: '{name}', MYSQL_USER: '{user}', MYSQL_PASSWORD: '{password}' },
        mysql: { MYSQL_HOST: '{host}:{port}', MYSQL_DATABASE: '{name}', MYSQL_USER: '{user}', MYSQL_PASSWORD: '{password}' },
        postgres: { POSTGRES_HOST: '{host}:{port}', POSTGRES_DB: '{name}', POSTGRES_USER: '{user}', POSTGRES_PASSWORD: '{password}' },
      },
    },
  },
  {
    id: 'vaultwarden',
    name: 'Vaultwarden',
    kind: 'app',
    category: 'tools',
    logo: 'vaultwarden',
    description: 'Password manager compatible with the Bitwarden apps.',
    image: 'vaultwarden/server',
    versions: { hubRepo: 'vaultwarden/server', tagPattern: '^(\\d+\\.\\d+\\.\\d+)-alpine$', tagTemplate: '{v}-alpine', fallback: ['1.37.5'], max: 2 },
    port: 80,
    persistPaths: ['/data'],
  },
  {
    id: 'uptime-kuma',
    name: 'Uptime Kuma',
    kind: 'app',
    category: 'tools',
    logo: 'uptimekuma',
    description: 'Watches your websites and services and tells you when one goes down.',
    image: 'louislam/uptime-kuma',
    versions: { hubRepo: 'louislam/uptime-kuma', tagPattern: '^(\\d+)$', tagTemplate: '{v}', fallback: ['2'], max: 2 },
    port: 3001,
    persistPaths: ['/app/data'],
  },
  {
    id: 'gitea',
    name: 'Gitea',
    kind: 'app',
    category: 'tools',
    logo: 'gitea',
    description: 'Git hosting with issues and pull requests. SQLite without a database.',
    image: 'gitea/gitea',
    versions: { hubRepo: 'gitea/gitea', tagPattern: '^(\\d+\\.\\d+)$', tagTemplate: '{v}', fallback: ['28.4'], max: 2 },
    port: 3000,
    persistPaths: ['/data'],
    database: {
      engines: ['mariadb', 'mysql', 'postgres'],
      required: false,
      env: { GITEA__database__HOST: '{host}:{port}', GITEA__database__NAME: '{name}', GITEA__database__USER: '{user}', GITEA__database__PASSWD: '{password}' },
      envByEngine: {
        mariadb: { GITEA__database__DB_TYPE: 'mysql' },
        mysql: { GITEA__database__DB_TYPE: 'mysql' },
        postgres: { GITEA__database__DB_TYPE: 'postgres' },
      },
    },
  },
  {
    // The static website, with nothing decided for you: bring your own
    // configuration under /etc/nginx/conf.d as well as the files.
    id: 'nginx',
    name: 'nginx',
    kind: 'app',
    category: 'web',
    logo: 'nginx',
    description: 'The nginx web server and reverse proxy. Your files and your own configuration are both kept.',
    image: 'nginx',
    versions: { hubRepo: 'library/nginx', tagPattern: '^(\\d+\\.\\d+)-alpine$', tagTemplate: '{v}-alpine', fallback: ['1.31', '1.30'], max: 2 },
    port: 80,
    persistPaths: ['/usr/share/nginx/html', '/etc/nginx/conf.d'],
    webRoot: { path: '/usr/share/nginx/html' },
  },
  {
    id: 'caddy',
    name: 'Caddy',
    kind: 'app',
    category: 'web',
    logo: 'caddy',
    description: 'Web server with a one-file configuration.',
    image: 'caddy',
    versions: { hubRepo: 'library/caddy', tagPattern: '^(\\d+\\.\\d+)-alpine$', tagTemplate: '{v}-alpine', eolProduct: 'caddy', fallback: ['2.11', '2.10'], max: 2 },
    port: 80,
    persistPaths: ['/data', '/config', '/usr/share/caddy'],
  },
  {
    id: 'apache',
    name: 'Apache httpd',
    kind: 'app',
    category: 'web',
    logo: 'apache',
    description: 'The Apache web server, serving the files you upload.',
    image: 'httpd',
    versions: { hubRepo: 'library/httpd', tagPattern: '^(\\d+\\.\\d+)-alpine$', tagTemplate: '{v}-alpine', fallback: ['2.4'], max: 1 },
    port: 80,
    persistPaths: ['/usr/local/apache2/htdocs'],
    webRoot: { path: '/usr/local/apache2/htdocs' },
  },

  // ── Databases on their own ─────────────────────────────────────────────────
  // For a database one server uses, the Databases tab (or "Add a database" in the
  // wizard) is the better way: it is reachable from that server only. These are
  // for a database you want on its own port.
  {
    id: 'postgres',
    name: 'PostgreSQL',
    kind: 'app',
    category: 'database',
    logo: 'postgresql',
    description: 'PostgreSQL on its own port. The password is generated; find it under Settings.',
    image: 'postgres',
    versions: { hubRepo: 'library/postgres', tagPattern: '^(\\d+)-alpine$', tagTemplate: '{v}-alpine', eolProduct: 'postgresql', fallback: ['19', '18', '17', '16'] },
    port: 5432,
    // From 18 the image keeps its data under /var/lib/postgresql/<major>, so the
    // parent directory is what survives a major upgrade.
    persistPaths: ['/var/lib/postgresql'],
    secrets: ['POSTGRES_PASSWORD'],
  },
  {
    id: 'mysql',
    name: 'MySQL',
    kind: 'app',
    category: 'database',
    logo: 'mysql',
    description: 'MySQL on its own port. The root password is generated; find it under Settings.',
    image: 'mysql',
    versions: { hubRepo: 'library/mysql', tagPattern: '^(\\d+\\.\\d+)$', tagTemplate: '{v}', eolProduct: 'mysql', fallback: ['9.7', '8.4'], max: 3 },
    port: 3306,
    persistPaths: ['/var/lib/mysql'],
    secrets: ['MYSQL_ROOT_PASSWORD'],
  },
  {
    id: 'mariadb',
    name: 'MariaDB',
    kind: 'app',
    category: 'database',
    logo: 'mariadb',
    description: 'MariaDB on its own port. The root password is generated; find it under Settings.',
    image: 'mariadb',
    versions: { hubRepo: 'library/mariadb', tagPattern: '^(\\d+\\.\\d+)$', tagTemplate: '{v}', eolProduct: 'mariadb', fallback: ['13.1', '12.3', '11.8'] },
    port: 3306,
    persistPaths: ['/var/lib/mysql'],
    secrets: ['MARIADB_ROOT_PASSWORD'],
  },

  // ── Database admin — hidden once the panel has its own SQL manager ──────────
  {
    id: 'phpmyadmin',
    name: 'phpMyAdmin',
    kind: 'app',
    category: 'admin',
    logo: 'phpmyadmin',
    description: 'Web interface for MySQL and MariaDB. Connects to any server you name.',
    image: 'phpmyadmin',
    versions: { hubRepo: 'library/phpmyadmin', tagPattern: '^(\\d+\\.\\d+)$', tagTemplate: '{v}', eolProduct: 'phpmyadmin', fallback: ['5.2'], max: 2 },
    port: 80,
    persistPaths: [],
    env: { PMA_ARBITRARY: '1' },
  },
  {
    id: 'adminer',
    name: 'Adminer',
    kind: 'app',
    category: 'admin',
    logo: 'adminer',
    description: 'One-page database manager for MySQL, MariaDB and PostgreSQL.',
    image: 'adminer',
    versions: { hubRepo: 'library/adminer', tagPattern: '^(\\d+)$', tagTemplate: '{v}', fallback: ['6', '5'], max: 2 },
    port: 8080,
    persistPaths: [],
  },
];

export function getApp(id: string): AppEntry | null {
  return APPS.find((a) => a.id === id) ?? null;
}

/** The catalogue entry a server was made from (`type` is `app:<id>`), or null. */
export function appOfType(type: string): AppEntry | null {
  return type.startsWith('app:') ? getApp(type.slice(4)) : null;
}

/**
 * Who owns what is uploaded into `dir` on a server of this type: the web root's
 * user for the web root and anything under it, otherwise nobody in particular
 * (null — root, as any other upload). `dir` is an absolute container path.
 */
export function uploadOwnerFor(type: string, dir: string): { uid: number; gid: number } | null {
  const root = appOfType(type)?.webRoot;
  if (!root || root.uid === undefined || root.gid === undefined) return null;
  const clean = '/' + dir.split('/').filter((s) => s && s !== '.').join('/');
  if (dir.split('/').includes('..')) return null;
  return clean === root.path || clean.startsWith(`${root.path}/`) ? { uid: root.uid, gid: root.gid } : null;
}

export class AppValidationError extends Error {}

/** What Docker accepts as a tag: up to 128 of `[A-Za-z0-9_.-]`, not starting with `.` or `-`. */
export const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export interface AppDatabaseCredentials {
  engine: DatabaseEngine;
  host: string;
  port: number;
  name: string;
  user: string;
  password: string;
}

/** An app's database variables for one database. */
export function databaseEnvFor(db: AppDatabase, creds: AppDatabaseCredentials): Record<string, string> {
  const values: Record<string, string> = { host: creds.host, port: String(creds.port), name: creds.name, user: creds.user, password: creds.password };
  const fill = (template: string) => template.replace(/\{(host|port|name|user|password)\}/g, (_, key: string) => values[key]);
  const out: Record<string, string> = {};
  for (const [key, template] of Object.entries({ ...db.env, ...(db.envByEngine?.[creds.engine] ?? {}) })) out[key] = fill(template);
  return out;
}

export interface AppDeployment {
  dockerImage: string;
  /** Host port (`auto` unless the caller chose one) → container port; empty when nothing is published. */
  ports: Record<string, string>;
  env: Record<string, string>;
  persistPaths: string[];
  type: string;
}

/**
 * Turn a catalogue entry into what a server is created from.
 *
 * Any tag the caller names is allowed — the offered versions are a suggestion,
 * not a gate — but it must be a tag, so nothing else rides along in the image
 * reference. A database is the caller's to provision; this only says which
 * variables carry it.
 */
export function buildAppDeployment(
  app: AppEntry,
  input: { tag?: unknown; hostPort?: unknown; database?: AppDatabaseCredentials | null },
  secret: () => string = () => generateSecret(24)
): AppDeployment {
  const tag = input.tag === undefined || input.tag === '' ? app.versions.tagTemplate.replace('{v}', app.versions.fallback[0]) : input.tag;
  if (typeof tag !== 'string' || !IMAGE_TAG.test(tag)) throw new AppValidationError('the version must be an image tag, like 8.6-alpine');

  // `none` publishes nothing: the server is reached by a domain, through the proxy.
  let host: string | null = input.hostPort === 'none' ? null : 'auto';
  if (host !== null && input.hostPort !== undefined && input.hostPort !== null && input.hostPort !== '' && input.hostPort !== 'auto') {
    const n = Number(input.hostPort);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new AppValidationError('the port must be a number from 1 to 65535, auto, or none');
    host = String(n);
  }

  if (app.database?.required && !input.database) throw new AppValidationError(`${app.name} needs a database`);
  if (input.database && !app.database) throw new AppValidationError(`${app.name} does not use a database`);
  if (input.database && !app.database!.engines.includes(input.database.engine)) {
    throw new AppValidationError(`${app.name} works with ${app.database!.engines.join(', ')}`);
  }

  const env: Record<string, string> = { ...(app.env ?? {}) };
  for (const key of app.secrets ?? []) env[key] = secret();
  if (input.database && app.database) Object.assign(env, databaseEnvFor(app.database, input.database));

  return {
    dockerImage: `${app.image}:${tag}`,
    ports: host === null ? {} : { [host]: String(app.port) },
    env,
    persistPaths: [...app.persistPaths],
    type: `app:${app.id}`,
  };
}
