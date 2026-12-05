import { describe, it, expect } from 'vitest';
import { buildEnvelope } from 'shared';
import { InMemoryRepository } from './repository.js';
import { createHistoryRecorder } from './historyRecorder.js';

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();

function beat(nodeId: string, resources?: Record<string, unknown>) {
  return buildEnvelope(`node-agent:${nodeId}`, { type: 'heartbeat.node', payload: { nodeId, status: 'healthy', timestamp: iso(T0), resources: resources as never } });
}

async function setup() {
  const repo = new InMemoryRepository();
  await repo.upsertNode({ id: 'n1', lastHeartbeat: iso(T0) });
  await repo.upsertNode({ id: 'n2', lastHeartbeat: iso(T0) });
  const config = await repo.createServerConfig({ userId: 'u1', name: 'mc', dockerImage: 'img' } as never);
  const deployment = await repo.createDeployment(config.id, 'n1');
  let now = T0;
  const recorder = createHistoryRecorder(repo, () => now);
  return { repo, recorder, deployment, setNow: (t: number) => (now = t) };
}

describe('createHistoryRecorder', () => {
  it('writes one averaged row per node per minute, only for beats with resources', async () => {
    const { repo, recorder, setNow } = await setup();
    recorder.recordNodeBeat(beat('n1', { cpuPercent: 10, ramUsedMb: 100 }));
    recorder.recordNodeBeat(beat('n1')); // liveness only
    recorder.recordNodeBeat(beat('n1', { cpuPercent: 30, ramUsedMb: 300 }));
    setNow(T0 + MIN);
    expect(await recorder.flushNodes()).toBe(1);
    const rows = await repo.listNodeSamples('n1', iso(T0));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cpuPercent: 20, ramUsedMb: 200 });
  });

  it('stores the GPUs summed up: average utilisation, memory added over the cards', async () => {
    const { repo, recorder, setNow } = await setup();
    const gpus = [
      { index: 0, name: 'A', utilPercent: 20, memUsedMb: 500, memTotalMb: 2048 },
      { index: 1, name: 'B', utilPercent: 60, memUsedMb: 1500, memTotalMb: 8192 },
    ];
    recorder.recordNodeBeat(beat('n1', { cpuPercent: 10, ramUsedMb: 100, gpus }));
    setNow(T0 + MIN);
    await recorder.flushNodes();
    expect((await repo.listNodeSamples('n1', iso(T0)))[0]).toMatchObject({ gpuPercent: 40, gpuMemUsedMb: 2000, gpuMemTotalMb: 10240 });
  });

  it('stores no GPU figures for a node without a GPU, or with a malformed list', async () => {
    const { repo, recorder, setNow } = await setup();
    recorder.recordNodeBeat(beat('n1', { cpuPercent: 10, ramUsedMb: 100, gpus: [{ index: 'x', name: 5, utilPercent: 1e9 }] }));
    recorder.recordNodeBeat(beat('n2', { cpuPercent: 10, ramUsedMb: 100 }));
    setNow(T0 + MIN);
    await recorder.flushNodes();
    for (const id of ['n1', 'n2']) {
      expect((await repo.listNodeSamples(id, iso(T0)))[0]).toMatchObject({ gpuPercent: null, gpuMemUsedMb: null, gpuMemTotalMb: null });
    }
  });

  it('does not write history for a node deregistered during the minute', async () => {
    const { repo, recorder, setNow } = await setup();
    recorder.recordNodeBeat(beat('n2', { cpuPercent: 10, ramUsedMb: 100 }));
    await repo.deleteNode('n2');
    setNow(T0 + MIN);
    expect(await recorder.flushNodes()).toBe(0);
  });

  it('stores a node’s server summary only for its own servers', async () => {
    const { repo, recorder, deployment, setNow } = await setup();
    setNow(T0 + MIN);
    const row = { deploymentId: deployment.id, cpuPercent: 50, cpuCores: 2, memUsedMb: 1, memLimitMb: 2, rxKb: 0, txKb: 0 };
    const from = (nodeId: string) => buildEnvelope(`node-agent:${nodeId}`, { type: 'stats.servers', payload: { nodeId, minute: iso(T0), servers: [row] } });
    expect(await recorder.recordServerStats(from('n2'))).toBe(0);
    expect(await recorder.recordServerStats(from('n1'))).toBe(1);
    expect(await repo.listServerSamples(deployment.id, iso(T0))).toHaveLength(1);
  });

  it('sweeps samples older than seven days', async () => {
    const { repo, recorder, setNow } = await setup();
    const old = { nodeId: 'n1', cpuPercent: 1, cpuCores: null, ramUsedMb: 1, ramTotalMb: null, diskUsedGb: null, diskTotalGb: null, gpuPercent: null, gpuMemUsedMb: null, gpuMemTotalMb: null };
    await repo.addNodeSamples([{ ...old, at: iso(T0) }, { ...old, at: iso(T0 + 2 * 24 * 60 * MIN) }]);
    setNow(T0 + 8 * 24 * 60 * MIN);
    expect(await recorder.sweep()).toBe(1);
    expect(await repo.listNodeSamples('n1', iso(T0))).toHaveLength(1);
  });

  it('deleting a server or node deletes its history', async () => {
    const { repo, deployment } = await setup();
    await repo.addServerSamples([{ deploymentId: deployment.id, at: iso(T0), cpuPercent: 1, cpuCores: 1, memUsedMb: 1, memLimitMb: 1, rxKb: 0, txKb: 0 }]);
    await repo.addNodeSamples([{ nodeId: 'n1', at: iso(T0), cpuPercent: 1, cpuCores: null, ramUsedMb: 1, ramTotalMb: null, diskUsedGb: null, diskTotalGb: null, gpuPercent: null, gpuMemUsedMb: null, gpuMemTotalMb: null }]);
    await repo.deleteDeployment(deployment.id);
    await repo.deleteNode('n1');
    expect(await repo.listServerSamples(deployment.id, iso(0))).toEqual([]);
    expect(await repo.listNodeSamples('n1', iso(0))).toEqual([]);
  });
});
