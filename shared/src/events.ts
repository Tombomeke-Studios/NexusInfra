import type { HealthStatus, RunOptions } from './runOptions.js';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';

// ── Event contract ────────────────────────────────────────────────────────────
// NexusInfra speaks FinVault's on-the-wire event format so the two platforms can
// share a single RabbitMQ exchange. The envelope shape, encryption algorithm, KDF
// salt and key derivation below are IDENTICAL to FinVault/shared/src/events.ts —
// do not diverge or cross-platform payloads become undecryptable.
//
// The union is extended with NexusInfra's own infra + monitoring event types. The
// billing bridge trio (payment.request/confirmed/failed) matches FinVault's payload
// shapes exactly so the Phase 4 integration needs no re-plumbing.

export type NexusInfraEvent =
  // ── Monitoring / heartbeats ──────────────────────────────────────────
  | { type: 'heartbeat.service'; payload: { name: string; status: 'healthy'; timestamp: string } }
  // `agentUrl` lets a node advertise where its agent HTTP API is reachable, so the
  // Orchestrator can route per-deployment calls to the owning node (#171).
  // `connection: 'outbound'` says the agent dials the control plane itself over
  // an agent link (#416) and has no address to advertise; absent means direct.
  | {
      type: 'heartbeat.node';
      payload: { nodeId: string; status: 'healthy'; timestamp: string; agentUrl?: string; connection?: 'outbound'; routing?: NodeRouting; resources?: NodeResources };
    }
  // One minute of every running server's resource use on a node, averaged by the
  // agent (resource history). Published once a minute on
  // `monitoring.stats.node.{nodeId}`; the Orchestrator stores it for the charts.
  | { type: 'stats.servers'; payload: { nodeId: string; minute: string; servers: ServerMinuteStats[] } }
  // ── Server lifecycle — commands (Orchestrator → Node Agent) ──────────
  // `dataMount` bind-mounts an existing host directory into the container, for a
  // server whose files already live on the node (#268). Admin-only and confined to
  // the node's IMPORT_ROOT — the agent re-validates it rather than trusting this.
  // persistPaths (#324): container directories kept in named volumes owned by the
  // deployment, so they survive the container being removed on stop.
  | { type: 'server.start'; payload: ServerStartPayload }
  // Pull the image afresh and, when `recreate`, replace the running container
  // with one from the new image (#239). The pull happens first, so a registry
  // that is down never takes a running server with it. Data survives the
  // recreate because it lives in the server's volumes (#324). `prePulled`: the
  // orchestrator already had the agent pull it with the server's registry login
  // (over HTTP — a login never rides on the broker), so the agent uses that pull.
  | { type: 'server.update'; payload: ServerStartPayload & { recreate: boolean; prePulled?: boolean } }
  | { type: 'server.stop'; payload: { deploymentId: string; nodeId: string; containerId: string } }
  // Force-terminate rather than ask: SIGKILL, for a container that will not stop
  // gracefully. Distinct from server.stop so the audit trail records which it was (#253).
  | { type: 'server.kill'; payload: { deploymentId: string; nodeId: string; containerId: string } }
  | { type: 'server.restart'; payload: { deploymentId: string; nodeId: string; containerId: string } }
  // Sent by an agent when it starts: what this node is actually running (#244).
  // The outbox protects reports from a broker outage; nothing protected them from
  // the agent process itself dying, after which our records described a machine
  // that no longer matched.
  | { type: 'node.inventory'; payload: { nodeId: string; containers: { containerId: string; running: boolean }[] } }
  // ── Server lifecycle — reports (Node Agent → Orchestrator) ───────────
  | { type: 'server.started'; payload: { deploymentId: string; containerId: string; nodeId: string } }
  | { type: 'server.stopped'; payload: { deploymentId: string; containerId: string } }
  | { type: 'server.crashed'; payload: { deploymentId: string; containerId: string; reason: string } }
  // What Docker's healthcheck says of a server's container (container groups):
  // a group's ordered start waits for a member to be healthy.
  | { type: 'server.health'; payload: { deploymentId: string; containerId: string; health: HealthStatus } }
  // The outcome of a server.update (#239). A failed pull leaves the server as it was.
  | { type: 'server.image-updated'; payload: { deploymentId: string; image: string; digest: string | null; recreated: boolean } }
  | { type: 'server.update-failed'; payload: { deploymentId: string; image: string; reason: string } }
  | { type: 'deployment.created'; payload: { deploymentId: string; userId: string; resourceLimits?: ResourceLimits } }
  // A server's size changed (#364) — billing charges by size, so it has to hear.
  | { type: 'deployment.updated'; payload: { deploymentId: string; userId: string; resourceLimits?: ResourceLimits } }
  | { type: 'deployment.failed'; payload: { deploymentId: string; reason: string } }
  // ── Billing bridge → FinVault (payload shapes match FinVault's events.ts) ──
  // `customerEmail` names who should pay in a way FinVault can resolve (#351): a
  // NexusInfra user id means nothing there until the two share an identity (#17).
  | { type: 'payment.request'; payload: { reference: string; senderWalletId: string; receiverWalletId: string; amount: number; currency: string; description: string; customerEmail?: string } }
  | { type: 'payment.confirmed'; payload: { transactionId: string; reference: string; amount: number; senderWalletId: string; receiverWalletId: string } }
  | { type: 'payment.failed'; payload: { transactionId: string; reference: string; reason: string } }
  // ── Billing (hosted edition, NexusInfra-only routing keys) ───────────
  // Envelope + encryption are unchanged; these are internal to NexusInfra.
  // Billing Bridge → Orchestrator: stop this user's servers when credit runs out.
  | { type: 'billing.server.suspend'; payload: { userId: string; deploymentIds: string[]; reason: string } }
  // Billing Bridge → Orchestrator: an account's credit lasts less than the
  // warning threshold at its running servers' rate (#379). Sent once per dip.
  | { type: 'billing.credit.low'; payload: { userId: string; hoursLeft: number; available: number; currency: string } }
  // NexusInfra → FinVault: a monthly invoice record for a closed billing cycle.
  // `customerEmail` is how FinVault finds whose statement it is (#375).
  | { type: 'invoice.generate'; payload: { reference: string; userId: string; periodStart: string; periodEnd: string; amount: number; currency: string; customerEmail?: string } };

