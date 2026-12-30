import type { EventEnvelope } from './events.js';
import { readPayload } from './events.js';

// Which node a message on the shared exchange is for, or comes from (#604).
//
// Commands used to go out under one key per kind (`infra.server.start`), so every
// agent received every command — a start carries the server's environment — and
// dropped the ones for other nodes itself. Reports came back the same way, so any
// node could report on any other's servers. With the node id as the last word of
// the key, the broker does the sorting, and a broker user per node can be limited
// to its own keys (docs/security.md, "What an agent needs from the broker").

export const COMMAND_KEYS = ['infra.server.start', 'infra.server.stop', 'infra.server.kill', 'infra.server.restart', 'infra.server.update'] as const;

export const REPORT_KEYS = [
  'infra.server.started',
  'infra.server.stopped',
  'infra.server.crashed',
  'infra.server.health',
  'infra.server.image-updated',
  'infra.server.update-failed',
  'infra.node.inventory',
] as const;

/** Keys that always carried the node id. */
const PULSE_KEYS = ['monitoring.heartbeat.node', 'monitoring.stats.node'] as const;

/** `infra.server.start` for one node: `infra.server.start.<nodeId>`. */
export function nodeKey(key: string, nodeId: string): string {
  return `${key}.${nodeId}`;
}

export function isCommandKey(key: string): boolean {
  return (COMMAND_KEYS as readonly string[]).includes(key);
}

export function isReportKey(key: string): boolean {
  return (REPORT_KEYS as readonly string[]).includes(key);
}

/** The node whose key a report or pulse was published under, or null when the key names none. */
export function senderOf(routingKey: string): string | null {
  for (const key of [...PULSE_KEYS, ...REPORT_KEYS]) {
    if (routingKey.startsWith(`${key}.`)) return routingKey.slice(key.length + 1) || null;
  }
  return null;
}

/**
 * Whether the node a message speaks for is the node whose key it was published
 * under. The broker can hold a node to its own keys, but not to what it writes
 * inside. A message whose key or payload names no node says nothing here: true.
 */
export function speaksForItself(envelope: EventEnvelope, routingKey: string): boolean {
  const sender = senderOf(routingKey);
  if (sender === null) return true;
  const { nodeId } = readPayload(envelope.event) as { nodeId?: unknown };
  return nodeId === undefined || nodeId === sender;
}
