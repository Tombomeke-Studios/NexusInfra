import os from 'os';
import { createServer } from 'http';
import express from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import { assertEditionIsRunnable, buildInfo, COMMAND_KEYS, consumeRabbitQueue, isReportKey, nodeKey, type EventEnvelope, isDefaultInternalToken, publishRabbitEvent, PublishOutbox, startNodeHeartbeat, startOutboxFlusher, MetricsRegistry, registerBuildInfo, httpMetrics, metricsHandler, keepAlive, SSE_KEEP_ALIVE } from 'shared';
import { startServerSampler } from './serverSamples.js';
import { agentAcceptedTokens, agentTokenProblem, requireInternalToken, upgradeAuthorized } from './internalAuth.js';
import { DockerodeRuntime } from './runtime.js';
import { createAgent } from './agent.js';
import { createFileRouter } from './fileRoutes.js';
import { createDatabaseRouter } from './dbRoutes.js';
import { createHostPortsRouter } from './hostPorts.js';
import { createProxyRouter } from './proxyRoutes.js';
import { createGroupRouter } from './groups.js';
import { createHostAddressWatcher } from './hostAddress.js';
import Docker from 'dockerode';
import { proxyPortsFromEnv } from './proxy.js';
import { parseExposeAddress } from './databases.js';
import { createBackupRouter } from './bkRoutes.js';
import { createExecRouter } from './execRoutes.js';
import { createConsoleRouter } from './consoleRoutes.js';
import { createImportRouter, importRoot } from './imports.js';
import { createDataRouter } from './volumes.js';
import { createDiskUsageCache, createDiskUsageRouter } from './diskUsage.js';
import { createImageRouter } from './images.js';
import { createPullRouter } from './pullRoutes.js';
import { createMigrationRouter } from './migrateRoutes.js';
import { createQueryRouter, resolveQueryHost } from './queryRoutes.js';
import { attachTerminal, type TerminalSocket } from './terminal.js';
import { linkConfigFromEnv, startAgentLink } from './link.js';

// ── Node Agent ────────────────────────────────────────────────────────────────
// Runs on a Docker host. Consumes server lifecycle commands addressed to this
// node and drives the local Docker daemon via dockerode (see runtime.ts).

