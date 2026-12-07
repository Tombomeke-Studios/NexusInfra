import { describe, it, expect, beforeEach } from 'vitest';
import { buildEnvelope, type NexusInfraEvent } from 'shared';
import { InMemoryRepository } from './repository.js';
import { createLifecycle } from './lifecycle.js';

async function seedDeployment(repo: InMemoryRepository) {
  const config = await repo.createServerConfig({ userId: 'u', name: 'svc', dockerImage: 'nginx' });
  return repo.createDeployment(config.id, 'node-local');
}

function report(event: NexusInfraEvent) {
  return buildEnvelope('node-agent:node-local', event);
}

describe('createLifecycle', () => {
  let repo: InMemoryRepository;
  let lifecycle: ReturnType<typeof createLifecycle>;

  beforeEach(() => {
    repo = new InMemoryRepository();
    lifecycle = createLifecycle(repo);
  });

  it("records what the healthcheck says of the server's current container only, and forgets it when the container goes (container groups)", async () => {
    const d = await seedDeployment(repo);
    await lifecycle.handleReport(report({ type: 'server.started', payload: { deploymentId: d.id, containerId: 'c1', nodeId: 'node-local' } }));
    await lifecycle.handleReport(report({ type: 'server.health', payload: { deploymentId: d.id, containerId: 'c1', health: 'healthy' } }));
    expect((await repo.getDeployment(d.id))?.health).toBe('healthy');

    // About an older container: history, not news.
    await lifecycle.handleReport(report({ type: 'server.health', payload: { deploymentId: d.id, containerId: 'c0', health: 'unhealthy' } }));
    expect((await repo.getDeployment(d.id))?.health).toBe('healthy');

    await lifecycle.handleReport(report({ type: 'server.health', payload: { deploymentId: d.id, containerId: 'c1', health: 'unhealthy' } }));
    const detail = await repo.getDeployment(d.id);
    expect(detail?.health).toBe('unhealthy');
    expect(detail?.events.at(-1)).toMatchObject({ event: 'health', message: 'healthcheck: unhealthy' });

    // A new container has said nothing yet.
    await lifecycle.handleReport(report({ type: 'server.started', payload: { deploymentId: d.id, containerId: 'c2', nodeId: 'node-local' } }));
    expect((await repo.getDeployment(d.id))?.health).toBeNull();
    await lifecycle.handleReport(report({ type: 'server.health', payload: { deploymentId: d.id, containerId: 'c2', health: 'healthy' } }));
    await lifecycle.handleReport(report({ type: 'server.stopped', payload: { deploymentId: d.id, containerId: 'c2' } }));
    expect((await repo.getDeployment(d.id))?.health).toBeNull();
  });

  it('marks a deployment running on server.started', async () => {
    const d = await seedDeployment(repo);
    await lifecycle.handleReport(
      report({ type: 'server.started', payload: { deploymentId: d.id, containerId: 'abc123', nodeId: 'node-local' } })
    );

    const detail = await repo.getDeployment(d.id);
    expect(detail?.status).toBe('running');
    expect(detail?.containerId).toBe('abc123');
    expect(detail?.startedAt).not.toBeNull();
    expect(detail?.events.some((e) => e.event === 'started')).toBe(true);
  });

  it('marks a deployment stopped on server.stopped', async () => {
    const d = await seedDeployment(repo);
    await lifecycle.handleReport(report({ type: 'server.stopped', payload: { deploymentId: d.id, containerId: 'abc123' } }));

    const detail = await repo.getDeployment(d.id);
    expect(detail?.status).toBe('stopped');
    expect(detail?.stoppedAt).not.toBeNull();
  });

  // #380: suspended until it is next started — the stop billing caused keeps it, a start clears it.
  it('keeps a billing suspension through the stop, and clears it when the server starts again', async () => {
    const d = await seedDeployment(repo);
    await repo.updateDeploymentStatus(d.id, { status: 'running', containerId: 'abc123', suspendedAt: '2026-10-15T00:00:00.000Z', suspendedReason: 'credit exhausted' });

    await lifecycle.handleReport(report({ type: 'server.stopped', payload: { deploymentId: d.id, containerId: 'abc123' } }));
    expect(await repo.getDeployment(d.id)).toMatchObject({ status: 'stopped', suspendedReason: 'credit exhausted' });

    await lifecycle.handleReport(report({ type: 'server.started', payload: { deploymentId: d.id, containerId: 'def456', nodeId: 'node-local' } }));
    expect(await repo.getDeployment(d.id)).toMatchObject({ status: 'running', suspendedAt: null, suspendedReason: null });
  });

  it('forgets the container on server.stopped — the agent removed it (#321)', async () => {
    const d = await seedDeployment(repo);
    await repo.updateDeploymentStatus(d.id, { status: 'running', containerId: 'abc123' });
    await lifecycle.handleReport(report({ type: 'server.stopped', payload: { deploymentId: d.id, containerId: 'abc123' } }));

    expect((await repo.getDeployment(d.id))?.containerId).toBeNull();
  });

  it('ignores a late stop report for a container the server has since replaced (#321)', async () => {
    // Stop c1, start again as c2, and only then does c1's report arrive — an
    // outbox replay (#167) does exactly this. It must not stop c2 on paper.
    const d = await seedDeployment(repo);
    await repo.updateDeploymentStatus(d.id, { status: 'running', containerId: 'c2' });
    await lifecycle.handleReport(report({ type: 'server.stopped', payload: { deploymentId: d.id, containerId: 'c1' } }));

    const detail = await repo.getDeployment(d.id);
    expect(detail?.status).toBe('running');
    expect(detail?.containerId).toBe('c2');
    expect(detail?.events.some((e) => e.event === 'stopped')).toBe(false);
  });

  it('marks a deployment crashed on server.crashed and records the reason', async () => {
    const d = await seedDeployment(repo);
    await lifecycle.handleReport(
      report({ type: 'server.crashed', payload: { deploymentId: d.id, containerId: '', reason: 'image pull failed' } })
    );

    const detail = await repo.getDeployment(d.id);
    expect(detail?.status).toBe('crashed');
    expect(detail?.events.find((e) => e.event === 'crashed')?.message).toBe('image pull failed');
  });

  it('ignores reports for unknown deployments', async () => {
    await lifecycle.handleReport(report({ type: 'server.started', payload: { deploymentId: 'ghost', containerId: 'x', nodeId: 'n' } }));
    expect(await repo.listDeployments()).toHaveLength(0);
  });

  it('records a pulled image, and whether the container was replaced (#239)', async () => {
    const d = await seedDeployment(repo);
    await lifecycle.handleReport(report({ type: 'server.image-updated', payload: { deploymentId: d.id, image: 'nginx', digest: 'sha256:0123456789abcdef0123', recreated: true } }));
    const entry = (await repo.getDeployment(d.id))?.events.find((e) => e.event === 'image-updated');
    expect(entry?.message).toContain('pulled nginx (sha256:0123456789ab');
    expect(entry?.message).toContain('recreated');
  });

  it('records a failed update as leaving the server alone (#239)', async () => {
    const d = await seedDeployment(repo);
    await repo.updateDeploymentStatus(d.id, { status: 'running', containerId: 'c1' });
    await lifecycle.handleReport(report({ type: 'server.update-failed', payload: { deploymentId: d.id, image: 'nginx:nope', reason: 'manifest unknown' } }));
    const detail = await repo.getDeployment(d.id);
    expect(detail?.status).toBe('running');
    expect(detail?.events.find((e) => e.event === 'update-failed')?.message).toContain('manifest unknown');
  });

  it('matches a report that names only the container (#332)', async () => {
    const d = await seedDeployment(repo);
    await repo.updateDeploymentStatus(d.id, { status: 'running', containerId: 'old-c' });
    await lifecycle.handleReport(report({ type: 'server.crashed', payload: { deploymentId: '', containerId: 'old-c', reason: 'exited with code 1' } }));
    expect((await repo.getDeployment(d.id))?.status).toBe('crashed');
  });

  it('ignores a crash of a container the server has since replaced (#332)', async () => {
    const d = await seedDeployment(repo);
    await repo.updateDeploymentStatus(d.id, { status: 'running', containerId: 'new-c' });
    await lifecycle.handleReport(report({ type: 'server.crashed', payload: { deploymentId: d.id, containerId: 'old-c', reason: 'exited with code 137' } }));
    expect((await repo.getDeployment(d.id))?.status).toBe('running');
  });

  it('tells the notifier about a crash, and a notifier failure does not fail the report (#236)', async () => {
    const d = await seedDeployment(repo);
    const told: string[] = [];
    const withHook = createLifecycle(repo, {
      onCrashed: (id, reason) => {
        told.push(`${id}:${reason}`);
        throw new Error('smtp down');
      },
    });
    await withHook.handleReport(report({ type: 'server.crashed', payload: { deploymentId: d.id, containerId: '', reason: 'exited with code 1' } }));
    expect(told).toEqual([`${d.id}:exited with code 1`]);
    expect((await repo.getDeployment(d.id))?.status).toBe('crashed');
  });
});
