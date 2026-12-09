import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { addGroupMember, createGroup, deleteGroup, groupAction, listDeployments, removeGroupMember, setGroupOrder, updateGroupMember } from './api';

// The container-group calls: the paths and bodies the orchestrator expects.

describe('container group client', () => {
  const fetchMock = vi.fn();
  const ok = (body: unknown, status = 200) => ({ ok: true, status, statusText: 'OK', json: async () => body }) as Response;
  const call = (i = 0) => {
    const [url, options] = fetchMock.mock.calls[i] as [string, RequestInit];
    return { url, method: options.method ?? 'GET', body: options.body ? JSON.parse(String(options.body)) : undefined };
  };

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(ok({}));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('creates a group on a node', async () => {
    await createGroup({ name: 'Fluxer', nodeId: 'n1' });
    expect(call()).toMatchObject({ method: 'POST', body: { name: 'Fluxer', nodeId: 'n1' } });
    expect(call().url).toMatch(/\/groups$/);
  });

  it('adds, changes and removes members by deployment id', async () => {
    await addGroupMember('g1', { deploymentId: 'd1', serviceName: 'db' });
    await updateGroupMember('g1', 'd2', { startAfter: [{ service: 'db', condition: 'healthy' }] });
    await removeGroupMember('g1', 'd1');
    expect(call(0)).toMatchObject({ method: 'POST', body: { deploymentId: 'd1', serviceName: 'db' } });
    expect(call(0).url).toMatch(/\/groups\/g1\/members$/);
    expect(call(1)).toMatchObject({ method: 'PATCH', body: { startAfter: [{ service: 'db', condition: 'healthy' }] } });
    expect(call(1).url).toMatch(/\/groups\/g1\/members\/d2$/);
    expect(call(2)).toMatchObject({ method: 'DELETE' });
  });

  it('starts a group and deletes it with or without its servers', async () => {
    fetchMock.mockResolvedValueOnce(ok({ status: 'starting' }, 202)).mockResolvedValue(ok(undefined, 204));
    await groupAction('g1', 'start');
    await deleteGroup('g1', 'ungroup');
    expect(call(0).url).toMatch(/\/groups\/g1\/start$/);
    expect(call(1)).toMatchObject({ method: 'DELETE' });
    expect(call(1).url).toMatch(/\/groups\/g1\?servers=ungroup$/);
  });

  it('asks the server list for the servers outside groups', async () => {
    fetchMock.mockResolvedValue(ok({ items: [], total: 0, limit: 25, offset: 0 }));
    await listDeployments({ grouped: false });
    expect(call().url).toMatch(/grouped=false/);
  });

  it('saves the box order on the account', async () => {
    await setGroupOrder(['g2', 'unassigned']);
    expect(call()).toMatchObject({ method: 'PUT', body: { order: ['g2', 'unassigned'] } });
    expect(call().url).toMatch(/\/me\/group-order$/);
  });
});