const NODE_ID = process.env.NODE_ID || `node-${os.hostname()}`;
// Refuse to run this image as an edition it was not built for (#189).
try {
  assertEditionIsRunnable();
} catch (err) {
  console.error(`[Node Agent] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 9100;

// Where the Orchestrator can reach this agent's HTTP/WS API. Advertised on the
// heartbeat so multi-node deployments route to the owning node (#171). The default
// works on a compose/DNS network where the hostname resolves; set AGENT_URL
// explicitly for anything else.
const AGENT_URL = process.env.AGENT_URL || `http://${os.hostname()}:${PORT}`;

// The agent link (#416): with AGENT_LINK_URL set, this agent dials the control
// plane itself and is controlled over that connection — for a node behind NAT,
// which nobody can call. A link that is configured wrong stops the agent rather
// than leaving a node that looks healthy and cannot be controlled.
const linkConfig = linkConfigFromEnv(process.env);
if (linkConfig && 'problem' in linkConfig) {
  console.error(`[Node Agent ${NODE_ID}] ${linkConfig.problem}`);
  process.exit(1);
}
const outbound = linkConfig !== null;

const runtime = new DockerodeRuntime();

// Lifecycle reports go through an outbox (#167): if the broker is briefly
// unreachable, a server.started/stopped/crashed is held and replayed in order
// instead of being dropped — otherwise the Orchestrator's deployment state would
// stay permanently wrong. Heartbeats deliberately bypass it: they're ephemeral,
// so replaying a stale pulse would be worse than losing it.
const reportOutbox = new PublishOutbox(publishRabbitEvent, {
  onDrop: (event) =>
    console.error(`[Node Agent ${NODE_ID}] Outbox full — dropped ${event.envelope.event.type} (queued at ${new Date(event.enqueuedAt).toISOString()})`),
});
startOutboxFlusher(reportOutbox);

// Reports under this node's own key (#604): `infra.server.started.<NODE_ID>`. Only an orchestrator that knows
// them (GET /config lists `node-routing`) reads those, so whoever installs the agent turns it on.
const ownReportKeys = process.env.REPORT_KEYS === 'node';
const agent = createAgent({
  nodeId: NODE_ID,
  runtime,
  publish: (key, envelope) => reportOutbox.publish(ownReportKeys && isReportKey(key) ? nodeKey(key, NODE_ID) : key, envelope),
});

// Say what this node is actually running (#244). A crashed agent returns with no
// memory of what it was doing, so rather than guess it reports what Docker can
// see and lets the orchestrator reconcile that against its records. Goes through
// the outbox, so a broker that has not come up yet does not lose it.
void agent.reportInventory();


// ── HTTP: health probe ────────────────────────────────────────────────────────
const app = express();

// Prometheus metrics (#246) — open like /health (the agent's port is not meant
// to be published at all), or behind METRICS_TOKEN when set.
const metrics = new MetricsRegistry();
registerBuildInfo(metrics, 'node-agent', buildInfo());
app.use(httpMetrics(metrics, 'node-agent'));
const commandsHandled = metrics.counter('nexusinfra_agent_commands_total', 'Server commands this node received, by type.');
const containerEvents = metrics.counter('nexusinfra_agent_container_events_total', 'Containers that stopped or came back without being asked (#332), by action.');
metrics.gauge('nexusinfra_agent_containers', 'Containers this agent manages, by state.', ['state'], async () => {
  const managed = await runtime.listManaged();
  const running = managed.filter((c) => c.running).length;
  return [
    { labels: { state: 'running' }, value: running },
    { labels: { state: 'stopped' }, value: managed.length - running },
  ];
});
metrics.gauge('nexusinfra_outbox_pending', 'Lifecycle reports held while the broker is unreachable (#167).', [], () => reportOutbox.pending);
metrics.gauge('nexusinfra_outbox_dropped', 'Lifecycle reports lost because the outbox was full, since start.', [], () => reportOutbox.droppedCount);
app.get('/metrics', metricsHandler(metrics));

// Containers that die or come back without being asked (#332). Without this a
// crashed server stayed "running" in the panel until the agent itself restarted.
runtime.watchContainers((event) => {
  containerEvents.inc({ action: event.action });
  void agent.handleContainerEvent(event).catch((err) => console.error(`[Node Agent ${NODE_ID}] could not report a container event:`, err));
});
app.use(express.json({ limit: '4mb' })); // file writes carry content in the body
app.get('/health', (_req, res) => {
  res.json({
    service: 'node-agent',
    nodeId: NODE_ID,
    status: 'healthy',
    ...buildInfo(),
    uptimeSec: Math.round(process.uptime()),
    // Outbox depth (#167): non-zero means reports are queued because the broker is
    // unreachable; `droppedEvents` means real loss and warrants attention.
    pendingEvents: reportOutbox.pending,
    droppedEvents: reportOutbox.droppedCount,
  });
});

// ── Everything below is internal: Orchestrator-only ───────────────────────────
// These endpoints drive Docker directly (exec, file writes, an interactive
// shell), so they require the shared internal token (#169). /health above stays
// open for probes. Without this guard, anyone able to reach this port would have
// unauthenticated command execution in every container.
// A token of this node's own (AGENT_TOKEN, #582) replaces the shared one: then
// only that token opens this agent. A malformed one stops the agent at once.
const tokenProblem = agentTokenProblem();
if (tokenProblem) {
  console.error(`[Node Agent ${NODE_ID}] ${tokenProblem}`);
  process.exit(1);
}
const acceptedTokens = agentAcceptedTokens();
if (process.env.AGENT_TOKEN?.trim()) {
  console.log(`[Node Agent ${NODE_ID}] Accepting this node's own agent token only (AGENT_TOKEN)`);
} else if (isDefaultInternalToken()) {
  console.warn(`[Node Agent ${NODE_ID}] INTERNAL_API_TOKEN is unset — using the insecure dev default. Set it in any real deployment.`);
}
app.use(requireInternalToken(acceptedTokens));

// ── HTTP: container log stream (SSE) ──────────────────────────────────────────
// Internal endpoint (reached only via the Orchestrator's proxy on the private
// network) that follows a container's logs and emits one SSE `data:` per line.
app.get('/logs/:containerId', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const stop = runtime.logs(req.params.containerId, (line) => res.write(`data: ${line.replace(/\n/g, ' ')}\n\n`));
  // A quiet container sends nothing for minutes; the orchestrator's fetch gives up
  // on a body that stalls for 300 s (shared/src/keepAlive.ts).
  const stopKeepAlive = keepAlive(() => res.write(SSE_KEEP_ALIVE));
  req.on('close', () => {
    stopKeepAlive();
    stop();
  });
});

// ── HTTP: container resource stats stream (SSE) ───────────────────────────────
// Internal endpoint (reached only via the Orchestrator's proxy) that follows a
// container's Docker stats and emits one SSE `data:` per JSON stats sample.
app.get('/stats/:containerId', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const stop = runtime.stats(req.params.containerId, (stats) => res.write(`data: ${JSON.stringify(stats)}\n\n`));
  // A quiet container sends nothing for minutes; the orchestrator's fetch gives up
  // on a body that stalls for 300 s (shared/src/keepAlive.ts).
  const stopKeepAlive = keepAlive(() => res.write(SSE_KEEP_ALIVE));
  req.on('close', () => {
    stopKeepAlive();
    stop();
  });
});

