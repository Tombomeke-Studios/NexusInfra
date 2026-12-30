import express from 'express';
import { assertEditionIsRunnable, buildInfo, consumeRabbitQueue, getEdition, isHosted, readPayload, startHeartbeat, type EventEnvelope, MetricsRegistry, registerBuildInfo, httpMetrics, metricsHandler } from 'shared';
import { PrismaRepository, assertDatabaseMigrated } from './db.js';
import { createBillingService, DEFAULT_SETTLE_INTERVAL_MS, DEFAULT_TOPUP_TIMEOUT_MS } from './service.js';
import { createBillingRouter } from './api.js';
import { requireInternalToken } from './internalAuth.js';
import { previousMonthPeriod, runBillingCycle, startCycleRunner } from './cycle.js';
import { createTestClock, createTestToolRouter, testToolsEnabled } from './testTools.js';

// ── Billing Bridge (hosted edition) ───────────────────────────────────────────
// Turns bus events into runtime intervals and credit movements, drives the
// top-up flow to FinVault, and serves the dashboard's Billing page + the
// Orchestrator's quota checks. In the community edition this service is inert:
// it exposes /health so compose stays green but runs no billing.

// Refuse to run this image as an edition it was not built for (#189). This
// service is only published for hosted, so a community stamp here means
// something is badly wrong with the deployment rather than merely misconfigured.
try {
  assertEditionIsRunnable();
} catch (err) {
  console.error(`[Billing Bridge] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 9300;
const edition = getEdition();

await assertDatabaseMigrated();
const repo = new PrismaRepository();
// TEMPORARY test tools (#439): a clock that can be moved forward, read by the
// billing service and the cycle runner alike. Off unless BILLING_TEST_TOOLS=true.
const testClock = isHosted(edition) && testToolsEnabled() ? createTestClock() : null;
if (testClock) console.warn('[BillingBridge] TEST TOOLS ARE ON (BILLING_TEST_TOOLS=true): billing time can be moved forward. Never on a real installation.');
const now = testClock?.now;
const service = createBillingService({ repo, now });

const app = express();
// Prometheus metrics (#246).
const metrics = new MetricsRegistry();
registerBuildInfo(metrics, 'billing-bridge', buildInfo());
app.use(httpMetrics(metrics, 'billing-bridge'));
app.use(express.json());
app.get('/metrics', metricsHandler(metrics));
app.get('/health', (_req, res) => {
  res.json({ service: 'billing-bridge', status: 'healthy', ...buildInfo(), uptimeSec: Math.round(process.uptime()) });
});

if (isHosted(edition)) {
  // Only the Orchestrator may call these (#372): they act on whichever account
  // the path names. No CORS either — no browser talks to this service.
  app.use(requireInternalToken());
  app.use(createBillingRouter({ repo, service }));
  if (testClock) {
    app.use(
      createTestToolRouter({
        repo,
        clock: testClock,
        // What the clock passing would have done by itself: settle running
        // accounts, warn about low credit, and run any month that just closed.
        afterAdvance: async () => {
          await service.settle();
          await service.warnLowCredit();
          await runBillingCycle({ repo, now }, previousMonthPeriod(testClock.now()));
        },
      }),
    );
  }
}
app.listen(PORT, () => console.log(`[BillingBridge] HTTP listening on http://localhost:${PORT} (edition: ${edition})`));

// ── Event bus ─────────────────────────────────────────────────────────────────
async function start() {
  if (!isHosted(edition)) {
    console.log('[BillingBridge] Community edition — billing disabled; not consuming events.');
    return;
  }
  try {
    await repo.ensureDefaultPlan();
    await consumeRabbitQueue(
      'nexusinfra.billing-bridge',
      [
        'infra.deployment.created',
        'infra.deployment.updated',
        // `.#`: with or without the reporting node's id at the end (#604).
        'infra.server.started.#',
        'infra.server.stopped.#',
        'infra.server.crashed.#',
        'bank.payment.confirmed',
        'bank.payment.failed',
        // What FinVault actually publishes on (#298): its gateway routes every event
        // as `events.<type>`. Bound as well, not instead, so either side can move.
        'events.payment.confirmed',
        'events.payment.failed',
      ],
      async (envelope: EventEnvelope) => {
        const { type } = envelope.event;
        const payload = readPayload(envelope.event);
        switch (type) {
          case 'deployment.created':
          case 'deployment.updated':
            await service.handleDeploymentCreated(payload as { deploymentId: string; userId: string });
            break;
          case 'server.started':
            await service.handleServerStarted(payload as { deploymentId: string });
            break;
          case 'server.stopped':
          case 'server.crashed':
            await service.handleServerStopped(payload as { deploymentId: string });
            break;
          case 'payment.confirmed':
            await service.handlePaymentConfirmed(payload as { reference: string; amount: number });
            break;
          case 'payment.failed':
            await service.handlePaymentFailed(payload as { reference: string; reason?: string });
            break;
          default:
            break;
        }
      }
    );
    console.log('[BillingBridge] Consuming deployment/runtime + payment events');

    // Bill the previous month once it closes: charge credit, suspend on short
    // balance, emit invoices. Idempotent, so hourly polling is safe.
    startCycleRunner({ repo, now });
    console.log('[BillingBridge] Cycle runner started (hourly poll)');

    // A top-up FinVault never answers is shown as unconfirmed after a while
    // instead of pending forever (#298).
    const topUpTimeoutMs = Number(process.env.TOPUP_TIMEOUT_MS) || DEFAULT_TOPUP_TIMEOUT_MS;
    setInterval(() => void service.expireStaleTopUps(topUpTimeoutMs).catch((err) => console.error('[BillingBridge] top-up expiry failed:', err)), 60_000).unref();

    // Usage is held against the balance while servers run, not only when the
    // month closes (#365).
    const settleMs = Number(process.env.SETTLE_INTERVAL_MS) || DEFAULT_SETTLE_INTERVAL_MS;
    setInterval(() => void service.settle().catch((err) => console.error('[BillingBridge] settling accounts failed:', err)), settleMs).unref();
    // …and an account is warned before that happens, once per dip (#379).
    setInterval(() => void service.warnLowCredit().catch((err) => console.error('[BillingBridge] low-credit warnings failed:', err)), settleMs).unref();

    startHeartbeat('billing-bridge', 1000);
    console.log('[BillingBridge] Publishing heartbeat on monitoring.heartbeat.service.billing-bridge');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[BillingBridge] Failed to connect to event bus:', message);
    console.error('[BillingBridge] HTTP API remains available; set RABBITMQ_URL to enable billing.');
  }
}

void start();

const shutdown = () => process.exit(0);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
