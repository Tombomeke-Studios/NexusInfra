import { isCommandKey, nodeKey, readPayload, senderOf, speaksForItself, type EventEnvelope } from 'shared';
import type { LiveNodes } from './liveNodes.js';
import type { Repository } from './types.js';

// Commands to one node only, and reports only from the node they are about (#604).

/** How long a command waits for the first heartbeat of its node after a restart of this process. */
export const FIRST_BEAT_WAIT_MS = 3000;

/**
 * The routing key a command goes out under: the node's own when its agent says it
 * listens there, else the old one every agent reads. Any other key is returned as is.
 *
 * Which agents listen on their own key is known from their heartbeats, so right
 * after this process starts it is not known yet. An agent held to its own keys
 * never sees the old one, so the command waits for a beat (one a second) first.
 */
export async function commandKeyFor(
  key: string,
  envelope: EventEnvelope,
  live: Pick<LiveNodes, 'routingOf'>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<string> {
  if (!isCommandKey(key)) return key;
  const { nodeId } = readPayload(envelope.event) as { nodeId?: unknown };
  if (typeof nodeId !== 'string' || !nodeId) return key;
  for (let waited = 0; !live.routingOf(nodeId) && waited < FIRST_BEAT_WAIT_MS; waited += 250) await sleep(250);
  return live.routingOf(nodeId)?.commands ? nodeKey(key, nodeId) : key;
}

/**
 * Whether to believe what a node sent. False when:
 * - it speaks for another node than the key it was published under;
 * - it is about a server that lives on another node;
 * - it came under the old key, for a node whose agent publishes under its own.
 * A server without a node yet, or one we do not know, is left to the handler.
 */
export async function believable(envelope: EventEnvelope, routingKey: string, deps: { repo: Repository; live: Pick<LiveNodes, 'routingOf'> }): Promise<boolean> {
  const { type } = envelope.event;
  const fromServer = type.startsWith('server.');
  if (!fromServer && type !== 'node.inventory' && type !== 'heartbeat.node' && type !== 'stats.servers') return true;
  if (!speaksForItself(envelope, routingKey)) return false;

  const sender = senderOf(routingKey);
  const payload = readPayload(envelope.event) as { nodeId?: unknown; deploymentId?: unknown; containerId?: unknown };
  let owner = typeof payload.nodeId === 'string' ? payload.nodeId : null;
  if (fromServer) {
    // The owner is what our own record says, never what the message claims.
    const server = payload.deploymentId
      ? await deps.repo.getDeployment(String(payload.deploymentId))
      : (await deps.repo.listDeployments()).find((d) => d.containerId && d.containerId === payload.containerId);
    if (!server?.nodeId) return true;
    owner = server.nodeId;
  }
  if (sender !== null) return !owner || owner === sender;
  return !(owner && deps.live.routingOf(owner)?.reports);
}