// ── HTTP: container file management (#108) ────────────────────────────────────
// Internal CRUD over the container's filesystem, reached only via the proxy.
app.use(createFileRouter(runtime));

// ── HTTP: managed database provisioning (#109) ────────────────────────────────
// Databases are reachable from their own server only (#490). Exposing one on the
// LAN as well needs this node to name the one address it may use.
const databaseExposeAddress = parseExposeAddress(process.env.DATABASE_EXPOSE_ADDRESS);
if (process.env.DATABASE_EXPOSE_ADDRESS?.trim() && !databaseExposeAddress) {
  console.warn('[node-agent] DATABASE_EXPOSE_ADDRESS is not a single IP address (0.0.0.0 and :: are refused) — databases will not be exposed');
}
app.use(createDatabaseRouter(runtime, { exposeAddress: databaseExposeAddress }));

// ── HTTP: the built-in reverse proxy — this node's Traefik and its routes ─────
// Ports from PROXY_HTTP_PORT / PROXY_HTTPS_PORT (80/443). Wrong ones are said
// here and refused when the proxy is switched on; the agent itself keeps running.
const proxyPorts = proxyPortsFromEnv(process.env);
if ('problem' in proxyPorts) console.warn(`[Node Agent ${NODE_ID}] ${proxyPorts.problem} — the reverse proxy cannot be switched on`);
// The machine's own address, worked out when asked (hostAddress.ts): the entry nodes send to it.
app.use(createProxyRouter(runtime, { ports: proxyPorts, hostAddress: createHostAddressWatcher(new Docker()) }));

// ── HTTP: container groups — join a running member, take one out, drop the network ──
app.use(createGroupRouter(runtime));

// ── HTTP: host ports other containers on this machine already publish ─────────
app.use(createHostPortsRouter(() => runtime.hostPortsInUse()));

// ── HTTP: backups (#110) — tar snapshot/restore of a container path ───────────
app.use(createBackupRouter(runtime));

// ── HTTP: console (#68) — one-shot command exec in a container ────────────────
app.use(createExecRouter(runtime));
// Console input — a line to the server process's stdin, like its own terminal.
app.use(createConsoleRouter(runtime));

// Directory imports (#268) — off unless IMPORT_ROOT is set on this node. The
// Orchestrator asks here before creating a deployment, because only this process
// can see this filesystem.
app.use(createImportRouter({ root: importRoot(), realpath: async (p) => (await import('fs/promises')).realpath(p) }));

// ── HTTP: a deleted server's leftovers (#324) — its containers and data volumes ──
app.use(createDataRouter(runtime));
// Disk used by each server here (#347): measured, cached for a minute.
app.use(createDiskUsageRouter(createDiskUsageCache(() => runtime.systemDf())));

// ── HTTP: is there a newer image for a server's tag (#239) ────────────────────
app.use(createImageRouter(runtime));
// Pulls with a registry login (private registries): the login in memory for one pull, never on disk or the broker.
app.use(createPullRouter(runtime));

