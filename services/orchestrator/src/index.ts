import { createServer } from 'http';
import express from 'express';
import cors from 'cors';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { assertEditionIsRunnable, buildEnvelope, buildInfo, consumeRabbitQueue, isHosted, INTERNAL_TOKEN_HEADER, publishRabbitEvent, readPayload, startHeartbeat, type EventEnvelope, MetricsRegistry, registerBuildInfo, httpMetrics, metricsHandler, keepAlive } from 'shared';
import { PrismaRepository, assertDatabaseMigrated, useWriteAheadLog } from './db.js';
import { agentFetch, createApiRouter, defaultHostPortsInUse } from './api.js';
import { catchAsync, errorHandler, installProcessGuards } from './errorBoundary.js';
import { resolveAgentUrl } from './agentUrl.js';
import { authorizeTerminal } from './terminalAuth.js';
import { pipeSockets, toWsUrl, type DuplexSocket } from './wsProxy.js';
import { agentLinks, authorizeLink, linkConnection, linkNodeOf } from './agentLink.js';
import { agentCas, configureAgentCas, currentAgentCa, loadAgentCas } from './agentCa.js';
import { agentTokens, configureAgentTokens, currentAgentToken, loadAgentTokens } from './agentToken.js';
import { createBillingProxyRouter } from './billingProxy.js';
import { createBillingPlansRouter } from './billingPlans.js';
import { createMonitoringRouter } from './monitoring.js';
import { createConfigRouter, finvaultFromEnv } from './config.js';
import { createSystemRouter, privateNetworkCounts } from './systemReport.js';
import { bridgeFetch } from './bridge.js';
import { createSftpServer, parseSftpPort } from './sftp.js';
import { createAgentSftpFiles, createSftpAuthenticator, loadOrCreateHostKey } from './sftpBackend.js';
import { createLoginLimiter } from './loginLimiter.js';
import { createPasswordResetRouter, parsePanelUrl, resetAvailable } from './passwordReset.js';
import { createEmailVerification, topUpProblem } from './emailVerification.js';
import { createAccountRouter, createAuthRouter, createRequireAuth, createUserAdminRouter, requireTokenScope, requireTotpEnrolment } from './auth.js';
import { createUserService, isTotpRequired } from './users.js';
import { createTeamRouter } from './teams.js';
import { createFleetInstallRouter } from './fleetInstall.js';
import { createFleetRunner, fleetRunnerUrl } from './fleetRunner.js';
import { createProxyRouter, createProxySync, logSyncProblems, PROXY_SYNC_EVERY_MS } from './proxyRoutes.js';
import { createNodeRegistry } from './nodeRegistry.js';
import { createHistoryRecorder } from './historyRecorder.js';
import { LiveNodes, withLiveNodes } from './liveNodes.js';
import { believable, commandKeyFor } from './nodeRouting.js';
import { loadRoleTable } from './platform.js';
import { createRoleRouter } from './roleRoutes.js';
import { createLifecycle } from './lifecycle.js';
import { createNotifier, defaultTransports } from './notifier.js';
import { createNotificationRouter } from './notificationRoutes.js';
import { nodeTransitions } from './notify.js';
import { nodeHealth } from './nodeRegistry.js';
import type { NodeHealth } from './types.js';
import { createSuspendHandler, type SuspendPayload } from './suspend.js';
import { creditLowSummary } from './credit.js';
import { startScheduler, type ScheduleActions } from './scheduler.js';
import { requestImageUpdate } from './imageUpdate.js';
import { backfillPortAllocations } from './portAllocation.js';
import { BackupPathMissingError, sweepRetention, takeBackup, type BackupDeps, type Snapshot } from './backups.js';
import { fetchEntitlements } from './entitlements.js';
import { createReconcileHandler } from './reconcile.js';
import { secretsKeyProblem, secretsKeyState } from './secretBox.js';
import { createEnsureImage } from './registryPull.js';
import { createRegistryRouter, rewrapCredentials } from './registryRoutes.js';

// ── Orchestrator ────────────────────────────────────────────────────────────
// Turns deployment requests into running containers. It keeps a node registry
// from heartbeats, places deployments on the least-loaded node (api.ts), commands
// the Node Agent over the shared bus, and updates deployment state from the
// agent's lifecycle reports.

