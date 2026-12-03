import { describe, it, expect } from 'vitest';
import { activityVerb, lastChangeAt, recentActivity } from './activity';
import type { DeploymentView } from './api';

const dep = (over: Partial<DeploymentView>): DeploymentView => ({
  id: 'd',
  name: 'srv',
  dockerImage: 'nginx',
  type: 'app',
  nodeId: 'n',
  containerId: null,
  status: 'stopped',
  startedAt: null,
  stoppedAt: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  ...over,
});

describe('activityVerb', () => {
  it('words each status as an event, never "is crashed"', () => {
    expect(activityVerb('running')).toBe('is running');
    expect(activityVerb('stopped')).toBe('has stopped');
    expect(activityVerb('crashed')).toBe('has crashed');
    expect(activityVerb('failed')).toBe('has failed');
    expect(activityVerb('pending')).toBe('is starting');
  });
});

describe('lastChangeAt', () => {
  it('is the crash time, not the creation time', () => {
    expect(
      lastChangeAt({ createdAt: '2026-11-20T00:00:00.000Z', startedAt: '2026-11-20T00:01:00.000Z', stoppedAt: '2026-12-03T07:59:00.000Z' }),
    ).toBe('2026-12-03T07:59:00.000Z');
  });

  it('is the start time for a server started again after a stop', () => {
    expect(
      lastChangeAt({ createdAt: '2026-11-20T00:00:00.000Z', startedAt: '2026-12-02T00:00:00.000Z', stoppedAt: '2026-12-01T00:00:00.000Z' }),
    ).toBe('2026-12-02T00:00:00.000Z');
  });

  it('falls back to the creation time, and ignores what is not a date', () => {
    expect(lastChangeAt({ createdAt: '2026-11-20T00:00:00.000Z', startedAt: '', stoppedAt: 'nonsense' })).toBe('2026-11-20T00:00:00.000Z');
    expect(lastChangeAt({ createdAt: '', startedAt: null, stoppedAt: null })).toBeNull();
  });
});

describe('recentActivity', () => {
  it('lists the most recently changed servers first, however old they are', () => {
    const items = recentActivity([
      dep({ id: 'new', name: 'new', status: 'running', createdAt: '2026-12-02T00:00:00.000Z', startedAt: '2026-12-02T00:00:05.000Z' }),
      dep({ id: 'old', name: 'old', status: 'crashed', createdAt: '2026-11-01T00:00:00.000Z', stoppedAt: '2026-12-03T00:00:00.000Z' }),
    ]);
    expect(items.map((i) => [i.name, i.verb, i.tone])).toEqual([
      ['old', 'has crashed', 'danger'],
      ['new', 'is running', 'success'],
    ]);
    expect(items[0].at).toBe('2026-12-03T00:00:00.000Z');
  });

  it('keeps to the limit and puts undated servers last', () => {
    const items = recentActivity(
      [
        dep({ id: 'a', createdAt: '' }),
        dep({ id: 'b', createdAt: '2026-12-01T00:00:00.000Z' }),
        dep({ id: 'c', createdAt: '2026-12-02T00:00:00.000Z' }),
      ],
      2,
    );
    expect(items.map((i) => i.id)).toEqual(['c', 'b']);
  });
});