// ── HTTP: moving a server between nodes (#234) — its volumes and backups ─────
app.use(createMigrationRouter(runtime));

// ── HTTP: ask a game server how it is doing (#382) — players, version, MOTD ───
// The published port is on this host, so this is where it can be reached from.
// The host is worked out once: see resolveQueryHost for why it is not loopback.
const queryHost = resolveQueryHost();
void queryHost.then((host) => console.log(`[Node Agent ${NODE_ID}] Game status queries go to ${host}`));
app.use(createQueryRouter({ host: () => queryHost, throughProxy: (id, port) => runtime.queryThroughProxy(id, port) }));

// ── WebSocket: interactive terminal (#71) ─────────────────────────────────────
// Internal WS endpoint (reached only via the Orchestrator's WS proxy) that opens
// a TTY shell in the container and bridges it to the socket. Path:
// /terminal/:containerId?cols=&rows=.
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });

/** Adapt a `ws` socket to the minimal TerminalSocket the bridge expects. */
function toTerminalSocket(ws: WebSocket): TerminalSocket {
  return {
    on(event, cb) {
      if (event === 'message') ws.on('message', (data: Buffer) => (cb as (d: string) => void)(data.toString('utf8')));
      else ws.on('close', cb as () => void);
    },
    send: (data) => ws.send(data),
    close: () => ws.close(),
  };
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '', 'http://node-agent');
  const match = /^\/terminal\/([^/]+)$/.exec(url.pathname);
  if (!match) {
    socket.destroy();
    return;
  }
  // A terminal is a root shell in the container — the upgrade must be authorized
  // too, since Express middleware doesn't run on a WS handshake (#169).
  if (!upgradeAuthorized(req, acceptedTokens)) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const cols = Number(url.searchParams.get('cols')) || 80;
    const rows = Number(url.searchParams.get('rows')) || 24;
    const session = runtime.execInteractive(match[1], { cols, rows });
    attachTerminal(toTerminalSocket(ws), session);
  });
});

server.listen(PORT, () => {
  console.log(`[Node Agent ${NODE_ID}] HTTP listening on http://localhost:${PORT}`);
  if (linkConfig && !('problem' in linkConfig)) {
    startAgentLink({ ...linkConfig, nodeId: NODE_ID, localPort: PORT, log: (m) => console.log(`[Node Agent ${NODE_ID}] ${m}`) });
  }
});

// ── Event bus: consume server lifecycle commands ──────────────────────────────
async function start() {
  try {
    const handle = (envelope: EventEnvelope) => {
      commandsHandled.inc({ type: envelope.event.type });
      return agent.handleCommand(envelope);
    };
    // Commands for this node, under its own keys (#604).
    await consumeRabbitQueue(`nexusinfra.node-commands.${NODE_ID}`, COMMAND_KEYS.map((key) => nodeKey(key, NODE_ID)), handle);
    // And under the old keys, which an orchestrator from before #604 uses and every agent reads. A queue of its
    // own, so a broker user limited to this node's keys is simply refused it.
    await consumeRabbitQueue(`nexusinfra.node-agent.${NODE_ID}`, [...COMMAND_KEYS], handle, { optional: true });
    console.log(`[Node Agent ${NODE_ID}] Listening for server commands`);

    // 1s liveness pulse; CPU/RAM/disk snapshot every 5s. Control Room monitors it.
    startNodeHeartbeat(NODE_ID, () => runtime.collectResources(), { agentUrl: AGENT_URL, outbound, routing: { commands: true, reports: ownReportKeys } });
    // Resource history: one averaged summary of every running server per minute.
    startServerSampler({ nodeId: NODE_ID, sampleServers: () => runtime.sampleServers(), publish: publishRabbitEvent });
    console.log(
      `[Node Agent ${NODE_ID}] Publishing heartbeat on monitoring.heartbeat.node.${NODE_ID} (${outbound ? 'reached over the agent link' : `agent at ${AGENT_URL}`})`
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Node Agent ${NODE_ID}] Failed to connect to event bus:`, message);
    console.error(`[Node Agent ${NODE_ID}] HTTP health remains available; set RABBITMQ_URL to enable commands.`);
  }
}

void start();

const shutdown = () => process.exit(0);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