// Refuse to run this image as an edition it was not built for (#189): the
// community images do not contain the hosted code, so starting anyway would mean
// a half-enabled billing system rather than a working one.
try {
  assertEditionIsRunnable();
} catch (err) {
  console.error(`[Orchestrator] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

// Nothing below should be able to end the process by rejecting (#294). Installed
// before anything starts, so a failure during wiring is logged rather than fatal.
installProcessGuards();

const PORT = Number(process.env.PORT) || 9200;
const NODE_AGENT_URL = process.env.NODE_AGENT_URL || 'http://node-agent:9100';

await assertDatabaseMigrated();
// Fewer disk writes on SQLite (db.ts); a database that refuses keeps working as it was.
await useWriteAheadLog().then(
  (mode) => mode && mode !== 'wal' && console.warn(`[orchestrator] SQLite stayed in ${mode} journal mode; WAL was refused`),
  (err: unknown) => console.warn('[orchestrator] could not switch SQLite to WAL:', err instanceof Error ? err.message : err)
);
// Node heartbeats live in memory and reach the database at most once a minute
// (liveNodes.ts); every reader goes through this wrapper to see the live values.
const liveNodes = new LiveNodes();
const repo = withLiveNodes(new PrismaRepository(), liveNodes);

// Platform roles live in the database and are held in memory (platform.ts):
// read now, after every role change (roleRoutes.ts), and once a minute in case
// another process changed them. Until a read succeeds only the built-ins exist,
// so an account with a custom role holds nothing rather than too much.
const refreshRoles = () => loadRoleTable(repo).catch((err: unknown) => console.warn('[orchestrator] could not read the platform roles:', err instanceof Error ? err.message : err));
await refreshRoles();
setInterval(() => void refreshRoles(), 60_000).unref();

// Prometheus metrics (#246). Created first: the publishers and consumers below
// count into it.
const metrics = new MetricsRegistry();
registerBuildInfo(metrics, 'orchestrator', buildInfo());
const published = metrics.counter('nexusinfra_events_published_total', 'Events this service published, by routing key and outcome.');
const reports = metrics.counter('nexusinfra_lifecycle_reports_total', 'Lifecycle reports received from node agents, by type.');
const notificationOutcomes = metrics.counter('nexusinfra_notifications_total', 'Notification delivery attempts, by outcome and channel kind (#236).');
/** publishRabbitEvent, counted: a publish that returns false is an event the broker never took. */
const countedPublish: typeof publishRabbitEvent = async (routingKey, envelope) => {
  // A command goes to its own node only, when that node listens for it (#604); counted by kind, not per node.
  const ok = await publishRabbitEvent(await commandKeyFor(routingKey, envelope, liveNodes), envelope);
  published.inc({ routing_key: routingKey, outcome: ok ? 'ok' : 'failed' });
  return ok;
};
metrics.gauge('nexusinfra_deployments', 'Servers, by status.', ['status'], async () => {
  const counts: Record<string, number> = { pending: 0, running: 0, stopped: 0, crashed: 0, failed: 0 };
  for (const d of await repo.listDeployments()) counts[d.status] = (counts[d.status] ?? 0) + 1;
  return Object.entries(counts).map(([status, value]) => ({ labels: { status }, value }));
});
metrics.gauge('nexusinfra_nodes', 'Nodes, by health; draining nodes counted separately.', ['health'], async () => {
  const counts: Record<string, number> = { healthy: 0, degraded: 0, offline: 0, maintenance: 0 };
  const now = Date.now();
  for (const n of await repo.listNodes()) {
    counts[nodeHealth(n, now)]++;
    if (n.maintenance) counts.maintenance++;
  }
  return Object.entries(counts).map(([health, value]) => ({ labels: { health }, value }));
});

/** Base URL of the agent owning `nodeId`, falling back to the single-node default (#171). */
async function agentUrlFor(nodeId: string | null): Promise<string> {
  if (!nodeId) return resolveAgentUrl(null, NODE_AGENT_URL);
  const node = (await repo.listNodes()).find((n) => n.id === nodeId);
  return resolveAgentUrl(node, NODE_AGENT_URL);
}

// Secrets the panel gives back later (secretBox.ts): registry logins, community
// only. Without a valid SECRETS_KEY the feature is off and the System page says
// why. After a rotation, logins still under SECRETS_KEY_PREVIOUS move to the new key.
const registriesOn = !isHosted();
const secrets = secretsKeyState(process.env);
const secretBox = registriesOn && secrets.state === 'ok' ? secrets.box : null;
if (registriesOn && secrets.state !== 'ok') console.warn(`[Orchestrator] ${secretsKeyProblem(secrets)}`);
if (secrets.state === 'ok' && secrets.previousInvalid) console.warn('[Orchestrator] SECRETS_KEY_PREVIOUS is not a 32-byte key and is ignored');
if (secretBox?.rotating) {
  await rewrapCredentials(repo, secretBox).then(
    ({ moved, unreadable }) => {
      if (moved) console.log(`[Orchestrator] ${moved} registry login(s) sealed again with the new SECRETS_KEY; SECRETS_KEY_PREVIOUS can be removed`);
      if (unreadable) console.warn(`[Orchestrator] ${unreadable} registry login(s) open with neither key and must be typed again`);
    },
    (err: unknown) => console.error('[Orchestrator] could not move registry logins to the new SECRETS_KEY:', err instanceof Error ? err.message : err)
  );
}

// Nodes' own agent tokens (#582), both editions: sealed with SECRETS_KEY, opened
// here into memory once, and sent by agentFetch and the terminal. A token that
// does not open is kept as "has one" — such a node is sent nothing, never the
// shared token — until an administrator mints a new one.
const agentTokenBox = secrets.state === 'ok' ? secrets.box : null;
configureAgentTokens(() => repo.listNodes(), NODE_AGENT_URL);
try {
  const opened = loadAgentTokens(agentTokens, agentTokenBox, await repo.listNodeAgentTokens());
  for (const { id, sealed } of opened.rewrap) await repo.setNodeAgentToken(id, sealed);
  if (opened.loaded) console.log(`[Orchestrator] ${opened.loaded} node(s) use an agent token of their own`);
  if (opened.unreadable.length) console.warn(`[Orchestrator] The agent token of ${opened.unreadable.join(', ')} does not open with SECRETS_KEY; mint a new one (POST /nodes/:id/agent-token)`);
} catch (err) {
  console.error('[Orchestrator] could not read the nodes\' agent tokens:', err instanceof Error ? err.message : err);
}

// The CAs of the nodes' agents (#608), kept in memory for agentFetch and the terminal.
configureAgentCas(() => repo.listNodes(), NODE_AGENT_URL);
try {
  const { unusable } = loadAgentCas(agentCas, await repo.listNodeAgentCas());
  if (unusable.length) console.warn(`[Orchestrator] The agent CA of ${unusable.join(', ')} is not usable (expired?); send a new one (PUT /nodes/:id/agent-ca)`);
} catch (err) {
  console.error('[Orchestrator] could not read the CAs of the nodes\' agents:', err instanceof Error ? err.message : err);
}

const users = createUserService({ repo });
const registry = createNodeRegistry(repo, liveNodes);
// Resource history: node minutes written once a minute, samples older than
// seven days swept hourly.
const history = createHistoryRecorder(repo);
setInterval(() => void history.flushNodes().catch((err) => console.error('[Orchestrator] Writing node history failed:', err)), 60_000).unref();
setInterval(() => void history.sweep().catch(() => undefined), 60 * 60 * 1000).unref();
const ensureImage = createEnsureImage({ repo, box: secretBox, fetch: agentFetch });
const reconcile = createReconcileHandler({ repo, publish: countedPublish, ensureImage, agentUrlFor });
// The built-in reverse proxy (proxyRoutes.ts), community only for now: every
// node's proxy is handed the cluster's routes on a change, when an agent
// starts, when a routed server starts somewhere, and every few minutes, so a
// missed sync heals itself.
const proxySync = createProxySync({ repo, agentUrlFor, agentFetch });
const proxyOn = !isHosted();
const syncProxy = () => {
  if (proxyOn) void proxySync.syncCluster().then(logSyncProblems);
};
// Every few minutes the agents are asked again too, so a machine whose address changed is followed.
if (proxyOn) setInterval(() => void proxySync.syncCluster({ refresh: true }).then(logSyncProblems), PROXY_SYNC_EVERY_MS).unref();
// Notifications (#236): channels per account, durable deliveries, retried until
// they land. Email is on when SMTP_URL is set.
const transports = defaultTransports(process.env.SMTP_URL, process.env.SMTP_FROM || 'NexusInfra <nexusinfra@localhost>');
const notifier = createNotifier({
  repo,
  transports,
  emailEnabled: Boolean(process.env.SMTP_URL),
  onOutcome: (outcome, kind) => notificationOutcomes.inc({ outcome, kind }),
});
const lifecycle = createLifecycle(repo, {
  onCrashed: (deploymentId, reason) =>
    void notifier.notifyServer(deploymentId, { event: 'server.crashed', summary: `crashed: ${reason}`, details: { reason } }).then(() => undefined),
});
const suspend = createSuspendHandler({
  repo,
  onSuspended: (deploymentId, reason) =>
    void notifier.notifyServer(deploymentId, { event: 'server.suspended', summary: `was suspended: ${reason}`, details: { reason } }).then(() => undefined),
});

// Actions the schedule runner (#111) performs for a due schedule: restart the
// server (over the bus) or snapshot a backup (via the owning node agent).
// What backups need from the outside world (#232) — the owning node's agent.
const backupDeps: BackupDeps = {
  repo,
  agentUrlFor,
  // The plan's ceiling on backups per server (#297); none in community.
  async backupCeiling(userId) {
    return (await fetchEntitlements(userId))?.maxBackupsPerServer ?? null;
  },
  async snapshot({ agentUrl, ...spec }) {
    const r = await agentFetch(`${agentUrl}/backups`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec) });
    if (r.status === 404) throw new BackupPathMissingError(((await r.json().catch(() => ({}))) as { error?: string }).error ?? 'nothing to back up at that path');
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? 'backup failed');
    return (await r.json()) as Snapshot;
  },
  async remove(agentUrl, ref) {
    const r = await agentFetch(`${agentUrl}/backups/${ref}`, { method: 'DELETE' });
    if (!r.ok && r.status !== 404) throw new Error(`the node refused to delete backup ${ref} (${r.status})`);
  },
};

/** A group schedule's action, handed over by the API router, which holds the group runner. */
let groupScheduleAction: ((groupId: string, action: string) => Promise<void>) | null = null;
const scheduleActions: ScheduleActions = {
  async group(groupId, action) {
    if (groupScheduleAction) await groupScheduleAction(groupId, action);
  },
  async restart(deploymentId) {
    const detail = await repo.getDeployment(deploymentId);
    // Status too: a row stopped before #321 still names a removed container.
    if (detail?.status !== 'running' || !detail.containerId || !detail.nodeId) return;
    await countedPublish(
      'infra.server.restart',
      buildEnvelope('orchestrator', { type: 'server.restart', payload: { deploymentId: detail.id, nodeId: detail.nodeId, containerId: detail.containerId } })
    );
    await repo.appendDeploymentEvent(detail.id, 'schedule-restart', 'restarted by schedule');
  },
  async update(deploymentId) {
    const outcome = await requestImageUpdate({ repo, publish: countedPublish, ensureImage, agentUrlFor }, deploymentId, 'schedule');
    if (outcome.status >= 300) throw new Error(outcome.body.error ?? 'scheduled update failed');
  },
  async backup(deploymentId) {
    // The same path as the Backups tab (#232): default data directory,
    // off-site copy, then retention.
    const outcome = await takeBackup(backupDeps, deploymentId, { by: 'schedule' });
    if (!outcome.ok && outcome.status !== 409) throw new Error(`scheduled backup failed: ${outcome.error}`);
  },
};

// ── HTTP: API + health probe ──────────────────────────────────────────────────
const app = express();
/**
 * Trust the proxy in front of us for the caller's address (#245).
 *
 * Rate limiting (#225) keys on `req.ip`, and behind a proxy every request appears
 * to come from the proxy — one address carrying everyone's budget, so a handful of
 * failures would lock out the whole installation together.
 *
 * Off by default, and it has to be: `X-Forwarded-For` is an ordinary request
 * header. If the orchestrator is reachable directly, trusting it lets a caller
 * pick which bucket to spend and defeats the limiter entirely. Turn it on only
 * when nothing but the proxy can reach this process.
 */
if (process.env.TRUST_PROXY && process.env.TRUST_PROXY !== '0') {
  // A number counts hops back from this process; the docs' single reverse proxy
  // is 1. Anything else is passed to Express as-is (an IP, a subnet, 'loopback').
  const value = process.env.TRUST_PROXY.trim();
  app.set('trust proxy', /^\d+$/.test(value) ? Number(value) : value);
}

app.use(httpMetrics(metrics, 'orchestrator'));
app.use(cors());
app.use(express.json());
// Aggregates only — no names, no ids. Behind METRICS_TOKEN when set, which it
// should be: the dashboard's /api proxy makes this path public.
app.get('/metrics', metricsHandler(metrics));
app.get('/health', (_req, res) => {
  res.json({ service: 'orchestrator', status: 'healthy', ...buildInfo(), uptimeSec: Math.round(process.uptime()) });
});
// Self-service password reset (#344): only with mail *and* a known public
// address — the link is never built from the request's Host header.
const panelUrl = parsePanelUrl(process.env.PANEL_URL);
if (process.env.PANEL_URL && !panelUrl) console.warn('[Orchestrator] PANEL_URL is not an http(s) address; password reset by email is off');
const passwordReset = { repo, users, panelUrl, sendMail: process.env.SMTP_URL ? transports.mail : null };
// Public runtime config (edition flag) — read by the dashboard before login.
// SFTP (#235) is off unless SFTP_PORT is set. SFTP_PUBLIC_PORT is what the panel
// tells people to connect to, when a port mapping makes it differ.
const sftpPort = parseSftpPort(process.env.SFTP_PORT);
const sftpPublicPort = parseSftpPort(process.env.SFTP_PUBLIC_PORT) ?? sftpPort;
// Confirming an address (#367) needs the same two things; without them it is not
// offered and nothing waits on it.
const emailVerification = createEmailVerification({ repo, panelUrl, sendMail: passwordReset.sendMail });
// Installing a node through NexusFleet's runner (#522); off unless FLEET_RUNNER_URL is set.
const fleetRunnerBase = fleetRunnerUrl();
const fleetRunner = fleetRunnerBase ? createFleetRunner({ baseUrl: fleetRunnerBase }) : null;
app.use(catchAsync(createConfigRouter(undefined, { passwordResetByEmail: resetAvailable(passwordReset), sftpPort: sftpPublicPort, emailVerification: emailVerification.available, finvault: finvaultFromEnv(), billingTestTools: isHosted() && process.env.BILLING_TEST_TOOLS === 'true', fleetInstall: fleetRunner !== null, panelUrl })));
app.use(catchAsync(emailVerification.publicRouter()));
// Public, like login: somebody who forgot their password has no token.
app.use(catchAsync(createPasswordResetRouter(passwordReset)));
// Public login/registration, then everything below requires a valid Bearer token.
// One login budget for the panel and SFTP: two doors to the same passwords must
// not give a guesser two budgets (#225, #235).
const loginLimiter = createLoginLimiter();
app.use(catchAsync(createAuthRouter({ users, repo, loginLimiter, onRegistered: (user) => emailVerification.sendAfterSignup(user) })));
// Session-aware (#227): a valid signature is not enough, the session it names
// must still exist — which is what makes signing out actually sign you out.
app.use(createRequireAuth({ repo }));
// Holds an API token to its scopes (#228). Mounted once, above every route, and
// scoped by method rather than by a path table — a route added tomorrow is
// covered without anyone remembering to add it. A person signing in has no
// scopes and passes straight through.
app.use(requireTokenScope);
// Where this installation requires a second factor, an account that has not
// enrolled can reach enrolment and nothing else (#229). Refusing to sign them
// in instead would lock out everyone the moment the flag was turned on.
app.use(requireTotpEnrolment);
app.use(catchAsync(createAccountRouter({ users, repo })));
app.use(catchAsync(emailVerification.accountRouter()));
app.use(catchAsync(createNotificationRouter({ repo, notifier })));
app.use(catchAsync(createUserAdminRouter({ users, repo })));
app.use(catchAsync(createRoleRouter({ repo })));
app.use(catchAsync(createTeamRouter({ repo })));
app.use(catchAsync(createApiRouter({ repo, scheduleActions, onGroupScheduleAction: (run) => (groupScheduleAction = run), publish: countedPublish, onServerDeleted: syncProxy, ensureImage, agentTokenBox, ...(registriesOn ? { registryBox: secretBox } : {}) })));
// After the deployment router: its access guard answers for /deployments/:id first.
if (proxyOn) app.use(catchAsync(createProxyRouter({ repo, sync: proxySync, hostPortsInUse: async (nodeId) => defaultHostPortsInUse(await agentUrlFor(nodeId)) })));
// Private registry logins (registryRoutes.ts), community only.
if (registriesOn) app.use(catchAsync(createRegistryRouter({ repo, box: secretBox, keyProblem: secrets.state === 'ok' ? null : secretsKeyProblem(secrets) })));
// After the API router, so a node that happens to be called "install" keeps its
// own /nodes/:id routes; the job routes need no word the API router claims.
app.use(catchAsync(createFleetInstallRouter({ repo, runner: fleetRunner })));
// Authenticated billing proxy → Billing Bridge (hosted edition; injects the JWT user id).
app.use(
  catchAsync(
    createBillingProxyRouter({
      emailOf: async (userId) => (await repo.getUser(userId))?.email ?? null,
      topUpProblem: async (userId) => topUpProblem(await repo.getUser(userId), emailVerification.available),
      canScan: Boolean(finvaultFromEnv()?.payee),
    })
  )
);
// Plans a customer picks from, and the provider's view of accounts (#369). Hosted only:
// in community there is no bridge to ask, and no reason for the routes to exist.
// TEMPORARY test tools (#439) for the hosted billing — never on a real installation.
const billingTestTools = isHosted() && process.env.BILLING_TEST_TOOLS === 'true';
if (billingTestTools) console.warn('[Orchestrator] TEST TOOLS ARE ON (BILLING_TEST_TOOLS=true): administrators can move billing time forward and change an account\'s rate. Never on a real installation.');
if (isHosted()) app.use(catchAsync(createBillingPlansRouter({ repo, testTools: billingTestTools })));
// Surfaces the Control Room's live service/node monitoring to the dashboard (#157).
app.use(catchAsync(createMonitoringRouter()));
// The System page (#447): versions side by side, and which optional features are on.
app.use(
  catchAsync(
    createSystemRouter({
      self: buildInfo(),
      env: process.env,
      hosted: isHosted(),
      listNodes: () => repo.listNodes(),
      agentUrlFor,
      agentFetch,
      bridgeFetch,
      controlRoomUrl: process.env.CONTROL_ROOM_URL || 'http://control-room:9000',
      networkCounts: () => privateNetworkCounts(repo),
    })
  )
);
// Last: turns anything the routes threw into a 500 for that caller only (#294).
app.use(errorHandler);

// ── WebSocket: interactive terminal proxy (#71) ───────────────────────────────
// The dashboard opens ws://…/deployments/:id/terminal?token=<jwt>. We validate the
// JWT, resolve the owning container, dial the Node Agent's internal /terminal WS,
// and pipe the two together.
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });

/** Adapt a `ws` socket to the DuplexSocket the pipe expects. */
function toDuplex(ws: WebSocket): DuplexSocket {
  return {
    on(event, cb) {
      if (event === 'message') ws.on('message', (data: RawData) => (cb as (d: string) => void)(data.toString()));
      else ws.on('close', cb as () => void);
    },
    send: (data) => ws.send(data),
    close: () => ws.close(),
  };
}

// ── Agent links (#416) ────────────────────────────────────────────────────────
// A node behind NAT dials in here (through the gateway's public /agent-link
// route); its agent is then controlled over this socket. No user token: the
// link token, matched against the digest stored for the node id it names, is
// the credential. A refusal says nothing about why.
const CRLF = '\r\n';
const linkWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

async function acceptAgentLink(req: import('http').IncomingMessage, socket: import('stream').Duplex, head: Buffer): Promise<void> {
  let nodeId: string | null = null;
  try {
    nodeId = await authorizeLink(req.headers, (id) => repo.getNodeLinkTokenHash(id));
  } catch (err) {
    console.error('[Orchestrator] could not check an agent link:', err instanceof Error ? err.message : err);
  }
  if (!nodeId) {
    socket.end('HTTP/1.1 401 Unauthorized' + CRLF + 'Connection: close' + CRLF + 'Content-Length: 0' + CRLF + CRLF);
    return;
  }
  const linked = nodeId;
  linkWss.handleUpgrade(req, socket, head, (ws) => {
    agentLinks.attach(linked, ws);
    console.log(`[Orchestrator] agent link up for node ${linked}`);
    ws.on('close', () => console.log(`[Orchestrator] agent link down for node ${linked}`));
  });
}

server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url ?? '', 'http://orchestrator');
  if (url.pathname === '/agent-link') return acceptAgentLink(req, socket, head);
  const match = /^\/deployments\/([^/]+)\/terminal$/.exec(url.pathname);
  if (!match) return socket.destroy();

  // The JWT rides as a query param (browsers can't set WS headers on the
  // handshake). Token, live session, second factor and console access on this
  // server are all checked in terminalAuth.ts; any failure closes the socket
  // without saying why.
  let allowed;
  try {
    allowed = await authorizeTerminal({ repo, totpRequired: isTotpRequired }, url.searchParams.get('token'), match[1]);
  } catch {
    allowed = null;
  }
  if (!allowed) return socket.destroy();
  const { detail, containerId } = allowed;

  // Dial the agent that actually owns this deployment (#171).
  const agentUrl = await agentUrlFor(detail.nodeId);
  const cols = url.searchParams.get('cols') ?? '80';
  const rows = url.searchParams.get('rows') ?? '24';
  // The node's own agent token when it has one (#582), else the shared token.
  let agentToken: string;
  // The CA of the node's agent, when it has one (#608).
  let ca: string[] | null;
  try {
    agentToken = await currentAgentToken(agentUrl);
    ca = await currentAgentCa(agentUrl);
  } catch {
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (clientWs) => {
    // The agent authorizes this upgrade with the internal token (#169, #582) —
    // this hop is server-to-server, so a header is available (unlike the browser's
    // handshake, which carries its JWT as a query param).
    // An outbound node's terminal rides its agent link (#416): same handshake,
    // same token, a link stream where the TCP connection would be.
    const linkedNode = linkNodeOf(agentUrl);
    const createConnection = linkedNode !== null ? linkConnection(agentLinks, linkedNode) : undefined;
    if (createConnection === null) return clientWs.close(1011, 'node has no agent link');
    const upstream = new WebSocket(`${toWsUrl(agentUrl)}/terminal/${containerId}?cols=${cols}&rows=${rows}`, {
      headers: { [INTERNAL_TOKEN_HEADER]: agentToken },
      ...(ca !== null ? { ca } : {}),
      ...(createConnection ? { createConnection: createConnection as unknown as typeof import('net').createConnection } : {}),
    });
    upstream.on('open', () => pipeSockets(toDuplex(clientWs), toDuplex(upstream)));
    upstream.on('error', () => clientWs.close());
    // An idle shell sends nothing; a proxy in front (Cloudflare: 100 s) would close
    // it as idle. A WebSocket ping is invisible to the terminal (shared/src/keepAlive.ts).
    const stopKeepAlive = keepAlive(() => clientWs.ping());
    clientWs.on('close', stopKeepAlive);
  });
});

server.listen(PORT, () => console.log(`[Orchestrator] HTTP + WS listening on http://localhost:${PORT}`));

// ── SFTP (#235) ───────────────────────────────────────────────────────────────
if (sftpPort) {
  const sftp = createSftpServer({
    hostKey: loadOrCreateHostKey(process.env.SFTP_HOST_KEY_PATH || './data/sftp_host_ed25519_key'),
    authenticate: createSftpAuthenticator({ repo, users, limiter: loginLimiter, totpRequired: isTotpRequired }),
    filesFor: (identity) => createAgentSftpFiles({ repo, agentUrlFor, agentFetch }, identity),
    onLogin: (identity, ip) => {
      void repo.appendDeploymentEvent(identity.deploymentId, 'sftp-login', `SFTP session opened by ${identity.email} from ${ip}`).catch(() => undefined);
    },
  });
  sftp.listen(sftpPort, '0.0.0.0', () => console.log(`[Orchestrator] SFTP listening on port ${sftpPort}`));
}

// ── First-run bootstrap ───────────────────────────────────────────────────────
// Make sure there is always exactly one way in on a fresh install, and repair the
// backfilled owner (which has no usable password) on an upgraded one.
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@local';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';

void users
  .bootstrapOwner({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
  .then((outcome) => {
    if (outcome !== 'exists') {
      console.log(`[Orchestrator] Administrator account ${outcome === 'created' ? 'created' : 'password set'}: ${ADMIN_EMAIL}`);
    }
    if (!process.env.ADMIN_PASSWORD) {
      console.warn('[Orchestrator] WARNING: administrator password is the built-in default. Set ADMIN_PASSWORD before exposing this panel.');
    }
  })
  .catch((err) => console.error('[Orchestrator] Could not bootstrap the administrator account:', err instanceof Error ? err.message : err));

// Evaluate schedules once a minute (restart/backup on a cron).
startScheduler(repo, scheduleActions);

// Deliver what is due, and retry what failed (#236).
setInterval(() => void notifier.drain().catch((err) => console.warn('[Orchestrator] notification delivery:', err)), 15_000).unref();

// Watch the fleet for nodes going offline and coming back (#236). The first look
// only records, so an orchestrator restart does not announce every offline node.
let nodeStates = new Map<string, NodeHealth>();
setInterval(() => {
  void repo
    .listNodes()
    .then(async (nodes) => {
      const { changes, next } = nodeTransitions(nodeStates, nodes, Date.now());
      nodeStates = next;
      for (const c of changes) {
        await notifier.notifyAdmins({
          event: c.to === 'offline' ? 'node.offline' : 'node.recovered',
          summary: c.to === 'offline' ? `Node ${c.name} is offline — its servers are unreachable` : `Node ${c.name} is back online`,
          node: { id: c.nodeId, name: c.name },
        });
      }
    })
    .catch(() => undefined);
}, 5_000).unref();
// Servers from before #233 hold ports nothing recorded; record them once, so the
// conflict check knows about them.
void backfillPortAllocations(repo)
  .then((n) => n && console.log(`[Orchestrator] Recorded ${n} host port${n === 1 ? '' : 's'} held by existing servers (#233)`))
  .catch((err) => console.warn('[Orchestrator] Could not backfill port allocations:', err));
// A "keep 30 days" policy has to expire backups even when none are being made
// (#232). Hourly is plenty for a policy measured in days.
setInterval(() => void sweepRetention(backupDeps, new Date()).catch(() => undefined), 60 * 60 * 1000).unref();
console.log('[Orchestrator] Schedule runner started (1-minute tick)');

// ── Event bus: node heartbeats + server lifecycle reports ─────────────────────
async function start() {
  try {
    await consumeRabbitQueue(
      'nexusinfra.orchestrator',
      [
        'monitoring.heartbeat.node.#',
        // Each node's per-minute summary of its servers (resource history).
        'monitoring.stats.node.#',
        // `.#`: with or without the reporting node's id at the end (#604).
        'infra.server.started.#',
        'infra.server.stopped.#',
        'infra.server.crashed.#',
        'infra.server.health.#',
        // Image updates (#239): what was pulled, or why it could not be.
        'infra.server.image-updated.#',
        'infra.server.update-failed.#',
        // What a node reports when its agent restarts, so our records stop
        // describing a machine that no longer matches (#244).
        'infra.node.inventory.#',
        'billing.server.suspend',
        // The Billing Bridge's warning that an account's credit is running low (#379).
        'billing.credit.low',
      ],
      async (envelope: EventEnvelope, routingKey: string) => {
        if (!(await believable(envelope, routingKey, { repo, live: liveNodes }))) {
          console.warn(`[Orchestrator] Ignored ${envelope.event.type} published as ${routingKey}: it is about another node (#604)`);
          return;
        }
        if (envelope.event.type === 'heartbeat.node') {
          history.recordNodeBeat(envelope);
          await registry.handleHeartbeat(envelope);
        } else if (envelope.event.type === 'stats.servers') {
          await history.recordServerStats(envelope);
        } else if (envelope.event.type === 'node.inventory') {
          await reconcile(envelope);
          // An agent that just started knows no routes, and may have other ports; hand it them.
          if (proxyOn) {
            const { nodeId } = readPayload(envelope.event) as { nodeId?: unknown };
            if (typeof nodeId === 'string') proxySync.forget(nodeId);
            syncProxy();
          }
        } else if (envelope.event.type === 'billing.server.suspend') {
          await suspend(readPayload(envelope.event) as unknown as SuspendPayload);
        } else if (envelope.event.type === 'billing.credit.low') {
          // Only the hosted edition has credit; a community stack never offers the event.
          if (!isHosted()) return;
          const low = readPayload(envelope.event) as { userId: string; hoursLeft: number; available: number; currency: string };
          await notifier.notifyAccount(low.userId, { event: 'credit.low', summary: creditLowSummary(low), details: { hoursLeft: low.hoursLeft, available: low.available, currency: low.currency } });
        } else {
          reports.inc({ type: envelope.event.type });
          await lifecycle.handleReport(envelope);
          // A routed server that started somewhere new (moved, or placed late):
          // its node serves it now, and the entry nodes send there.
          if (proxyOn && envelope.event.type === 'server.started') {
            const { deploymentId } = readPayload(envelope.event) as { deploymentId?: unknown };
            if (typeof deploymentId === 'string' && (await repo.listProxyRoutes(deploymentId)).length) syncProxy();
          }
        }
      }
    );
    console.log('[Orchestrator] Consuming node heartbeats + server lifecycle reports + node inventories');

    startHeartbeat('orchestrator', 1000);
    console.log('[Orchestrator] Publishing heartbeat on monitoring.heartbeat.service.orchestrator');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[Orchestrator] Failed to connect to event bus:', message);
    console.error('[Orchestrator] HTTP API remains available; set RABBITMQ_URL to enable orchestration.');
  }
}

void start();

const shutdown = () => process.exit(0);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
