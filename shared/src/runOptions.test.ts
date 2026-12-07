import { describe, it, expect } from 'vitest';
import { groupNetworkFor, hasHealthcheck, isGroupId, isServiceName, parseHealthcheck, parseRunOptions } from './runOptions.js';

describe('parseRunOptions', () => {
  it('keeps only what is set', () => {
    expect(parseRunOptions(undefined)).toEqual({ ok: true, value: {} });
    expect(parseRunOptions({ command: [], entrypoint: null, user: '', workingDir: '' })).toEqual({ ok: true, value: {} });
  });

  it('takes a command, entrypoint, user and working directory', () => {
    const parsed = parseRunOptions({ command: ['npm', 'start'], entrypoint: ['/bin/sh', '-c'], user: '1000:1000', workingDir: '/app' });
    expect(parsed).toEqual({ ok: true, value: { command: ['npm', 'start'], entrypoint: ['/bin/sh', '-c'], user: '1000:1000', workingDir: '/app' } });
  });

  it('refuses what Docker would read differently or not at all', () => {
    expect(parseRunOptions({ command: 'npm start' }).ok).toBe(false);
    expect(parseRunOptions({ command: ['a\0b'] }).ok).toBe(false);
    expect(parseRunOptions({ command: Array(65).fill('x') }).ok).toBe(false);
    expect(parseRunOptions({ user: 'root; rm' }).ok).toBe(false);
    expect(parseRunOptions({ user: 'a:b:c' }).ok).toBe(false);
    expect(parseRunOptions({ workingDir: 'app' }).ok).toBe(false);
    expect(parseRunOptions({ workingDir: '/app/../etc' }).ok).toBe(false);
    expect(parseRunOptions([]).ok).toBe(false);
  });
});

describe('parseHealthcheck', () => {
  it('takes Docker\'s three forms', () => {
    expect(parseHealthcheck({ test: ['CMD-SHELL', 'curl -f http://localhost/ || exit 1'], intervalSec: 10, retries: 3 })).toEqual({
      ok: true,
      value: { test: ['CMD-SHELL', 'curl -f http://localhost/ || exit 1'], intervalSec: 10, retries: 3 },
    });
    expect(parseHealthcheck({ test: ['CMD', 'pg_isready'] }).ok).toBe(true);
    expect(parseHealthcheck({ test: ['NONE'] }).ok).toBe(true);
  });

  it('refuses a test Docker would not run', () => {
    expect(parseHealthcheck({ test: ['curl', 'x'] }).ok).toBe(false);
    expect(parseHealthcheck({ test: ['CMD-SHELL'] }).ok).toBe(false);
    expect(parseHealthcheck({ test: ['CMD-SHELL', 'a', 'b'] }).ok).toBe(false);
    expect(parseHealthcheck({ test: ['CMD'] }).ok).toBe(false);
    expect(parseHealthcheck({ test: ['NONE', 'x'] }).ok).toBe(false);
    expect(parseHealthcheck({}).ok).toBe(false);
  });

  it('holds the timings to whole seconds in range', () => {
    expect(parseHealthcheck({ test: ['CMD', 'x'], intervalSec: 0 }).ok).toBe(false);
    expect(parseHealthcheck({ test: ['CMD', 'x'], timeoutSec: 1.5 }).ok).toBe(false);
    expect(parseHealthcheck({ test: ['CMD', 'x'], retries: 101 }).ok).toBe(false);
    expect(parseHealthcheck({ test: ['CMD', 'x'], startPeriodSec: 0 })).toEqual({ ok: true, value: { test: ['CMD', 'x'], startPeriodSec: 0 } });
  });

  it('counts a NONE healthcheck as none', () => {
    expect(hasHealthcheck({ healthcheck: { test: ['NONE'] } })).toBe(false);
    expect(hasHealthcheck({ healthcheck: { test: ['CMD', 'x'] } })).toBe(true);
    expect(hasHealthcheck(null)).toBe(false);
  });
});

describe('group names', () => {
  it('takes a DNS label as a service name', () => {
    for (const ok of ['db', 'web-1', 'a', 'x'.repeat(63)]) expect(isServiceName(ok)).toBe(true);
    for (const bad of ['', 'Web', '-db', 'db-', 'my_db', 'a.b', 'x'.repeat(64), 5]) expect(isServiceName(bad)).toBe(false);
  });

  it('names one network per group, from an id that is safe in it', () => {
    expect(groupNetworkFor('3f2a')).toBe('nexusinfra-grp-3f2a');
    expect(isGroupId('0b1c2d3e-aaaa-4bbb-8ccc-1234567890ab')).toBe(true);
    expect(isGroupId('../x')).toBe(false);
    expect(isGroupId('')).toBe(false);
  });
});
