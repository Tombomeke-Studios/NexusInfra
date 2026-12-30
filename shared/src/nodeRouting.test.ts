import { describe, expect, it } from 'vitest';
import { buildEnvelope } from './events.js';
import { isCommandKey, isReportKey, nodeKey, senderOf, speaksForItself } from './nodeRouting.js';

const beat = (nodeId: string) => buildEnvelope('a', { type: 'heartbeat.node', payload: { nodeId, status: 'healthy', timestamp: 't' } });

describe('keys per node (#604)', () => {
  it('knows commands from reports', () => {
    expect(isCommandKey('infra.server.start')).toBe(true);
    expect(isCommandKey('infra.server.started')).toBe(false);
    expect(isReportKey('infra.server.started')).toBe(true);
    expect(isReportKey('infra.deployment.created')).toBe(false);
  });

  it('reads the sender back from a key, dots in the node id included', () => {
    expect(senderOf(nodeKey('infra.server.stopped', 'web.eu-1'))).toBe('web.eu-1');
    expect(senderOf('monitoring.heartbeat.node.web-1')).toBe('web-1');
    expect(senderOf('infra.server.stopped')).toBeNull();
    expect(senderOf('infra.deployment.created')).toBeNull();
  });

  it('refuses a message that speaks for another node than its key', () => {
    expect(speaksForItself(beat('web-1'), 'monitoring.heartbeat.node.web-1')).toBe(true);
    expect(speaksForItself(beat('web-2'), 'monitoring.heartbeat.node.web-1')).toBe(false);
    const stopped = buildEnvelope('a', { type: 'server.stopped', payload: { deploymentId: 'd', containerId: 'c' } });
    expect(speaksForItself(stopped, 'infra.server.stopped.web-1')).toBe(true);
  });
});
