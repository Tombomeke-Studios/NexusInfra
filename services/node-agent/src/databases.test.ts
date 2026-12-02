import { describe, it, expect } from 'vitest';
import { buildDatabaseSpec, databaseContainerName, isDatabaseName, parseExposeAddress, serverNetworkFor } from './databases.js';

const base = { name: 'app_db1', username: 'u_app', password: 'secret', deploymentId: 'dep-1', expose: null };

describe('buildDatabaseSpec', () => {
  it('builds MySQL on the server network, with its own volume and a root password nobody is given', () => {
    const spec = buildDatabaseSpec({ ...base, engine: 'mysql' });
    expect(spec.image).toBe('mysql:8');
    expect(spec.containerName).toBe('nexusinfra-db-dep-1-app_db1');
    expect(spec.volume).toBe(spec.containerName);
    expect(spec.dataDir).toBe('/var/lib/mysql');
    expect(spec.network).toBe('nexusinfra-srv-dep-1');
    expect(spec.alias).toBe('app_db1');
    expect(spec.containerPort).toBe(3306);
    expect(spec.env).toEqual({
      MYSQL_DATABASE: 'app_db1',
      MYSQL_USER: 'u_app',
      MYSQL_PASSWORD: 'secret',
      MYSQL_RANDOM_ROOT_PASSWORD: 'yes',
    });
    expect(spec.expose).toBeNull();
  });

  it('never makes the app password the root password', () => {
    for (const engine of ['mysql', 'mariadb'] as const) {
      const env = buildDatabaseSpec({ ...base, engine }).env;
      expect(Object.entries(env).filter(([k]) => k.includes('ROOT_PASSWORD') && !k.includes('RANDOM'))).toEqual([]);
    }
  });

  it('builds MariaDB with its own variables', () => {
    const spec = buildDatabaseSpec({ ...base, engine: 'mariadb' });
    expect(spec.image).toBe('mariadb:11');
    expect(spec.env.MARIADB_RANDOM_ROOT_PASSWORD).toBe('yes');
    expect(spec.env.MARIADB_USER).toBe('u_app');
  });

  it('builds Postgres with POSTGRES_* and its data directory', () => {
    const spec = buildDatabaseSpec({ ...base, engine: 'postgres' });
    expect(spec.image).toBe('postgres:16');
    expect(spec.env).toEqual({ POSTGRES_DB: 'app_db1', POSTGRES_USER: 'u_app', POSTGRES_PASSWORD: 'secret' });
    expect(spec.dataDir).toBe('/var/lib/postgresql/data');
    expect(spec.containerPort).toBe(5432);
  });

  it('carries an exposure through unchanged', () => {
    const spec = buildDatabaseSpec({ ...base, engine: 'mysql', expose: { address: '192.168.0.229', hostPort: 31234 } });
    expect(spec.expose).toEqual({ address: '192.168.0.229', hostPort: 31234 });
  });

  it('refuses names and ids that could reach a Docker filter or another container', () => {
    expect(() => buildDatabaseSpec({ ...base, engine: 'mysql', name: 'a;b' })).toThrow();
    expect(() => buildDatabaseSpec({ ...base, engine: 'mysql', deploymentId: '../x' })).toThrow();
    expect(() => buildDatabaseSpec({ ...base, engine: 'mongo' as never })).toThrow();
  });
});

describe('names', () => {
  it('puts the server id in the container name, so two servers with one name do not collide', () => {
    expect(databaseContainerName('a', 'site_db1')).not.toBe(databaseContainerName('b', 'site_db1'));
    expect(serverNetworkFor('a')).toBe('nexusinfra-srv-a');
  });

  it('accepts what the orchestrator generates and nothing else', () => {
    expect(isDatabaseName('my_site_db2')).toBe(true);
    expect(isDatabaseName('My-Site')).toBe(false);
    expect(isDatabaseName('')).toBe(false);
    expect(isDatabaseName('x'.repeat(49))).toBe(false);
  });
});

describe('parseExposeAddress', () => {
  it('takes one concrete address', () => {
    expect(parseExposeAddress('192.168.0.229')).toBe('192.168.0.229');
    expect(parseExposeAddress(' fd00::1 ')).toBe('fd00::1');
  });

  it('is off when unset or not an address', () => {
    expect(parseExposeAddress(undefined)).toBeNull();
    expect(parseExposeAddress('')).toBeNull();
    expect(parseExposeAddress('nexus.local')).toBeNull();
  });

  it('refuses every-interface addresses, which is what this replaced', () => {
    expect(parseExposeAddress('0.0.0.0')).toBeNull();
    expect(parseExposeAddress('::')).toBeNull();
  });
});
