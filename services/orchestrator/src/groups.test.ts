import { describe, it, expect } from 'vitest';
import { groupStatus, isReady, parseGroupName, parseServiceName, parseStartAfter, readinessFor, startAfterProblem, startOrder } from './groups.js';

const member = (id: string, serviceName: string, startAfter: Array<{ service: string; condition: 'started' | 'healthy' }> = [], run = {}) => ({ id, serviceName, startAfter, run });

describe('group names and service names', () => {
  it('takes a plain name and refuses control characters', () => {
    expect(parseGroupName('  Fluxer stack ')).toEqual({ name: 'Fluxer stack' });
    expect(parseGroupName('')).toHaveProperty('error');
    expect(parseGroupName('a‮b')).toHaveProperty('error');
    expect(parseGroupName('x'.repeat(65))).toHaveProperty('error');
  });

  it('takes a hostname as a service name', () => {
    expect(parseServiceName(' db ')).toEqual({ serviceName: 'db' });
    expect(parseServiceName('My_DB')).toHaveProperty('error');
  });

  it('reads a start order from names or entries, once each', () => {
    expect(parseStartAfter(undefined)).toEqual({ startAfter: [] });
    expect(parseStartAfter(['db', { service: 'cache', condition: 'healthy' }, 'db'])).toEqual({
      startAfter: [
        { service: 'db', condition: 'started' },
        { service: 'cache', condition: 'healthy' },
      ],
    });
    expect(parseStartAfter('db')).toHaveProperty('error');
    expect(parseStartAfter([{ service: 'db', condition: 'ready' }])).toHaveProperty('error');
    expect(parseStartAfter(['Not a name'])).toHaveProperty('error');
  });
});

describe('startOrder', () => {
  it('starts every member after the ones it waits for, the rest by name', () => {
    const members = [member('w', 'web', [{ service: 'api', condition: 'started' }]), member('a', 'api', [{ service: 'db', condition: 'healthy' }]), member('d', 'db'), member('c', 'cache')];
    expect(startOrder(members)).toEqual({ ok: true, order: ['c', 'd', 'a', 'w'] });
  });

  it('ignores a wait for a member that is no longer there', () => {
    expect(startOrder([member('w', 'web', [{ service: 'gone', condition: 'started' }])])).toEqual({ ok: true, order: ['w'] });
  });

  it('names a cycle instead of starting it', () => {
    const members = [member('a', 'a', [{ service: 'b', condition: 'started' }]), member('b', 'b', [{ service: 'a', condition: 'started' }]), member('c', 'c')];
    expect(startOrder(members)).toEqual({ ok: false, cycle: ['a', 'b'] });
  });
});

describe('startAfterProblem', () => {
  const others = [member('d', 'db', [], { healthcheck: { test: ['CMD', 'pg_isready'] } }), member('c', 'cache')];

  it('takes waits for members that exist', () => {
    expect(startAfterProblem({ id: 'w', serviceName: 'web' }, [{ service: 'db', condition: 'healthy' }, { service: 'cache', condition: 'started' }], others)).toBeNull();
  });

  it('refuses itself, an unknown name, health without a healthcheck, and a cycle', () => {
    expect(startAfterProblem({ id: 'w', serviceName: 'web' }, [{ service: 'web', condition: 'started' }], others)).toMatch(/itself/);
    expect(startAfterProblem({ id: 'w', serviceName: 'web' }, [{ service: 'api', condition: 'started' }], others)).toMatch(/no member/);
    expect(startAfterProblem({ id: 'w', serviceName: 'web' }, [{ service: 'cache', condition: 'healthy' }], others)).toMatch(/no healthcheck/);
    const waiting = [...others, member('w', 'web', [{ service: 'cache', condition: 'started' }])];
    expect(startAfterProblem({ id: 'c', serviceName: 'cache' }, [{ service: 'web', condition: 'started' }], waiting)).toMatch(/cycle: cache, web/);
  });
});

describe('group state', () => {
  it('is running, partial or stopped by its members', () => {
    expect(groupStatus([])).toBe('empty');
    expect(groupStatus([{ status: 'running' }, { status: 'running' }])).toBe('running');
    expect(groupStatus([{ status: 'running' }, { status: 'crashed' }])).toBe('partial');
    expect(groupStatus([{ status: 'pending' }, { status: 'running' }])).toBe('partial');
    expect(groupStatus([{ status: 'stopped' }, { status: 'failed' }])).toBe('stopped');
  });

  it('waits for health only where some member asks for it', () => {
    const members = [member('d', 'db'), member('w', 'web', [{ service: 'db', condition: 'healthy' }])];
    expect(readinessFor(members[0], members)).toBe('healthy');
    expect(readinessFor(members[1], members)).toBe('started');
    expect(isReady({ status: 'running', health: null }, 'started')).toBe(true);
    expect(isReady({ status: 'running', health: 'starting' }, 'healthy')).toBe(false);
    expect(isReady({ status: 'running', health: 'healthy' }, 'healthy')).toBe(true);
    expect(isReady({ status: 'pending', health: null }, 'started')).toBe(false);
  });
});
