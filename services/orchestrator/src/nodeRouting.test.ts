import { describe, expect, it } from 'vitest';
import { buildEnvelope, type NexusInfraEvent } from 'shared';
import { believable, commandKeyFor } from './nodeRouting.js';
import { LiveNodes } from './liveNodes.js';
import type { Repository } from './types.js';

const envelope = (event: NexusInfraEvent) => buildEnvelope('t', event);
const stop = envelope({ type: 'server.stop', payload: { deploymentId: 'd1', nodeId: 'web-1', containerId: 'c1' } });
const beat = (routing?: { commands: boolean; reports: boolean }) => ({ lastHeartbeat: 't', routing: routing ?? { commands: false, reports: false } });

describe('commandKeyFor (#604)', () => {
  it('uses the node\'s own key once its agent listens there, and the old key for an older agent', async () => {
    const live = new LiveNodes();
    live.record('web-1', beat({ commands: true, reports: false }));
    expect(await commandKeyFor('infra.server.stop', stop, live)).toBe('infra.server.stop.web-1');
    live.record('web-1', beat());
    expect(await commandKeyFor('infra.server.stop', stop, live)).toBe('infra.server.stop');
  });

  it('waits for the first heartbeat after a restart, instead of using a key a narrowed agent cannot read', async () => {
    const live = new LiveNodes();
    let slept = 0;
    const key = await commandKeyFor('infra.server.stop', stop, live, async (ms) => {
      slept += ms;
      if (slept >= 500) live.record('web-1', beat({ commands: true, reports: true }));
    });
    expect(key).toBe('infra.server.stop.web-1');
    expect(slept).toBe(500);
  });

  it('gives up waiting for a node that says nothing', async () => {
    expect(await commandKeyFor('infra.server.stop', stop, new LiveNodes(), async () => undefined)).toBe('infra.server.stop');
  });

  it('leaves every other key alone', async () => {
    const created = envelope({ type: 'deployment.created', payload: { deploymentId: 'd1', userId: 'u' } });
    expect(await commandKeyFor('infra.deployment.created', created, new LiveNodes())).toBe('infra.deployment.created');
  });
});

describe('believable (#604)', () => {
  const servers = [{ id: 'd1', nodeId: 'web-1', containerId: 'c1' }, { id: 'd2', nodeId: null, containerId: null }];
  const repo = { getDeployment: async (id: string) => servers.find((s) => s.id === id) ?? null, listDeployments: async () => servers } as unknown as Repository;
  const live = new LiveNodes();
  live.record('web-1', beat({ commands: true, reports: true }));
  live.record('old', beat());
  const ask = (event: NexusInfraEvent, key: string) => believable(envelope(event), key, { repo, live });
  const stopped = (deploymentId: string, containerId = 'c1'): NexusInfraEvent => ({ type: 'server.stopped', payload: { deploymentId, containerId } });

  it('takes a report from the node the server lives on', async () => {
    expect(await ask(stopped('d1'), 'infra.server.stopped.web-1')).toBe(true);
  });

  it('refuses a report about another node\'s server, named by id or by container', async () => {
    expect(await ask(stopped('d1'), 'infra.server.stopped.web-2')).toBe(false);
    expect(await ask(stopped(''), 'infra.server.stopped.web-2')).toBe(false);
    expect(await ask({ type: 'server.started', payload: { deploymentId: 'd1', containerId: 'x', nodeId: 'web-2' } }, 'infra.server.started.web-2')).toBe(false);
  });

  it('refuses the old key for a node that reports under its own', async () => {
    expect(await ask(stopped('d1'), 'infra.server.stopped')).toBe(false);
    expect(await ask({ type: 'node.inventory', payload: { nodeId: 'web-1', containers: [] } }, 'infra.node.inventory')).toBe(false);
    expect(await ask({ type: 'node.inventory', payload: { nodeId: 'old', containers: [] } }, 'infra.node.inventory')).toBe(true);
  });

  it('refuses a heartbeat or inventory in another node\'s name', async () => {
    expect(await ask({ type: 'heartbeat.node', payload: { nodeId: 'web-1', status: 'healthy', timestamp: 't' } }, 'monitoring.heartbeat.node.web-2')).toBe(false);
    expect(await ask({ type: 'node.inventory', payload: { nodeId: 'web-1', containers: [] } }, 'infra.node.inventory.web-2')).toBe(false);
  });

  it('leaves servers without a node, and events that are not a node\'s, to their handler', async () => {
    expect(await ask(stopped('d2'), 'infra.server.stopped.web-2')).toBe(true);
    expect(await ask({ type: 'billing.server.suspend', payload: { userId: 'u', deploymentIds: [], reason: 'r' } }, 'billing.server.suspend')).toBe(true);
  });
});
