import { describe, it, expect, beforeEach } from 'vitest';
import { buildEnvelope } from 'shared';
import { InMemoryRepository } from './repository.js';
import { createNodeRegistry, nodeHealth } from './nodeRegistry.js';
import { LiveNodes, PERSIST_EVERY_MS, shouldPersist, withLiveNodes } from './liveNodes.js';

// Heartbeats used to upsert the node row every second (~3 GB/day of database
// writes on one node). These pin the replacement: beats live in memory, readers
// still see them, and the row is written only when it matters.

const T0 = Date.parse('2026-11-30T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

function beat(nodeId: string, at: number, extra: Record<string, unknown> = {}) {
  const { resources, ...rest } = extra as { resources?: Record<string, unknown> };
  return buildEnvelope(`node-agent:${nodeId}`, {
    type: 'heartbeat.node',
    payload: { nodeId, status: 'healthy', timestamp: iso(at), resources, ...rest } as never,
  });
}

describe('shouldPersist', () => {
  const last = { at: T0, agentUrl: 'http://a:4000', cpuCores: 4, ramTotalMb: 8192, diskTotalGb: 100 };

  it('writes a node not written yet', () => {
    expect(shouldPersist(undefined, { lastHeartbeat: iso(T0) }, T0)).toBe(true);
  });

  it('skips a plain beat inside the minute', () => {
    expect(shouldPersist(last, { lastHeartbeat: iso(T0 + 5000), cpuPercent: 80, ramUsedMb: 4000 }, T0 + 5000)).toBe(false);
  });

  it('writes once the minute has passed', () => {
    expect(shouldPersist(last, { lastHeartbeat: '' }, T0 + PERSIST_EVERY_MS)).toBe(true);
  });

  it('writes at once when the agent address, connection or capacity changes', () => {
    const at = T0 + 1000;
    expect(shouldPersist(last, { lastHeartbeat: '', agentUrl: 'http://b:4000' }, at)).toBe(true);
    expect(shouldPersist(last, { lastHeartbeat: '', connection: 'outbound' }, at)).toBe(true);
    expect(shouldPersist(last, { lastHeartbeat: '', cpuCores: 8 }, at)).toBe(true);
    expect(shouldPersist(last, { lastHeartbeat: '', ramTotalMb: 16384 }, at)).toBe(true);
    expect(shouldPersist(last, { lastHeartbeat: '', diskTotalGb: 200 }, at)).toBe(true);
  });

  it('does not count an unchanged or omitted value as a change', () => {
    const at = T0 + 1000;
    expect(shouldPersist(last, { lastHeartbeat: '', agentUrl: 'http://a:4000', cpuCores: 4 }, at)).toBe(false);
    expect(shouldPersist(last, { lastHeartbeat: '' }, at)).toBe(false);
  });
});

describe('node heartbeats through the live store', () => {
  let store: InMemoryRepository;
  let writes: number;
  let clock: number;
  let live: LiveNodes;
  let repo: InMemoryRepository;
  let registry: ReturnType<typeof createNodeRegistry>;

  beforeEach(() => {
    store = new InMemoryRepository();
    writes = 0;
    const upsert = store.upsertNode.bind(store);
    store.upsertNode = async (input) => {
      writes++;
      return upsert(input);
    };
    clock = T0;
    live = new LiveNodes();
    repo = withLiveNodes(store, live);
    registry = createNodeRegistry(repo, live, () => clock);
  });

  async function beatAt(ms: number, extra?: Record<string, unknown>) {
    clock = ms;
    await registry.handleHeartbeat(beat('n1', ms, extra));
  }

  it('writes the row once a minute while a node beats every second', async () => {
    for (let s = 0; s < 120; s++) await beatAt(T0 + s * 1000, { resources: { cpuPercent: s % 100 } });
    // First sight, then at 60 s — not 120 writes.
    expect(writes).toBe(2);
  });

  it('shows readers the latest beat even when it was not written', async () => {
    await beatAt(T0, { resources: { cpuPercent: 10, ramUsedMb: 1000 } });
    await beatAt(T0 + 7000, { resources: { cpuPercent: 55, ramUsedMb: 2000 } });

    const [node] = await repo.listNodes();
    expect(node.lastHeartbeat).toBe(iso(T0 + 7000));
    expect(node.cpuPercent).toBe(55);
    expect(node.ramUsedMb).toBe(2000);
    // The stored row is still the first beat.
    expect((await store.listNodes())[0].cpuPercent).toBe(10);
  });

  it('stays healthy between writes and goes offline when the beats stop', async () => {
    await beatAt(T0);
    await beatAt(T0 + 30_000);
    const [node] = await repo.listNodes();
    expect(nodeHealth(node, new Date(T0 + 31_000))).toBe('healthy');
    expect(nodeHealth(node, new Date(T0 + 41_000))).toBe('offline');
  });

  it('writes at once when the capacity changes', async () => {
    await beatAt(T0, { resources: { ramTotalMb: 8192 } });
    await beatAt(T0 + 1000, { resources: { ramTotalMb: 16384 } });
    expect(writes).toBe(2);
    expect((await store.listNodes())[0].ramTotalMb).toBe(16384);
  });

  it('writes the latest known figures on the minute, even from a liveness-only beat', async () => {
    await beatAt(T0, { resources: { cpuPercent: 10 } });
    await beatAt(T0 + 5000, { resources: { cpuPercent: 70 } });
    await beatAt(T0 + PERSIST_EVERY_MS);
    const [row] = await store.listNodes();
    expect(row.cpuPercent).toBe(70);
    expect(row.lastHeartbeat).toBe(iso(T0 + PERSIST_EVERY_MS));
  });

  it('forgets a deregistered node, so it is not shown and its next beat is written', async () => {
    await beatAt(T0);
    await repo.deleteNode('n1');
    expect(await repo.listNodes()).toEqual([]);

    await beatAt(T0 + 2000);
    expect(writes).toBe(2);
    expect(await repo.listNodes()).toHaveLength(1);
  });

  it('shows the live heartbeat on the record an edit returns', async () => {
    await beatAt(T0);
    await beatAt(T0 + 4000);
    const edited = await repo.registerNode({ id: 'n1', name: 'Renamed' });
    expect(edited.name).toBe('Renamed');
    expect(edited.lastHeartbeat).toBe(iso(T0 + 4000));
  });

  it('keeps a newer stored heartbeat over an older live one', async () => {
    await beatAt(T0);
    await store.upsertNode({ id: 'n1', lastHeartbeat: iso(T0 + 9000) });
    expect((await repo.listNodes())[0].lastHeartbeat).toBe(iso(T0 + 9000));
  });

  it('shows the GPUs of the latest beat that carried resources, without writing them', async () => {
    const gpu = { index: 0, name: 'NVIDIA GeForce GTX 1050', utilPercent: 7, memUsedMb: 379, memTotalMb: 2048, temperatureC: 38 };
    await beatAt(T0, { resources: { cpuPercent: 10, gpus: [gpu] } });
    await beatAt(T0 + 1000); // liveness only: says nothing about GPUs
    expect((await repo.listNodes())[0].gpus).toEqual([gpu]);
    expect((await store.listNodes())[0].gpus).toBeUndefined();
    expect(writes).toBe(1);

    await beatAt(T0 + 5000, { resources: { cpuPercent: 10 } }); // resources without GPUs: none now
    expect((await repo.listNodes())[0].gpus).toBeUndefined();
  });

  it('shows only checked GPUs', async () => {
    await beatAt(T0, { resources: { cpuPercent: 1, gpus: [{ index: 0, name: '\u202eevil', utilPercent: 500, memUsedMb: -1 }, 'junk'] } });
    expect((await repo.listNodes())[0].gpus).toEqual([{ index: 0, name: 'evil' }]);
  });

  it('forgets a deregistered node’s GPUs', async () => {
    await beatAt(T0, { resources: { cpuPercent: 1, gpus: [{ index: 0, name: 'NVIDIA GeForce GTX 1050', utilPercent: 7, memUsedMb: 379, memTotalMb: 2048, temperatureC: 38 }] } });
    await repo.deleteNode('n1');
    await beatAt(T0 + 2000);
    expect((await repo.listNodes())[0].gpus).toBeUndefined();
  });

  it('passes every other repository method straight through', async () => {
    // Methods keep their `this` (InMemoryRepository reads its own maps).
    expect(await repo.listDeployments()).toEqual([]);
    expect(await repo.getNodeLinkTokenHash('nope')).toBeNull();
  });
});
