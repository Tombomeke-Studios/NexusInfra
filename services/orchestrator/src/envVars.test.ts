import { describe, it, expect } from 'vitest';
import {
  ENV_LIMITS,
  appLockedKeys,
  envChanges,
  envChangeSummary,
  envFor,
  lockedKeyProblem,
  parseEnv,
  parseSecretKeys,
  startingSecretKeys,
} from './envVars.js';
import { getApp } from './catalogue.js';
import { getEgg } from './eggs.js';

describe('parseEnv', () => {
  it('accepts names with letters, digits, _ and . and keeps string values', () => {
    expect(parseEnv({ FLUXER_DOMAIN: 'chat.example.com', _X: '', 'spring.profiles.active': 'prod', A1: 'multi\nline' })).toEqual({
      ok: true,
      env: { FLUXER_DOMAIN: 'chat.example.com', _X: '', 'spring.profiles.active': 'prod', A1: 'multi\nline' },
    });
  });

  it('turns numbers and booleans into text, as a container sees them', () => {
    expect(parseEnv({ PORT: 8080, DEBUG: false })).toEqual({ ok: true, env: { PORT: '8080', DEBUG: 'false' } });
  });

  it('refuses anything but an object', () => {
    for (const v of [null, [], 'A=1', 3]) expect(parseEnv(v)).toEqual({ ok: false, error: 'env must be an object of names and values' });
  });

  it('refuses a bad name and says which', () => {
    expect(parseEnv({ '1ABC': 'x' })).toMatchObject({ ok: false, error: expect.stringContaining('"1ABC"') });
    expect(parseEnv({ 'A B': 'x' })).toMatchObject({ ok: false });
    expect(parseEnv({ 'A=B': 'x' })).toMatchObject({ ok: false });
    expect(parseEnv({ '': 'x' })).toMatchObject({ ok: false });
    expect(parseEnv({ ['A'.repeat(ENV_LIMITS.nameLength + 1)]: 'x' })).toMatchObject({ ok: false });
  });

  it('refuses a value that is not text, holds a NUL or is too long', () => {
    expect(parseEnv({ A: { x: 1 } })).toMatchObject({ ok: false, error: expect.stringContaining('A') });
    expect(parseEnv({ A: null })).toMatchObject({ ok: false });
    expect(parseEnv({ A: 'a\u0000b' })).toMatchObject({ ok: false, error: expect.stringContaining('A') });
    expect(parseEnv({ A: 'x'.repeat(ENV_LIMITS.valueLength + 1) })).toMatchObject({ ok: false });
  });

  it('refuses more variables than the limit', () => {
    const many = Object.fromEntries(Array.from({ length: ENV_LIMITS.count + 1 }, (_, i) => [`V${i}`, '']));
    expect(parseEnv(many)).toMatchObject({ ok: false, error: expect.stringContaining(String(ENV_LIMITS.count)) });
  });
});

describe('parseSecretKeys', () => {
  it('keeps the names that are in the env, once each', () => {
    expect(parseSecretKeys(['SMTP_PASSWORD', 'GONE', 'SMTP_PASSWORD'], { SMTP_PASSWORD: 'x', OTHER: 'y' })).toEqual({ ok: true, keys: ['SMTP_PASSWORD'] });
  });

  it('refuses anything but a list of names', () => {
    expect(parseSecretKeys('SMTP_PASSWORD', {})).toMatchObject({ ok: false });
    expect(parseSecretKeys([1], {})).toMatchObject({ ok: false });
  });
});

describe('catalogue apps', () => {
  const wordpress = getApp('wordpress')!;
  const postgres = getApp('postgres')!;

  it('locks the variables NexusInfra manages: generated secrets and the database ones the server has', () => {
    expect(appLockedKeys('app:postgres', { POSTGRES_PASSWORD: 'p', POSTGRES_USER: 'u' })).toContain('POSTGRES_PASSWORD');
    const env = { WORDPRESS_DB_HOST: 'h:3306', WORDPRESS_DB_PASSWORD: 'p', WORDPRESS_DB_NAME: 'n', WORDPRESS_DB_USER: 'u', EXTRA: '1' };
    expect(appLockedKeys(`app:${wordpress.id}`, env).sort()).toEqual(['WORDPRESS_DB_HOST', 'WORDPRESS_DB_NAME', 'WORDPRESS_DB_PASSWORD', 'WORDPRESS_DB_USER']);
    expect(postgres.secrets).toContain('POSTGRES_PASSWORD');
  });

  it('locks nothing on a server that is not from the catalogue', () => {
    expect(appLockedKeys('generic', { DB_PASSWORD: 'x' })).toEqual([]);
    expect(appLockedKeys('app:nope', { DB_PASSWORD: 'x' })).toEqual([]);
  });

  it('refuses a change to, or the removal of, a locked variable — and allows the rest', () => {
    const before = { WORDPRESS_DB_PASSWORD: 'p', EXTRA: '1' };
    const locked = ['WORDPRESS_DB_PASSWORD'];
    expect(lockedKeyProblem(before, { WORDPRESS_DB_PASSWORD: 'p', EXTRA: '2', NEW: 'x' }, locked)).toBeNull();
    expect(lockedKeyProblem(before, { WORDPRESS_DB_PASSWORD: 'changed', EXTRA: '1' }, locked)).toMatch(/WORDPRESS_DB_PASSWORD/);
    expect(lockedKeyProblem(before, { EXTRA: '1' }, locked)).toMatch(/WORDPRESS_DB_PASSWORD/);
  });

  it('starts generated passwords and database passwords out secret', () => {
    expect(startingSecretKeys({ type: 'app:postgres', env: { POSTGRES_PASSWORD: 'p', POSTGRES_USER: 'u' } })).toEqual(['POSTGRES_PASSWORD']);
    expect(startingSecretKeys({ type: `app:${wordpress.id}`, env: { WORDPRESS_DB_PASSWORD: 'p', WORDPRESS_DB_USER: 'u' } })).toEqual(['WORDPRESS_DB_PASSWORD']);
  });

  it('starts an egg\'s generated passwords out secret', () => {
    const egg = getEgg('palworld');
    const generated = egg?.variables.filter((v) => v.generate === 'password').map((v) => v.key) ?? [];
    const env = Object.fromEntries(generated.map((k) => [k, 'x']));
    expect(startingSecretKeys({ type: 'palworld', env })).toEqual(generated);
  });
});

describe('what a person sees', () => {
  const env = { A: '1', SECRET: 's' };

  it('gives the values to who may edit, and only the names to everyone else', () => {
    expect(envFor(env, ['SECRET'], true)).toEqual({ env, envKeys: ['A', 'SECRET'], secretEnvKeys: ['SECRET'] });
    expect(envFor(env, ['SECRET'], false)).toEqual({ envKeys: ['A', 'SECRET'], secretEnvKeys: ['SECRET'] });
  });
});

describe('envChanges', () => {
  it('names what was added, changed and removed — never a value', () => {
    const c = envChanges({ A: '1', B: '2', C: '3' }, { A: '1', B: 'two', D: '4' });
    expect(c).toEqual({ added: ['D'], changed: ['B'], removed: ['C'] });
    expect(envChangeSummary(c)).toBe('environment changed: added D; changed B; removed C');
    expect(envChangeSummary(envChanges({ A: '1' }, { A: '1' }))).toBeNull();
  });
});
