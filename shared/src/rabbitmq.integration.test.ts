import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import * as amqp from 'amqplib';

// The event bus against a real broker (#242): bindings, encryption on the wire,
// dead-lettering. Unit tests prove the envelope and the cipher; only a broker
// proves a message published under one key reaches a queue bound to it, and a
// failed consumer's message lands in the DLQ rather than disappearing.

const URL = process.env.RABBITMQ_URL;
// CI sets REQUIRE_BROKER, so a job that lost its broker fails instead of
// skipping — a green run that tested nothing is the failure this suite exists
// to prevent.
if (process.env.REQUIRE_BROKER && !URL) throw new Error('REQUIRE_BROKER is set but RABBITMQ_URL is not');
const KEY = 'integration-test-key-0123456789abcdef';

describe.skipIf(!URL)('RabbitMQ (#242)', () => {
  let shared: typeof import('./index.js');
  let raw: amqp.Connection;
  let rawChannel: amqp.Channel;

  beforeAll(async () => {
    process.env.FINVAULT_MESSAGE_KEY = KEY;
    shared = await import('./index.js');
    // The app's own topology first. A fresh broker has no `finvault.events`
    // until a service connects, and the tap below binds to it directly — this
    // passed against a broker the running stack had already set up, and failed
    // on CI's empty one.
    await shared.connectRabbitMQ(1, 0);
    raw = await amqp.connect(URL!);
    rawChannel = await raw.createChannel();
  });

  afterAll(async () => {
    await rawChannel?.close().catch(() => undefined);
    await raw?.close().catch(() => undefined);
  });

  /** A queue bound to one routing key on the shared exchange, for peeking at what went over the wire. */
  async function tap(routingKey: string): Promise<string> {
    const { queue } = await rawChannel.assertQueue('', { exclusive: true, autoDelete: true });
    await rawChannel.bindQueue(queue, 'finvault.events', routingKey);
    return queue;
  }

  async function next(queue: string, timeoutMs = 10_000): Promise<amqp.GetMessage> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const msg = await rawChannel.get(queue, { noAck: true });
      if (msg) return msg;
      if (Date.now() > until) throw new Error(`nothing arrived on ${queue}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  it('delivers to a queue bound to the key, with the payload encrypted in transit', async () => {
    const key = `test.integration.${randomUUID()}`;
    const onWire = await tap(key);
    const received: Record<string, unknown>[] = [];
    await shared.consumeRabbitQueue(`nexusinfra.test.${randomUUID()}`, [key], async (envelope) => {
      received.push(shared.readPayload(envelope.event));
    });

    const secret = `plaintext-marker-${randomUUID()}`;
    const sent = await shared.publishRabbitEvent(
      key,
      shared.buildEnvelope('integration', { type: 'server.crashed', payload: { deploymentId: 'd1', containerId: 'c1', reason: secret } }),
    );
    expect(sent).toBe(true);

    // What actually crossed the broker is ciphertext: the marker is nowhere in it.
    const wire = (await next(onWire)).content.toString();
    expect(wire).not.toContain(secret);
    expect(JSON.parse(wire).event.type).toBe('server.crashed');

    // And the consumer, holding the same key, reads it back.
    for (let i = 0; i < 100 && received.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(received).toEqual([{ deploymentId: 'd1', containerId: 'c1', reason: secret }]);
  });

  it('does not deliver to a queue bound to a different key', async () => {
    const onOther = await tap(`test.integration.other.${randomUUID()}`);
    await shared.publishRabbitEvent(`test.integration.${randomUUID()}`, shared.buildEnvelope('integration', { type: 'deployment.failed', payload: { deploymentId: 'x', reason: 'r' } }));
    await new Promise((r) => setTimeout(r, 500));
    expect(await rawChannel.get(onOther, { noAck: true })).toBe(false);
  });

  it('dead-letters a message whose consumer fails, instead of losing it', async () => {
    const key = `test.integration.dlq.${randomUUID()}`;
    const marker = randomUUID();
    await shared.consumeRabbitQueue(`nexusinfra.test.${randomUUID()}`, [key], async () => {
      throw new Error('consumer failure, on purpose');
    });
    await shared.publishRabbitEvent(key, shared.buildEnvelope('integration', { type: 'deployment.failed', payload: { deploymentId: marker, reason: 'x' } }));

    // The DLQ is shared: look for ours and put anything else back.
    const until = Date.now() + 10_000;
    let found = false;
    while (!found && Date.now() < until) {
      const msg = await rawChannel.get('finvault.events.dlq', { noAck: false });
      if (!msg) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      const payload = shared.readPayload(JSON.parse(msg.content.toString()).event);
      if (payload.deploymentId === marker) {
        found = true;
        rawChannel.ack(msg);
      } else {
        rawChannel.nack(msg, false, true);
      }
    }
    expect(found).toBe(true);
  });
});

// A broker user with the permissions of one node (scripts/ci-node-broker-user.sh).
const NODE_URL = process.env.RABBITMQ_NODE_URL;
if (process.env.REQUIRE_BROKER && !NODE_URL) throw new Error('REQUIRE_BROKER is set but RABBITMQ_NODE_URL is not');

describe.skipIf(!URL || !NODE_URL)('a broker user with one node\'s permissions (#603)', () => {
  const node = 'node-perm';
  const queue = `nexusinfra.node-commands.${node}`;
  let shared: typeof import('./index.js');
  let admin: amqp.Connection;
  let raw: amqp.Connection;
  // What the node's agent would be: one connection as its own user, and the keys of what it received.
  let broker: ReturnType<typeof import('./index.js').createBroker>;
  const got: string[] = [];

  beforeAll(async () => {
    shared = await import('./index.js');
    await shared.connectRabbitMQ(1, 0); // the shared exchanges, made by a service that may
    admin = await amqp.connect(URL!);
    raw = await amqp.connect(NODE_URL!);
    broker = shared.createBroker({ url: NODE_URL, connect: (url) => amqp.connect(url), log: () => undefined, warn: () => undefined });
  });

  afterAll(async () => {
    const ch = await admin?.createChannel();
    await ch?.deleteQueue(queue).catch(() => undefined);
    await admin?.close().catch(() => undefined);
    await raw?.close().catch(() => undefined);
  });

  /** The broker's answer to one call by the node's user: 'ok', or its refusal code. */
  async function attempt(call: (ch: amqp.Channel) => Promise<unknown>): Promise<'ok' | number> {
    const ch = await raw.createChannel();
    ch.on('error', () => undefined);
    try {
      await call(ch);
      await ch.close();
      return 'ok';
    } catch (err) {
      return (err as { code: number }).code;
    }
  }

  it('connects, consumes its own queue and publishes, without declaring the shared exchanges', async () => {
    await broker.consume(queue, [`infra.server.stop.${node}`, `infra.server.kill.${node}`], async (_envelope, key) => void got.push(key));
    expect(broker.state().connected).toBe(true);

    await shared.publishRabbitEvent(`infra.server.stop.${node}`, shared.buildEnvelope('it', { type: 'server.stop', payload: { deploymentId: 'd', nodeId: node, containerId: 'c' } }));
    for (let i = 0; i < 100 && got.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(got).toEqual([`infra.server.stop.${node}`]);
  });

  it('is refused the queue every node\'s commands used to go to, and stays connected (#604)', async () => {
    got.length = 0;
    await broker.consume(`nexusinfra.node-agent.${node}`, ['infra.server.kill'], async (_envelope, key) => void got.push(key), { optional: true });
    expect(broker.state()).toEqual({ connected: true, reconnects: 0 });

    const kill = shared.buildEnvelope('it', { type: 'server.kill', payload: { deploymentId: 'd', nodeId: node, containerId: 'c' } });
    for (const key of ['infra.server.kill', 'infra.server.kill.other-node', `infra.server.kill.${node}`]) await shared.publishRabbitEvent(key, kill);
    await new Promise((r) => setTimeout(r, 1000));
    expect(got).toEqual([`infra.server.kill.${node}`]);
    expect(broker.state().reconnects).toBe(0);
  });

  it('cannot listen for another node\'s commands (#604)', async () => {
    for (const key of ['infra.server.start', 'infra.server.start.other-node', 'infra.server.start.*', '#']) {
      expect(await attempt((ch) => ch.bindQueue(queue, 'finvault.events', key)), key).toBe(403);
    }
  });

  it('cannot publish as another node (#604)', async () => {
    const publish = (key: string) =>
      attempt(async (ch) => {
        const closed = new Promise((_, reject) => ch.on('error', reject));
        ch.publish('finvault.events', key, Buffer.from('{}'));
        await Promise.race([closed, new Promise((r) => setTimeout(r, 300))]);
      });
    expect(await publish(`monitoring.heartbeat.node.${node}`)).toBe('ok');
    for (const key of ['monitoring.heartbeat.node.other-node', 'infra.server.stopped', 'infra.server.stopped.other-node', 'infra.server.stop.other-node', 'payment.request']) {
      expect(await publish(key), key).toBe(403);
    }
  });

  it('cannot delete or redeclare what everyone shares', async () => {
    expect(await attempt((ch) => ch.deleteExchange('finvault.events'))).toBe(403);
    expect(await attempt((ch) => ch.deleteExchange('finvault.events.dlx'))).toBe(403);
    expect(await attempt((ch) => ch.deleteQueue('finvault.events.dlq'))).toBe(403);
  });
});
