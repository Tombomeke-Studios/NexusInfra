import { describe, it, expect, beforeEach } from 'vitest';
import { buildEnvelope } from 'shared';
import { InMemoryRepository } from './repository.js';
import { createNodeRegistry, nodeHealth } from './nodeRegistry.js';
import { LiveNodes, withLiveNodes } from './liveNodes.js';
import type { NodeRecord } from './types.js';

function nodeHeartbeat(nodeId: string, timestamp: string, resources?: Record<string, number>) {
  return buildEnvelope(`node-agent:${nodeId}`, {
    type: 'heartbeat.node',
    payload: { nodeId, status: 'healthy', timestamp, resources } as never,
  });
}

describe('createNodeRegistry', () => {
  let repo: InMemoryRepository;
  let registry: ReturnType<typeof createNodeRegistry>;

  beforeEach(() => {
    // Read through the live overlay, as the orchestrator does.
    const live = new LiveNodes();
    repo = withLiveNodes(new InMemoryRepository(), live);
    registry = createNodeRegistry(repo, live);
  });

  // The panel showed a vCPU count derived from RAM because nothing measured cores
  // (#261). The agent reports the real number; a node that has not said stays null.
  it('records the reported CPU core count', async () => {
    await registry.handleHeartbeat(
      nodeHeartbeat('node-local', '2026-07-21T00:00:00.000Z', { cpuPercent: 10, ramTotalMb: 16384, cpuCores: 4 })
    );
    expect((await repo.listNodes())[0].cpuCores).toBe(4);
  });

  it('leaves the core count unknown when the agent does not report it', async () => {
    await registry.handleHeartbeat(nodeHeartbeat('node-local', '2026-07-21T00:00:00.000Z', { cpuPercent: 10 }));
    expect((await repo.listNodes())[0].cpuCores).toBeNull();
  });

  it('keeps a known core count across beats that omit it', async () => {
    await registry.handleHeartbeat(nodeHeartbeat('n1', '2026-07-21T00:00:00.000Z', { cpuCores: 8 }));
    await registry.handleHeartbeat(nodeHeartbeat('n1', '2026-07-21T00:00:01.000Z', { cpuPercent: 20 }));
    expect((await repo.listNodes())[0].cpuCores).toBe(8);
  });

  it('registers a node from a heartbeat carrying resources', async () => {
    await registry.handleHeartbeat(
      nodeHeartbeat('node-local', '2026-07-21T00:00:00.000Z', {
        cpuPercent: 30,
        ramUsedMb: 2048,
        ramTotalMb: 8192,
        diskUsedGb: 40,
        diskTotalGb: 200,
      })
    );

    const nodes = await repo.listNodes();
    expect(nodes).toHaveLength(1);
    expect(nodes[0].id).toBe('node-local');
    expect(nodes[0].cpuPercent).toBe(30);
    expect(nodes[0].ramTotalMb).toBe(8192);
  });

  it('preserves prior resources on a liveness-only heartbeat', async () => {
    await registry.handleHeartbeat(
      nodeHeartbeat('node-local', '2026-07-21T00:00:00.000Z', { cpuPercent: 55, ramUsedMb: 1000, ramTotalMb: 4000 })
    );
    // Liveness-only pulse: no resources block.
    await registry.handleHeartbeat(nodeHeartbeat('node-local', '2026-07-21T00:00:01.000Z'));

    const [node] = await repo.listNodes();
    expect(node.lastHeartbeat).toBe('2026-07-21T00:00:01.000Z');
    expect(node.cpuPercent).toBe(55); // preserved
    expect(node.ramTotalMb).toBe(4000);
  });

  it('does not clobber a registered node name/location on heartbeat (#113)', async () => {
    await repo.registerNode({ id: 'node-local', name: 'Home box', location: 'home-server' });
    await registry.handleHeartbeat(nodeHeartbeat('node-local', '2026-07-21T00:00:00.000Z', { cpuPercent: 12 }));

    const [node] = await repo.listNodes();
    expect(node.name).toBe('Home box'); // not overwritten with the id
    expect(node.location).toBe('home-server');
    expect(node.cpuPercent).toBe(12);
  });

  it('records an agent that dials in as outbound, and never turns a node back (#416)', async () => {
    const beat = (nodeId: string, connection?: string) =>
      buildEnvelope(`node-agent:${nodeId}`, {
        type: 'heartbeat.node',
        payload: { nodeId, status: 'healthy', timestamp: '2026-11-05T00:00:00.000Z', ...(connection ? { connection } : {}) } as never,
      });
    await registry.handleHeartbeat(beat('nat'));
    expect((await repo.listNodes())[0].connection).toBe('direct');
    await registry.handleHeartbeat(beat('nat', 'outbound'));
    expect((await repo.listNodes())[0].connection).toBe('outbound');
    await registry.handleHeartbeat(beat('nat'));
    expect((await repo.listNodes())[0].connection).toBe('outbound');
  });

  it('ignores non-node-heartbeat events', async () => {
    const service = buildEnvelope('control-room', {
      type: 'heartbeat.service',
      payload: { name: 'control-room', status: 'healthy', timestamp: '2026-07-21T00:00:00.000Z' },
    });
    await registry.handleHeartbeat(service);
    expect(await repo.listNodes()).toHaveLength(0);
  });
});

describe('nodeHealth', () => {
  const base: NodeRecord = {
    id: 'n',
    name: 'n',
    location: null,
    ipAddress: null,
    lastHeartbeat: '2026-07-21T00:00:00.000Z',
    cpuPercent: null,
    ramUsedMb: null,
    ramTotalMb: null,
    diskUsedGb: null,
    diskTotalGb: null,
  };
  const t0 = new Date('2026-07-21T00:00:00.000Z').getTime();

  it('is healthy under 3s', () => {
    expect(nodeHealth(base, t0 + 1000)).toBe('healthy');
  });
  it('is degraded between 3s and 10s', () => {
    expect(nodeHealth(base, t0 + 4000)).toBe('degraded');
  });
  it('is offline at/after 10s', () => {
    expect(nodeHealth(base, t0 + 10000)).toBe('offline');
  });
});
