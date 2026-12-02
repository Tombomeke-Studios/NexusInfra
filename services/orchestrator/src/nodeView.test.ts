import { describe, expect, it } from 'vitest';
import { memberNodeView, seesFullNodes } from './nodeView.js';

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

describe('seesFullNodes', () => {
  it('is true for a platform owner or admin signed in with a password', () => {
    expect(seesFullNodes({ id: 'a', platformRole: 'owner' })).toBe(true);
    expect(seesFullNodes({ id: 'a', platformRole: 'admin' })).toBe(true);
  });

  it('is false for everyone else', () => {
    expect(seesFullNodes({ id: 'a', platformRole: 'user' })).toBe(false);
  });

  it("follows an API token's admin scope, as the admin routes do", () => {
    expect(seesFullNodes({ id: 'a', platformRole: 'admin', tokenId: 't', scopes: ['admin'] })).toBe(true);
    expect(seesFullNodes({ id: 'a', platformRole: 'admin', tokenId: 't', scopes: ['write'] })).toBe(false);
    expect(seesFullNodes({ id: 'a', platformRole: 'user', tokenId: 't', scopes: ['admin'] })).toBe(false);
  });
});