/**
 * Which of a node's messages carry its id in the routing key (#604): `commands` —
 * its agent listens for `infra.server.start.<nodeId>`; `reports` — it publishes
 * `infra.server.started.<nodeId>`. An agent from before this says nothing.
 */
export interface NodeRouting {
  commands: boolean;
  reports: boolean;
}

/** What an agent needs to start a server's container (see orchestrator startCommand.ts). */
export interface ServerStartPayload {
  deploymentId: string;
  nodeId: string;
  dockerImage: string;
  containerName?: string;
  env?: Record<string, string>;
  ports?: Record<string, string>;
  resourceLimits?: ResourceLimits;
  dataMount?: { hostPath: string; containerPath: string };
  /** Container directories kept in named volumes owned by the deployment (#324). */
  persistPaths?: string[];
  /** Seconds to shut down before Docker kills it (stopTimeout.ts). */
  stopTimeoutSec?: number;
  /**
   * Command, entrypoint, user, working directory and healthcheck (runOptions.ts).
   * An agent from before these existed ignores them and runs the image as it is.
   */
  run?: RunOptions;
  /**
   * The container group this server belongs to: it joins the group's network
   * under `alias` (its service name), so the other members reach it by that name.
   */
  group?: { id: string; alias: string };
}

/**
 * One server's resource use over one minute, as the node agent averaged it.
 * `cpuPercent` is per core, as `docker stats` (150 = one and a half cores);
 * `cpuCores` and `memLimitMb` are what it is measured against: the server's own
 * caps, or the machine's when it has none. `rxKb`/`txKb` are what moved in that minute.
 */
export interface ServerMinuteStats {
  deploymentId: string;
  cpuPercent: number;
  cpuCores: number;
  memUsedMb: number;
  memLimitMb: number;
  rxKb: number;
  txKb: number;
}

export interface NodeResources {
  cpuPercent: number;
  /** How many CPUs the host actually has (#261). Optional: older agents omit it. */
  cpuCores?: number;
  ramUsedMb: number;
  ramTotalMb: number;
  /**
   * Optional on purpose (#276): a node that cannot measure its disk omits these
   * rather than reporting 0, which the panel used to render as an empty disk.
   */
  diskUsedGb?: number;
  diskTotalGb?: number;
  /**
   * The node's NVIDIA GPUs, as `nvidia-smi` reports them. Absent when the node
   * has none, cannot see them (the GPU compose override is not on) or runs an
   * older agent — never an empty card reported as zeros. Only on beats that
   * carry resources; a liveness-only beat says nothing about GPUs either way.
   */
  gpus?: NodeGpu[];
}

/**
 * One GPU on a node. A figure the driver answers `[N/A]` for is left out
 * rather than reported as 0, as disk is (#276).
 */
