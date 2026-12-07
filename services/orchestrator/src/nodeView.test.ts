import { afterEach, describe, expect, it } from 'vitest';
import { memberNodeView, nodeSightOf, nodeViewFor } from './nodeView.js';
import { BUILT_IN_ROLE_TABLE, roleTable, setActiveRoleTable } from './platform.js';

// What `GET /nodes` shows to whom. Every signed-in account used to get each
// node's full record — internal address, agent URL and how it is reached — so a
// hosted customer could map the fleet behind the panel.

const FULL = {
  id: 'node-1',
  name: 'Home server',
  location: 'attic',
  ipAddress: '192.168.0.229',
  agentUrl: 'http://192.168.0.229:9100',
  connection: 'outbound',
  linked: true,
  proxyRole: 'entry',
  proxyAddress: '192.168.0.229',
  proxyLanRanges: ['192.168.0.0/16'],
  lastHeartbeat: '2026-12-01T09:00:00.000Z',
  cpuPercent: 12,
  cpuCores: 4,
  ramUsedMb: 2048,
  ramTotalMb: 8192,
  diskUsedGb: 40,
  diskTotalGb: 200,
  gpus: [{ index: 0, name: 'NVIDIA GeForce GTX 1050', utilPercent: 7, memUsedMb: 379, memTotalMb: 2048, temperatureC: 38 }],
  maintenance: false,
  portRangeStart: 25565,
  portRangeEnd: 25600,
  health: 'healthy',
  capacity: { ramTotalMb: 8192, ramCommittedMb: 4096, ramAvailableMb: 4096 },
};

describe('memberNodeView', () => {
  it('leaves out how the node is reached', () => {
    const view = memberNodeView(FULL);
    for (const field of ['ipAddress', 'agentUrl', 'connection', 'linked']) expect(view).not.toHaveProperty(field);
  });

  it('keeps what placing and sizing a server needs', () => {
    expect(memberNodeView(FULL)).toEqual({
      id: 'node-1',
      name: 'Home server',
      location: 'attic',
      lastHeartbeat: '2026-12-01T09:00:00.000Z',
      cpuPercent: 12,
      cpuCores: 4,
      ramUsedMb: 2048,
      ramTotalMb: 8192,
      diskUsedGb: 40,
      diskTotalGb: 200,
      gpus: FULL.gpus,
      maintenance: false,
      portRangeStart: 25565,
      portRangeEnd: 25600,
      health: 'healthy',
      capacity: FULL.capacity,
    });
  });

  it('drops a field it does not know, so a new one stays hidden until someone allows it', () => {
    expect(memberNodeView({ ...FULL, someFutureSecret: 'x' })).not.toHaveProperty('someFutureSecret');
  });
});

describe('nodeViewFor', () => {
  const NETWORK = { ipAddress: FULL.ipAddress, agentUrl: FULL.agentUrl, connection: 'outbound', linked: true, proxyRole: 'entry', proxyAddress: '192.168.0.229', proxyLanRanges: ['192.168.0.0/16'] };

  it('is the member view exactly without nodes.network', () => {
    expect(nodeViewFor(FULL, { view: false, stats: false, network: false })).toEqual(memberNodeView(FULL));
    expect(nodeViewFor(FULL, { view: true, stats: true, network: false })).toEqual(memberNodeView(FULL));
  });

  it('adds where the node is with nodes.network', () => {
    expect(nodeViewFor(FULL, { view: true, stats: false, network: true })).toEqual({ ...memberNodeView(FULL), ...NETWORK });
  });

  it('still drops a field nobody has allowed', () => {
    expect(nodeViewFor({ ...FULL, someFutureSecret: 'x' }, { view: true, stats: true, network: true })).not.toHaveProperty('someFutureSecret');
  });
});

describe('nodeSightOf', () => {
  afterEach(() => setActiveRoleTable(BUILT_IN_ROLE_TABLE));
  const ALL = { view: true, stats: true, network: true };
  const NONE = { view: false, stats: false, network: false };

  it('gives owner, admin and observer everything, a user nothing', () => {
    expect(nodeSightOf({ id: 'a', platformRole: 'owner' })).toEqual(ALL);
    expect(nodeSightOf({ id: 'a', platformRole: 'admin' })).toEqual(ALL);
    expect(nodeSightOf({ id: 'a', platformRole: 'observer' })).toEqual(ALL);
    expect(nodeSightOf({ id: 'a', platformRole: 'user' })).toEqual(NONE);
  });

  it('counts stats and network only on top of nodes.view', () => {
    setActiveRoleTable(
      roleTable([
        { slug: 'stats', name: 'Stats', permissions: ['nodes.view', 'nodes.stats'] },
        { slug: 'alone', name: 'Alone', permissions: ['nodes.stats', 'nodes.network'] },
      ])
    );
    expect(nodeSightOf({ id: 'a', platformRole: 'stats' })).toEqual({ view: true, stats: true, network: false });
    expect(nodeSightOf({ id: 'a', platformRole: 'alone' })).toEqual(NONE);
  });

  it("follows an API token's admin scope, as the admin routes do", () => {
    expect(nodeSightOf({ id: 'a', platformRole: 'admin', tokenId: 't', scopes: ['admin'] })).toEqual(ALL);
    expect(nodeSightOf({ id: 'a', platformRole: 'admin', tokenId: 't', scopes: ['write'] })).toEqual(NONE);
    expect(nodeSightOf({ id: 'a', platformRole: 'user', tokenId: 't', scopes: ['admin'] })).toEqual(NONE);
  });
});
