import express from 'express';
import { readDlq, type QueueProbe } from './dlq.js';
import { assertEditionIsRunnable, buildInfo, consumeRabbitQueue, startHeartbeat, readPayload, senderOf, currentRabbitChannel, type EventEnvelope, MetricsRegistry, registerBuildInfo, httpMetrics, metricsHandler } from 'shared';
import { DEGRADED_MS, Monitor, OFFLINE_MS } from './monitor.js';

// ── Control Room ──────────────────────────────────────────────────────────────
// Connects to the shared `finvault.events` bus, emits its own heartbeat, and
// monitors every service/node heartbeat. Status thresholds follow
// CONCEPTS/infrastructure-platform/architecture.md: healthy → degraded (3s) →
// offline (10s). The tracking/uptime maths live in monitor.ts (pure + tested);
// this file is wiring. State is in-memory — persisted history is a later phase.

// Refuse to run this image as an edition it was not built for (#189): the
// community images do not contain the hosted code, so starting anyway would mean
// a half-enabled billing system rather than a working one.
try {
  assertEditionIsRunnable();
} catch (err) {
  console.error(`[Control Room] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 9000;

const monitor = new Monitor();

// ── HTTP: health + live status view ───────────────────────────────────────────
const app = express();

// Prometheus metrics (#246). Registered before the routes, so every request is
// measured.
const metrics = new MetricsRegistry();
registerBuildInfo(metrics, 'control-room', buildInfo());
app.use(httpMetrics(metrics, 'control-room'));
metrics.gauge('nexusinfra_monitored_sources', 'Heartbeat sources, by derived status.', ['status'], () => {
  const counts = { healthy: 0, degraded: 0, offline: 0 };
  for (const s of monitor.snapshot(Date.now())) counts[s.status as keyof typeof counts]++;
  return Object.entries(counts).map(([status, value]) => ({ labels: { status }, value }));
});
// Left out of a scrape when the broker cannot be asked, rather than reported as
// zero — the same rule as /status (#243): not knowing is not "nothing failed".
metrics.gauge('nexusinfra_dead_letters', 'Messages waiting in the dead-letter queue.', [], async () => {
  const dlq = await readDlq(probe);
  if (dlq.depth === null) throw new Error(dlq.error ?? 'unknown');
  return dlq.depth;
});

app.get('/metrics', metricsHandler(metrics));

app.get('/health', (_req, res) => {
  res.json({ service: 'control-room', status: 'healthy', ...buildInfo(), uptimeSec: Math.round(process.uptime()) });
});

// Live snapshot: one entry per heartbeat source with its derived status and
// uptime %. Shape is backward-compatible — `uptimePercent` was added (#165).
app.get('/status', async (_req, res) => {
  res.json({
    monitored: monitor.snapshot(Date.now()),
    thresholds: { degradedMs: DEGRADED_MS, offlineMs: OFFLINE_MS },
    // Whether anything failed to process (#243). Consumers dead-letter on error
    // and nothing used to read that queue, so events could pile up unnoticed
    // indefinitely — the Control Room already answers "is everything alive", and
    // this is the same question about the messages.
    deadLetters: await readDlq(probe),
  });
});

// Reliability detail: cumulative uptime plus recent status transitions per source.
app.get('/uptime', (_req, res) => {
  res.json({ sources: monitor.uptimes(Date.now()), thresholds: { degradedMs: DEGRADED_MS, offlineMs: OFFLINE_MS } });
});

app.listen(PORT, () => console.log(`[Control Room] HTTP listening on http://localhost:${PORT}`));

// The channel, once connected, used only to ask the dead-letter queue's depth
// (#243). Null until then, which `readDlq` reports as unknown rather than as
// "nothing failed" — a claim nobody should make without having looked.
let probe: QueueProbe | null = null;

// ── Event bus: consume heartbeats, emit our own ───────────────────────────────
async function start() {
  try {
    await consumeRabbitQueue(
      'nexusinfra.control-room',
      ['monitoring.heartbeat.#'],
      async (envelope: EventEnvelope, routingKey: string) => {
        // Payload may be encrypted; readPayload transparently decrypts when a key is set.
        let source = envelope.source;
        try {
          const payload = readPayload(envelope.event) as { name?: string; nodeId?: string };
          // A node's pulse is that node's, whatever it says inside (#604).
          source = senderOf(routingKey) || payload.name || payload.nodeId || envelope.source;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[Control Room] Could not read heartbeat payload from ${envelope.source}: ${message}`);
        }
        monitor.heartbeat(source, Date.now());
      }
    );

    // One channel, kept for passive queue inspection. checkQueue consumes
    // nothing: these messages are evidence, and reading them properly would mean
    // requeueing and mutating their redelivery state.
    // Through whatever channel is live (#448): the one held at start dies with the
    // broker's next restart, and the DLQ would read "unknown" from then on.
    probe = {
      checkQueue: (name: string) => {
        const live = currentRabbitChannel() as QueueProbe | null;
        if (!live) return Promise.reject(new Error('not connected to the broker'));
        return live.checkQueue(name);
      },
    };

    // Emit our own heartbeat so the Control Room appears in its own status view.
    startHeartbeat('control-room', 1000);
    console.log('[Control Room] Monitoring heartbeats on monitoring.heartbeat.#');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[Control Room] Failed to connect to event bus:', message);
    console.error('[Control Room] HTTP endpoints remain available; set RABBITMQ_URL to enable monitoring.');
  }
}

void start();

// Advance the monitor's clock so status changes are recorded promptly (and uptime
// is attributed as it accrues), logging anything that isn't healthy.
setInterval(() => {
  const now = Date.now();
  monitor.evaluate(now);
  for (const s of monitor.snapshot(now)) {
    if (s.status !== 'healthy') {
      console.warn(`[Control Room] ${s.source} is ${s.status} (last seen ${s.lastSeenMsAgo}ms ago, uptime ${s.uptimePercent}%)`);
    }
  }
}, DEGRADED_MS);

const shutdown = () => process.exit(0);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