export interface NodeGpu {
  /** The driver's index for the card, stable while the machine runs. */
  index: number;
  /** The model, e.g. "NVIDIA GeForce GTX 1050". */
  name: string;
  /** How busy the GPU was over the driver's last sample period, 0–100. */
  utilPercent?: number;
  memUsedMb?: number;
  memTotalMb?: number;
  temperatureC?: number;
}

/**
 * Resource caps + runtime behaviour chosen for a server, persisted with its config
 * (#106) and carried on server.start so the Node Agent enforces them at container
 * start (#107). Percentages are of the host node; every field is optional.
 */
export interface ResourceLimits {
  /**
   * Absolute memory for this server, in MB (#275).
   *
   * Preferred over `ramPercent` and wins when both are set. Nobody decides "give
   * it 37% of the box"; they decide "give it 6 GB", and an absolute value also
   * survives being moved to a node of a different size, which a percentage does
   * not — 50% means something else the moment the server is re-placed.
   */
  ramMb?: number;
  /** Absolute CPU for this server, in cores. Fractional allowed (1.5 = one and a half). */
  cpuCores?: number;

  /** Share of the node's CPU. Used only when `cpuCores` is absent. */
  cpuPercent?: number;
  /** Share of the node's memory. Used only when `ramMb` is absent. */
  ramPercent?: number;
  diskPercent?: number;
  swapPercent?: number;
  ioPriority?: 'low' | 'normal' | 'high';
  restartPolicy?: 'no' | 'on-failure' | 'always';
  oomKill?: boolean;
}

export interface EventEnvelope<T extends NexusInfraEvent = NexusInfraEvent> {
  eventId: string;
  timestamp: string;
  source: string;
  event: T;
}

// ── AES-256-GCM payload encryption ────────────────────────────────────────────
// When FINVAULT_MESSAGE_KEY is set, event payloads are encrypted before transit.
// The event `type` stays readable (needed for routing); only the `payload` is
// replaced with { encrypted: true, data: '<base64 ciphertext>' }.
// Consuming services call decryptPayload(event.payload.data) to recover the data.

const ALGORITHM = 'aes-256-gcm';
const KDF_SALT = 'finvault-events-v1'; // fixed public salt shared with FinVault; entropy comes from the key

function deriveKey(secret: string): Buffer {
  return scryptSync(secret, KDF_SALT, 32);
}

export function encryptPayload(payload: Record<string, unknown>, secret: string): string {
  const key = deriveKey(secret);
  const iv = randomBytes(12); // 96-bit IV — GCM standard
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const pt = Buffer.from(JSON.stringify(payload), 'utf8');
  const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
  const tag = cipher.getAuthTag(); // 128-bit auth tag
  // Layout: iv(12) | tag(16) | ciphertext
  return Buffer.concat([iv, tag, ct]).toString('base64');
}

export function decryptPayload(ciphertext: string, secret: string): Record<string, unknown> {
  const key = deriveKey(secret);
  const buf = Buffer.from(ciphertext, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ct = buf.subarray(28);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

/**
 * Builds an event envelope, encrypting the payload when FINVAULT_MESSAGE_KEY is set.
 * The result is wire-compatible with FinVault: a service holding the same key can
 * read the encrypted payload; the `type` field is always readable for routing.
 */
export function buildEnvelope(source: string, event: NexusInfraEvent): EventEnvelope {
  const messageKey = process.env.FINVAULT_MESSAGE_KEY;

  const securedEvent: NexusInfraEvent = messageKey
    ? ({ type: event.type, payload: { encrypted: true, data: encryptPayload(event.payload as Record<string, unknown>, messageKey) } } as unknown as NexusInfraEvent)
    : event;

  return {
    eventId: Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15),
    timestamp: new Date().toISOString(),
    source,
    event: securedEvent,
  };
}

/**
 * Recovers an event's payload from an envelope, decrypting when the payload was
 * encrypted (and FINVAULT_MESSAGE_KEY is available). Returns the plain payload.
 */
export function readPayload(event: NexusInfraEvent): Record<string, unknown> {
  const payload = event.payload as Record<string, unknown>;
  if (payload && payload.encrypted === true && typeof payload.data === 'string') {
    const messageKey = process.env.FINVAULT_MESSAGE_KEY;
    if (!messageKey) {
      throw new Error('Encrypted event payload received but FINVAULT_MESSAGE_KEY is not set');
    }
    try {
      return decryptPayload(payload.data, messageKey);
    } catch {
      // Node's own message ("Unsupported state or unable to authenticate data")
      // says nothing about the one cause that matters in practice (#298).
      throw new Error(
        'Could not decrypt an event payload: FINVAULT_MESSAGE_KEY differs from the sender\'s, or the payload was altered. ' +
          'Both platforms must use the same key.'
      );
    }
  }
  return payload;
}
