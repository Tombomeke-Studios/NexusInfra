import { describe, it, expect } from 'vitest';
import { canExposeDatabases, generateDatabaseCredentials, isDatabaseEngine } from './dbProvision.js';

describe('isDatabaseEngine', () => {
  it('accepts the supported engines and rejects others', () => {
    expect(isDatabaseEngine('mysql')).toBe(true);
    expect(isDatabaseEngine('postgres')).toBe(true);
    expect(isDatabaseEngine('mariadb')).toBe(true);
    expect(isDatabaseEngine('mongo')).toBe(false);
    expect(isDatabaseEngine(undefined)).toBe(false);
  });
});

describe('generateDatabaseCredentials', () => {
  it('derives a safe db name from the server name', () => {
    const creds = generateDatabaseCredentials('My Cool Server!', []);
    expect(creds.name).toBe('my_cool_server_db1');
    expect(creds.username).toMatch(/^u_my_cool_server_[0-9a-f]{6}$/);
    expect(creds.password.length).toBeGreaterThanOrEqual(20);
  });

  it('falls back to a stem for names with no safe characters', () => {
    expect(generateDatabaseCredentials('!!!', []).name).toBe('srv_db1');
  });

  it('never repeats a name the server still has, after one in the middle was deleted (#490)', () => {
    // db1 deleted, db2 left: the count plus one was 2 again, and the node replaced db2.
    expect(generateDatabaseCredentials('site', ['site_db2']).name).toBe('site_db3');
    expect(generateDatabaseCredentials('site', ['site_db1', 'site_db7', 'other']).name).toBe('site_db8');
  });

  it('generates a distinct password each time', () => {
    const a = generateDatabaseCredentials('svc', []);
    const b = generateDatabaseCredentials('svc', []);
    expect(a.password).not.toBe(b.password);
  });
});

describe('canExposeDatabases', () => {
  it('allows platform administrators only', () => {
    expect(canExposeDatabases({ platformRole: 'owner' })).toBe(true);
    expect(canExposeDatabases({ platformRole: 'admin' })).toBe(true);
    expect(canExposeDatabases({ platformRole: 'user' })).toBe(false);
  });

  it('holds an API token to its admin scope', () => {
    expect(canExposeDatabases({ platformRole: 'owner', scopes: ['write'] })).toBe(false);
    expect(canExposeDatabases({ platformRole: 'owner', scopes: ['write', 'admin'] })).toBe(true);
  });
});
