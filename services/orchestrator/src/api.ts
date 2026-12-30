import { Router, raw, type Request, type Response } from 'express';
import { buildEnvelope, INTERNAL_TOKEN_HEADER, hasHealthcheck, isHosted, keepAlive, parseRunOptions, parseStopTimeout, publishRabbitEvent, STOP_TIMEOUT_MAX_SEC, SSE_KEEP_ALIVE, type EventEnvelope, type NexusInfraEvent } from 'shared';
import { nodeHealth } from './nodeRegistry.js';
import { selectNode as defaultSelectNode } from './nodeSelection.js';
import { canExposeDatabases, generateDatabaseCredentials, isDatabaseEngine } from './dbProvision.js';
import { isValidCron, isValidTimeZone } from './cron.js';
import { runScheduleAction, type ScheduleActions } from './scheduler.js';
import { resolveAgentUrl } from './agentUrl.js';
import { agentLinks, linkFetch, linkNodeOf, mintLinkToken, NO_LINK, type LinkRegistry } from './agentLink.js';
import { principalOf, requirePlatformPermission } from './auth.js';
import { nodeSightOf, nodeViewFor } from './nodeView.js';
import { HISTORY_RANGES, nodeHistory, parseRange, rangeStart, serverHistory } from './resourceHistory.js';
import { accessGuard, accessOf, requirePermission, resolveAccess, teamStandingOn } from './accessGuard.js';
import { can, isGrantableRole, resolveRole, type Permission } from './access.js';
import { createServerTeamRouter } from './teams.js';
import { EGGS, getEgg, buildEggDeployment, EggValidationError, type Egg } from './eggs.js';
import { containerMemoryMb, derivedHeapMb, formatHeapMb, heapBudgetProblem, parseMemoryMb } from './memory.js';
import { nodeCapacity, availableRamMb, availableCpuCores, isOverCommitted, isOverReserved } from './capacity.js';
import { parsePersistPaths, startCommandFor } from './startCommand.js';
import { requestImageUpdate } from './imageUpdate.js';
import { BackupPathMissingError, enforceRetention, takeBackup, type Snapshot } from './backups.js';
import { parseRetention } from './retention.js';
import { isMigrating, planMigration, type MigrationTransport } from './migrate.js';
import { allocatePorts, checkPorts, externalClash, gamePorts, type ExternalPorts } from './portAllocation.js';
import { outsideRangeError, parsePortRange, rangeOf, type PortPlan } from './portPool.js';
import { planTransfer } from './transfer.js';
import { pageOf, parseFilter, parsePage } from './deploymentQuery.js';
import { getMinecraftVersions } from './minecraftVersions.js';
import { APPS, AppValidationError, buildAppDeployment, getApp, uploadOwnerFor, type AppEntry } from './catalogue.js';
import { Readable } from 'node:stream';
import { appLockedKeys, envChanges, envChangeSummary, envFor, lockedKeyProblem, parseEnv, parseSecretKeys, startingSecretKeys } from './envVars.js';
import { defaultVersion, getImageVersions, type OfferedVersion } from './imageVersions.js';
import { dockerHubTags, isTrusted, parseHubRepo, parseSearchQuery, searchDockerHub, type SearchAnswer, type TagsAnswer } from './imageSearch.js';
import { fetchEntitlements, ramChangeProblem, ramProblem, usageFor, type Entitlements } from './entitlements.js';
import { creditProblem, fetchStanding, type Standing } from './credit.js';
import { bridgeFetch } from './bridge.js';
import { committedRamMb } from './capacity.js';
import { createQueryCache, emptyQuery, fromAgentAnswer, queryTargetFor, type QueryProtocol, type QueryTarget } from './playerQuery.js';
import type { DatabaseEngine, DeploymentDetail, NodeRecord, Repository, ServerConfigRecord, UpdateServerConfigInput } from './types.js';
import type { ResourceLimits } from 'shared';
import { canOnPlatform, holdsPlatformPermission } from './platform.js';
import { credentialFits } from './credentials.js';
import { openCredentialSecret } from './registryRoutes.js';
import { createEnsureImage, RegistryPullError, type EnsureImage } from './registryPull.js';
import type { SecretBox } from './secretBox.js';
import { createGroupRouter, createGroupScheduleAction, mayOnGroup, type GroupNetwork } from './groupRoutes.js';
import { createGroupRunner } from './groupRun.js';
import { parseServiceName, parseStartAfter, startAfterProblem } from './groups.js';
import { ServiceNameTakenError, type StartAfterEntry } from './types.js';
import { agentCas as processAgentCas, AgentCaError, currentAgentCa, fetchWithCa, parseAgentCa, type AgentCas } from './agentCa.js';
import { agentTokenAad, agentTokens as processAgentTokens, currentAgentToken, mintAgentToken, type AgentTokens } from './agentToken.js';

const SCHEDULE_ACTIONS = ['restart', 'backup', 'update'];

// Cap on a single file upload; the body is buffered here and again in the agent,
// so an unbounded upload is an out-of-memory crash rather than a slow request.
const MAX_UPLOAD_BYTES = process.env.MAX_UPLOAD_BYTES || '64mb';
// Cap on a folder upload (a tar, PUT /deployments/:id/files/archive). Streamed,
// never held; the agent counts and enforces it too (MAX_ARCHIVE_BYTES there).
const MAX_ARCHIVE_BYTES = Number(process.env.MAX_ARCHIVE_BYTES) > 0 ? Number(process.env.MAX_ARCHIVE_BYTES) : 256 * 1024 * 1024;
const isEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());

// Short id suffix for an auto-generated node id (not security-sensitive).
const randomToken = () => Math.random().toString(36).slice(2, 8);

// Where the (single, local) Node Agent's internal HTTP lives. Multi-node will
// resolve this per node from the registry.
const NODE_AGENT_URL = process.env.NODE_AGENT_URL || 'http://node-agent:9100';

/**
 * Call the Node Agent's internal API, attaching the shared internal token (#169).
 * Every orchestrator → agent request must go through this; a bare `fetch` would be
 * rejected with 401.
 */
export async function agentFetch(url: string, init: RequestInit = {}): Promise<globalThis.Response> {
  // The node's own agent token when it has one (#582), else the shared token.
  const withToken: RequestInit = {
    ...init,
    headers: { ...(init.headers ?? {}), [INTERNAL_TOKEN_HEADER]: await currentAgentToken(url) },
  };
  // An outbound node's agent is reached over its agent link (#416); the request
  // and its internal token are the same, only the connection under them differs.
  const linkedNode = linkNodeOf(url);
  if (linkedNode !== null) return linkFetch(agentLinks, linkedNode, url, withToken);
  // A node with a CA of its own (#608): only a certificate of that CA will do.
  const ca = await currentAgentCa(url);
  if (ca !== null) return fetchWithCa(processAgentCas, ca, url, withToken);
  return fetch(url, withToken);
}

// Where the Billing Bridge's internal HTTP lives (hosted edition only).

/**
 * Whether a server has a live container to act on (#321).
 *
 * Status as well as the id: rows stopped before #321 still carry the id of a
 * container the agent removed, and a stop sent to it was answered "stopping".
 */
function isRunning(detail: DeploymentDetail): detail is DeploymentDetail & { containerId: string; nodeId: string } {
  return detail.status === 'running' && Boolean(detail.containerId) && Boolean(detail.nodeId);
}

/** Decide whether a deployment's container can be streamed from, and which one. */
export function resolveContainerTarget(detail: DeploymentDetail | null): { status: number; error?: string; containerId?: string } {
  if (!detail) return { status: 404, error: 'deployment not found' };
  if (!detail.containerId) return { status: 409, error: 'deployment is not running' };
  return { status: 200, containerId: detail.containerId };
}

// Deployment REST API — the user-facing entry point that turns a server config
// into a running container. Creating a deployment picks a node and emits
// infra.server.start; the Node Agent runs the container and reports back (handled
// by lifecycle.ts).
//
// Authentication (who is calling) comes from auth.ts; authorization (what they
// may do to this server) from accessGuard.ts. Every route under
// /deployments/:id sits behind the guard and declares the permission it needs.

const KEY_START = 'infra.server.start';
const KEY_STOP = 'infra.server.stop';
const KEY_KILL = 'infra.server.kill';
const KEY_RESTART = 'infra.server.restart';

/** The lifecycle commands a caller can send to a server, singly or in bulk (#238). */
export const CONTROL_ACTIONS = ['start', 'stop', 'restart', 'kill'] as const;
export type ControlAction = (typeof CONTROL_ACTIONS)[number];

export const CONTROL_PERMISSION: Record<ControlAction, Permission> = {
  start: 'control.start',
  stop: 'control.stop',
  restart: 'control.restart',
  // The same intent as stop, applied harder (#253).
  kill: 'control.stop',
};

export function isControlAction(value: unknown): value is ControlAction {
  return typeof value === 'string' && (CONTROL_ACTIONS as readonly string[]).includes(value);
}

/** Enough to act on a page of the server list, and a bound on one request's work. */
export const MAX_BULK = 100;

interface ControlOutcome {
  status: number;
  body: unknown;
}

/** One server's answer inside a bulk request — precise enough to say which failed and why. */
export interface BulkResult {
  id: string;
  name?: string;
  ok: boolean;
  status: number;
  error?: string;
}

export type PublishFn = (routingKey: string, envelope: EventEnvelope) => Promise<boolean>;
export type SelectNodeFn = (nodes: NodeRecord[], now: number) => NodeRecord | null;

// Each of these talks to a specific node's agent, so they take that node's
// `agentUrl` — resolved from the owning deployment (#171).
/**
 * Provisions a database container on the owning Node Agent (#109, #490). Returns
 * how its server reaches it (`host`, `port`) and, when exposed, its LAN address.
 */
export type ProvisionDatabaseFn = (req: {
  agentUrl: string;
  engine: string;
  name: string;
  username: string;
  password: string;
  deploymentId: string;
  expose: boolean;
}) => Promise<{ containerId: string; host: string; port: number; lan: { host: string; port: number } | null }>;
export type DeprovisionDatabaseFn = (agentUrl: string, containerId: string) => Promise<void>;

/** Snapshot / restore / delete a container backup on the owning Node Agent. */
export type SnapshotBackupFn = (req: { agentUrl: string; containerId: string; path?: string }) => Promise<Snapshot>;
/** The node no longer has the backup's archive (#339) — a missing thing, not a failed node. */
export class BackupGoneError extends Error {}

export type RestoreBackupFn = (req: { agentUrl: string; containerId: string; ref: string; path: string }) => Promise<void>;
export type RemoveBackupFn = (agentUrl: string, ref: string) => Promise<void>;
/** Stream one backup's tar from its node (#232). */
export type DownloadBackupFn = (agentUrl: string, ref: string) => Promise<globalThis.Response>;

/**
 * Remove everything a deleted server left on its node — containers and the named
 * volumes holding its data (#324). Never an imported host directory: those are
 * the operator's, and the agent only removes volumes labelled as this server's.
 */
export type PurgeDeploymentDataFn = (agentUrl: string, deploymentId: string) => Promise<void>;

/** Moving a server's data between nodes (#234); injectable so tests need no agents. */
export type { MigrationTransport };

/** Ask the owning node whether a newer image exists for a server's tag (#239). */
export type ImageStatusFn = (req: { agentUrl: string; image: string; containerId: string | null; auth?: RegistryAuth }) => Promise<Record<string, unknown>>;

/** A registry login as the agent takes it (dockerode's authconfig). */
export interface RegistryAuth {
  username: string;
  password: string;
  serveraddress: string;
}

/**
 * Disk used on a node (#347): one server's (`deploymentId`) or all of them. The
 * agent measures and caches; this only asks the node that owns the data.
 */
export type DiskUsageFn = (agentUrl: string, deploymentId?: string) => Promise<Record<string, unknown>>;

const defaultDiskUsage: DiskUsageFn = async (agentUrl, deploymentId) => {
  const r = await agentFetch(deploymentId ? `${agentUrl}/deployments/${encodeURIComponent(deploymentId)}/disk` : `${agentUrl}/disk`);
  const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(typeof body.error === 'string' ? body.error : `the node answered ${r.status}`);
  return body;
};

/**
 * Ask the owning node to ask a game server how it is doing (#382). Resolves to
 * the agent's answer as sent — `fromAgentAnswer` decides what it means — and
 * rejects only when the node itself could not be asked.
 */
export type GameQueryFn = (agentUrl: string, protocol: QueryProtocol, hostPort: number, throughProxy?: string) => Promise<unknown>;

const defaultGameQuery: GameQueryFn = async (agentUrl, protocol, hostPort, throughProxy) => {
  const query = new URLSearchParams({ protocol, port: String(hostPort), ...(throughProxy ? { deployment: throughProxy } : {}) });
  // The agent gives the game a couple of seconds; this only bounds a node that hangs.
  const r = await agentFetch(`${agentUrl}/query?${query}`, { signal: AbortSignal.timeout(8_000) });
  const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (r.status === 404) throw new Error('this node’s agent is too old to ask game servers — update it');
  if (!r.ok) throw new Error(typeof body.error === 'string' ? body.error : `the node answered ${r.status}`);
  return body;
};

/** Plan-quota check against the Billing Bridge (hosted). Fails open so billing outages never block infra. */
export type QuotaResource = 'servers' | 'databases';
export type CheckQuotaFn = (userId: string, resource: QuotaResource, current: number) => Promise<{ allowed: boolean; limit: number }>;

export interface ApiDeps {
  repo: Repository;
  publish?: PublishFn;
  selectNode?: SelectNodeFn;
  provisionDatabase?: ProvisionDatabaseFn;
  deprovisionDatabase?: DeprovisionDatabaseFn;
  snapshotBackup?: SnapshotBackupFn;
  restoreBackup?: RestoreBackupFn;
  removeBackup?: RemoveBackupFn;
  downloadBackup?: DownloadBackupFn;
  scheduleActions?: ScheduleActions;
  /** The clock the history routes read (tests pin it). */
  now?: () => number;
  /**
   * The Minecraft versions to offer (#311). Injected so tests never reach
   * Mojang — the default caches, but a suite that fetches over the network is a
   * suite that fails when the network does.
   */
  minecraftVersions?: () => Promise<string[]>;
  /** The versions to offer for a catalogue app; injected for the same reason. */
  appVersions?: (app: AppEntry) => Promise<OfferedVersion[]>;
  /** Docker Hub search and tag lists (imageSearch.ts); injected for the same reason. */
  imageSearch?: (query: string) => Promise<SearchAnswer>;
  imageTags?: (repo: string) => Promise<TagsAnswer>;
  /**
   * Runs the work a new server waits on before its first start — its database.
   * Tests await it; production lets it run after the response, since pulling a
   * database image can outlast a proxy's patience (Cloudflare gives up at 100 s).
   */
  runBeforeStart?: (run: () => Promise<void>) => void;
  /** Host ports other containers publish on a node (its agent's `/ports/in-use`). */
  hostPortsInUse?: (agentUrl: string) => Promise<ExternalPorts>;
  checkQuota?: CheckQuotaFn;
  /** Told after a server is deleted, with the node it was on — the reverse proxies drop its routes (proxyRoutes.ts). */
  onServerDeleted?: (nodeId: string | null) => void;
  /** The owner's plan entitlements (#297); null where none apply (community, or the bridge is down). */
  getEntitlements?: (userId: string) => Promise<Entitlements | null>;
  /** The owner's credit standing (#365); null where none applies (community, or the bridge is down). */
  getStanding?: (userId: string) => Promise<Standing | null>;
  purgeDeploymentData?: PurgeDeploymentDataFn;
  imageStatus?: ImageStatusFn;
  diskUsage?: DiskUsageFn;
  gameQuery?: GameQueryFn;
  /** How long one game status answer is reused (#382); default 10 s. */
  gameQueryTtlMs?: number;
  migrationTransport?: MigrationTransport;
  /** Runs a planned migration; tests await it, production lets it run in the background. */
  runMigration?: (run: () => Promise<void>) => void;
  /** The agent links up right now (#416); the process's own registry by default. */
  links?: LinkRegistry;
  /**
   * Private registry logins: the secret box (null when SECRETS_KEY is missing).
   * Left out (hosted), a server cannot have a login attached.
   */
  registryBox?: SecretBox | null;
  /** Seals the nodes' own agent tokens (#582); null/absent: SECRETS_KEY missing, minting answers 503. */
  agentTokenBox?: SecretBox | null;
  /** The open agent tokens; the process's own registry by default. */
  agentTokens?: AgentTokens;
  /** The CAs of the nodes' agents (#608); the process's own registry by default. */
  agentCas?: AgentCas;
  /** Pulls a server's image with its login before a start (registryPull.ts); injected in tests. */
  ensureImage?: EnsureImage;
  /** The agents' group network routes (container groups); injected so tests reach no agent. */
  groupNetwork?: GroupNetwork;
  /** Runs a group's planned start or stop; tests await it, production lets it run in the background. */
  runGroupJob?: (run: () => Promise<void>) => void;
  /**
   * Handed the group schedule action once the router is built, for the
   * scheduler in index.ts (the group runner lives here, with the controls).
   */
  onGroupScheduleAction?: (run: (groupId: string, action: string) => Promise<void>) => void;
  /** How long one step of a group's start waits (default 120 s) and how often it looks. */
  groupStepTimeoutMs?: number;
  groupPollMs?: number;
}

const defaultGroupNetwork: GroupNetwork = {
  async join(agentUrl, groupId, containerId, alias) {
    const r = await agentFetch(`${agentUrl}/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(containerId)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alias }),
    });
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `its node answered ${r.status}`);
  },
  async leave(agentUrl, groupId, containerId) {
    const r = await agentFetch(`${agentUrl}/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(containerId)}`, { method: 'DELETE' });
    if (!r.ok) throw new Error(`its node answered ${r.status}`);
  },
  async remove(agentUrl, groupId) {
    const r = await agentFetch(`${agentUrl}/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
    if (!r.ok) throw new Error(`its node answered ${r.status}`);
  },
};

// Default quota check: in the community edition everything is allowed (no
// billing); in hosted it asks the Billing Bridge. If the bridge is unreachable
// or errors we fail open — a billing outage must not stop people deploying.
const defaultCheckQuota: CheckQuotaFn = async (userId, resource, current) => {
  if (!isHosted()) return { allowed: true, limit: Infinity };
  try {
    const r = await bridgeFetch(`/billing/${encodeURIComponent(userId)}/quota?resource=${resource}&current=${current}`);
    if (!r.ok) return { allowed: true, limit: Infinity };
    return (await r.json()) as { allowed: boolean; limit: number };
  } catch {
    return { allowed: true, limit: Infinity };
  }
};

/** The port each engine listens on inside its container — how a server reaches its database. */
const DATABASE_PORTS: Record<DatabaseEngine, number> = { mysql: 3306, mariadb: 3306, postgres: 5432 };

// Asks the node which host ports its other containers publish. Fails open: a
// node that cannot answer (or an agent too old to know the route) leaves the
// check to the panel's own allocations, as before, and Docker has the last word.
export const defaultHostPortsInUse = async (agentUrl: string): Promise<ExternalPorts> => {
  try {
    const r = await agentFetch(`${agentUrl}/ports/in-use`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return new Map();
    const list = (await r.json()) as { port?: unknown; container?: unknown }[];
    const out: ExternalPorts = new Map();
    for (const u of Array.isArray(list) ? list : []) {
      if (typeof u?.port === 'number' && Number.isInteger(u.port)) out.set(u.port, typeof u.container === 'string' ? u.container.slice(0, 128) : 'another container');
    }
    return out;
  } catch {
    return new Map();
  }
};

const noopScheduleActions: ScheduleActions = { restart: async () => {}, backup: async () => {}, update: async () => {} };

// Default provisioning talks to the Node Agent's internal database HTTP.
const defaultProvisionDatabase: ProvisionDatabaseFn = async ({ agentUrl, ...spec }) => {
  const r = await agentFetch(`${agentUrl}/databases`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(spec),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? 'database provisioning failed');
  return (await r.json()) as { containerId: string; host: string; port: number; lan: { host: string; port: number } | null };
};

const defaultDeprovisionDatabase: DeprovisionDatabaseFn = async (agentUrl, containerId) => {
  const r = await agentFetch(`${agentUrl}/databases/${encodeURIComponent(containerId)}`, { method: 'DELETE' });
  // Not a database there any more is what the caller wanted; anything else failed.
  if (!r.ok && r.status !== 404) throw new Error((await r.json().catch(() => ({}))).error ?? `the node refused (${r.status})`);
};

const defaultPurgeDeploymentData: PurgeDeploymentDataFn = async (agentUrl, deploymentId) => {
  const r = await agentFetch(`${agentUrl}/deployments/${encodeURIComponent(deploymentId)}/data`, { method: 'DELETE' });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `the node refused (${r.status})`);
};

const defaultImageStatus: ImageStatusFn = async ({ agentUrl, image, containerId, auth }) => {
  if (auth) {
    // With a login: in the body, never in a URL. An agent from before logins
    // answers 404, and is asked the old way — "unknown" rather than an error.
    const r = await agentFetch(`${agentUrl}/images/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ image, containerId, auth }) });
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (r.ok) return body;
    if (r.status !== 404) throw new Error(typeof body.error === 'string' ? body.error : `the node refused (${r.status})`);
  }
  const query = new URLSearchParams({ image, ...(containerId ? { containerId } : {}) });
  const r = await agentFetch(`${agentUrl}/images/status?${query}`);
  const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(typeof body.error === 'string' ? body.error : `the node refused (${r.status})`);
  return body;
};

const defaultMigrationTransport: MigrationTransport = {
  async listVolumes(agentUrl, deploymentId) {
    const r = await agentFetch(`${agentUrl}/deployments/${encodeURIComponent(deploymentId)}/volumes`);
    if (!r.ok) throw new Error(`the source node could not list the server's volumes (${r.status})`);
    return (await r.json()) as { path: string }[];
  },
  async copyVolume(fromUrl, toUrl, deploymentId, path, image) {
    const query = new URLSearchParams({ path, image });
    const id = encodeURIComponent(deploymentId);
    const source = await agentFetch(`${fromUrl}/deployments/${id}/volumes/export?${query}`);
    if (!source.ok || !source.body) throw new Error(`the source node could not export ${path} (${source.status})`);
    // Streamed straight through: a world of several gigabytes is never held here.
    const target = await agentFetch(`${toUrl}/deployments/${id}/volumes/import?${query}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/x-tar' },
      body: source.body,
      duplex: 'half',
    } as RequestInit);
    if (!target.ok) {
      const body = (await target.json().catch(() => ({}))) as { error?: string };
      throw new Error(`the target node could not import ${path}: ${body.error ?? target.status}`);
    }
  },
  async removeVolume(agentUrl, deploymentId, path) {
    await agentFetch(`${agentUrl}/deployments/${encodeURIComponent(deploymentId)}/volumes?${new URLSearchParams({ path })}`, { method: 'DELETE' });
  },
  async copyBackup(fromUrl, toUrl, ref) {
    const source = await agentFetch(`${fromUrl}/backups/${encodeURIComponent(ref)}/download`);
    if (!source.ok || !source.body) throw new Error(`backup ${ref} could not be read from the source node (${source.status})`);
    const target = await agentFetch(`${toUrl}/backups/${encodeURIComponent(ref)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/x-tar' },
      body: source.body,
      duplex: 'half',
    } as RequestInit);
    if (!target.ok) throw new Error(`backup ${ref} could not be stored on the target node (${target.status})`);
  },
  async removeBackupFile(agentUrl, ref) {
    const r = await agentFetch(`${agentUrl}/backups/${encodeURIComponent(ref)}?localOnly=true`, { method: 'DELETE' });
    if (!r.ok && r.status !== 404) throw new Error(`the node refused (${r.status})`);
  },
  async purge(agentUrl, deploymentId) {
    await defaultPurgeDeploymentData(agentUrl, deploymentId);
  },
};

const defaultSnapshotBackup: SnapshotBackupFn = async ({ agentUrl, ...spec }) => {
  const r = await agentFetch(`${agentUrl}/backups`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec) });
  if (r.status === 404) throw new BackupPathMissingError((await r.json().catch(() => ({}))).error ?? 'nothing to back up at that path');
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? 'backup failed');
  return (await r.json()) as Snapshot;
};

const defaultRestoreBackup: RestoreBackupFn = async ({ agentUrl, ...spec }) => {
  const r = await agentFetch(`${agentUrl}/backups/restore`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec) });
  if (r.status === 404) throw new BackupGoneError((await r.json().catch(() => ({}))).error ?? 'the backup archive is missing');
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? 'restore failed');
};

const defaultRemoveBackup: RemoveBackupFn = async (agentUrl, ref) => {
  // Retention deletes through here (#232), so a refusal has to be an error: a
  // backup whose file survived must not have its record dropped.
  const r = await agentFetch(`${agentUrl}/backups/${ref}`, { method: 'DELETE' });
  if (!r.ok && r.status !== 404) throw new Error((await r.json().catch(() => ({}))).error ?? `the node refused (${r.status})`);
};

const defaultDownloadBackup: DownloadBackupFn = (agentUrl, ref) => agentFetch(`${agentUrl}/backups/${encodeURIComponent(ref)}/download`);

/**
 * Why this server's heap will not fit its memory cap, or null when it does (#271).
 *
 * Silent when anything is unknown: no cap set, a node that has not reported its
 * RAM, an egg with no heap variable, or a value that is not a memory size. A
 * guess would refuse valid configurations, and this is a hard failure path.
 */
function heapProblemFor(
  spec: { type: string; env: Record<string, string> },
  limits: ResourceLimits | undefined,
  node: NodeRecord
): string | null {
  const egg = getEgg(spec.type);
  if (!egg?.memoryVariable) return null;

  const heapMb = parseMemoryMb(spec.env[egg.memoryVariable] ?? '');
  if (heapMb == null) return null;

  const capMb = containerMemoryMb(limits, node.ramTotalMb);
  if (capMb == null) return null;

  return heapBudgetProblem({ heapMb, capMb });
}

function userIdOf(req: Request): string {
  return principalOf(req).id;
}

export function createApiRouter(deps: ApiDeps): Router {
  const { repo } = deps;
  const publish = deps.publish ?? publishRabbitEvent;
  const selectNode = deps.selectNode ?? defaultSelectNode;
  const minecraftVersions = deps.minecraftVersions ?? getMinecraftVersions;
  const appVersions = deps.appVersions ?? ((app: AppEntry) => getImageVersions(app.id, app.versions));
  const imageSearch = deps.imageSearch ?? ((query: string) => searchDockerHub(query));
  const imageTags = deps.imageTags ?? ((repo: string) => dockerHubTags(repo));
  const hostPortsInUse = deps.hostPortsInUse ?? defaultHostPortsInUse;
  const externalPortsOn = async (nodeId: string) => hostPortsInUse(await agentUrlFor(nodeId));
  const runBeforeStart =
    deps.runBeforeStart ??
    ((run: () => Promise<void>) => {
      void run().catch((err) => console.error('[orchestrator] preparing a new server crashed:', err));
    });
  const provisionDatabase = deps.provisionDatabase ?? defaultProvisionDatabase;
  const deprovisionDatabase = deps.deprovisionDatabase ?? defaultDeprovisionDatabase;
  const snapshotBackup = deps.snapshotBackup ?? defaultSnapshotBackup;
  const restoreBackup = deps.restoreBackup ?? defaultRestoreBackup;
  const removeBackup = deps.removeBackup ?? defaultRemoveBackup;
  const downloadBackup = deps.downloadBackup ?? defaultDownloadBackup;
  const scheduleActions = deps.scheduleActions ?? noopScheduleActions;
  const historyNow = deps.now ?? Date.now;
  const checkQuota = deps.checkQuota ?? defaultCheckQuota;
  const getEntitlements = deps.getEntitlements ?? ((userId: string) => fetchEntitlements(userId));
  const getStanding = deps.getStanding ?? ((userId: string) => fetchStanding(userId));
  const purgeDeploymentData = deps.purgeDeploymentData ?? defaultPurgeDeploymentData;
  const imageStatus = deps.imageStatus ?? defaultImageStatus;
  const diskUsage = deps.diskUsage ?? defaultDiskUsage;
  const gameQuery = deps.gameQuery ?? defaultGameQuery;
  const gameQueryCache = createQueryCache({ ttlMs: deps.gameQueryTtlMs });
  const migrationTransport = deps.migrationTransport ?? defaultMigrationTransport;
  const links = deps.links ?? agentLinks;
  const nodeAgentTokens = deps.agentTokens ?? processAgentTokens;
  const agentTokenBox = deps.agentTokenBox ?? null;
  const nodeAgentCas = deps.agentCas ?? processAgentCas;
  const ensureImage = deps.ensureImage ?? createEnsureImage({ repo, box: deps.registryBox ?? null, fetch: agentFetch });
  const runMigration =
    deps.runMigration ??
    ((run: () => Promise<void>) => {
      void run().catch((err) => console.error('[orchestrator] migration crashed:', err));
    });
  const router = Router();
  // Routes under `/deployments/<word>` that are not a server id must be matched
  // before the per-server guard (#238); mounting this first guarantees it.
  const bulkRouter = Router();
  router.use(bulkRouter);

  const emit = (routingKey: string, event: NexusInfraEvent) =>
    publish(routingKey, buildEnvelope('orchestrator', event));

  /**
   * Why `credentialId` may not be attached to a server pulling `image`, or null.
   * Attaching or changing a login needs `registries.use`; keeping one does not (R6).
   */
  const registryLoginProblem = async (req: Request, credentialId: unknown, image: string): Promise<{ status: number; error: string } | null> => {
    if (deps.registryBox === undefined) return { status: 400, error: 'this panel does not offer registry logins' };
    if (typeof credentialId !== 'string' || !credentialId) return { status: 400, error: 'registryCredentialId must be a login id or null' };
    if (!holdsPlatformPermission(principalOf(req), 'registries.use')) return { status: 403, error: 'your account may not attach registry logins' };
    if (!deps.registryBox) return { status: 503, error: 'SECRETS_KEY is not set, so the panel cannot use registry logins' };
    const credential = await repo.getCredential(credentialId);
    if (!credential) return { status: 400, error: 'no such registry login' };
    if (!credentialFits(credential, image)) return { status: 400, error: `the login ${credential.label} is for ${credential.host}, not for this image's registry` };
    return null;
  };

  /** A server's login, opened for one call to its agent; undefined when it has none or it cannot be opened. */
  const registryAuthFor = async (credentialId: string | null | undefined): Promise<RegistryAuth | undefined> => {
    if (!credentialId || !deps.registryBox) return undefined;
    const credential = await repo.getCredential(credentialId);
    const password = credential ? openCredentialSecret(deps.registryBox, credential) : null;
    return credential && password !== null ? { username: credential.username, password, serveraddress: credential.host } : undefined;
  };

  /** Pull a server's image with its login before it starts; on failure, the server is marked failed with the reason. */
  const pullBeforeStart = async (deploymentId: string, nodeId: string, config: Pick<ServerConfigRecord, 'dockerImage' | 'registryCredentialId'>): Promise<boolean> => {
    if (!config.registryCredentialId) return true;
    try {
      await ensureImage({ agentUrl: await agentUrlFor(nodeId), deploymentId, image: config.dockerImage, registryCredentialId: config.registryCredentialId });
      return true;
    } catch (err) {
      const reason = err instanceof RegistryPullError ? err.message : 'the image could not be pulled';
      if (!(err instanceof RegistryPullError)) console.error('[orchestrator] pulling with a registry login crashed:', err);
      await repo.appendDeploymentEvent(deploymentId, 'failed', `could not pull its image: ${reason}`);
      await repo.updateDeploymentStatus(deploymentId, { status: 'failed' });
      return false;
    }
  };

  // The databases an account has across all of its servers, for its plan's quota.
  const databaseCountOf = async (userId: string): Promise<number> => {
    let count = 0;
    for (const d of await repo.listDeployments()) if (d.userId === userId) count += (await repo.listDatabases(d.id)).length;
    return count;
  };

  // Which agent owns this deployment (#171). Falls back to NODE_AGENT_URL when the
  // node advertises no URL, so single-node setups are unaffected.
  const agentUrlFor = async (nodeId: string | null): Promise<string> => {
    if (!nodeId) return resolveAgentUrl(null, NODE_AGENT_URL);
    const node = (await repo.listNodes()).find((n) => n.id === nodeId);
    return resolveAgentUrl(node, NODE_AGENT_URL);
  };

  /**
   * An administrator's "Continue anyway" for explicit ports outside a node's
   * range (#520). Only the range: a port that is taken stays refused. The
   * answer is the flag to pass on, or the refusal to send.
   */
  const portRangeOverride = (req: Request, value: unknown): { allow: boolean } | { status: 400 | 403; error: string } => {
    if (value === undefined || value === false) return { allow: false };
    if (value !== true) return { status: 400, error: 'allowPortsOutsideRange must be true or false' };
    if (!canOnPlatform(principalOf(req).platformRole, 'ports.outsideRange')) return { status: 403, error: "only a platform administrator may use ports outside a node's port range" };
    return { allow: true };
  };
  /** A port refusal as the panel needs it: the sentence, and for the range alone the code and ports it offers to override. */
  const portRefusal = (plan: Extract<PortPlan, { ok: false }>) => ({ error: plan.error, ...(plan.code ? { code: plan.code, ports: plan.ports } : {}) });
  /** Who let ports outside the range through, in the activity log. */
  const logOutsideRange = async (req: Request, deploymentId: string, node: NodeRecord, ports: number[]) => {
    const range = rangeOf(node);
    if (!ports.length || !range) return;
    const me = await repo.getUser(principalOf(req).id);
    await repo.appendDeploymentEvent(deploymentId, 'ports-outside-range', `${outsideRangeError(ports, range).replace("this node's", `${node.name}'s`)}, allowed by ${me?.displayName || me?.email || principalOf(req).id}`);
  };

  const STOP_TIMEOUT_ERROR = `stopTimeoutSec must be whole seconds from 1 to ${STOP_TIMEOUT_MAX_SEC}, or null for Docker's default`;

  // A server's detail with its environment as this caller may see it: values
  // with `server.edit`, otherwise only the names (envVars.ts). Also says which
  // variables a catalogue app keeps for itself, so the panel can lock them.
  const withEnvFor = (detail: DeploymentDetail, seesValues: boolean) => {
    const { env, secretEnvKeys, ...rest } = detail;
    return { ...rest, ...envFor(env, secretEnvKeys, seesValues), lockedEnvKeys: appLockedKeys(detail.type, env) };
  };

  // Create a deployment: persist config, place it on the least-loaded node, and
  // command the agent to start it.
  router.post('/deployments', requirePlatformPermission('servers.create'), async (req: Request, res: Response) => {
    const { name, dockerImage, ports, env, secretEnvKeys, stopTimeoutSec, resourceLimits, autoRestart, type, nodeId, eggId, eggValues, dataPath, persistPaths, appId, appVersion, hostPort, database, allowPortsOutsideRange, registryCredentialId, run, groupId, serviceName, startAfter } = req.body ?? {};
    const override = portRangeOverride(req, allowPortsOutsideRange);
    if ('error' in override) return res.status(override.status).json({ error: override.error });
    if (typeof name !== 'string' || !name) {
      return res.status(400).json({ error: 'name is required' });
    }

    // Deploying from an egg (#231): the recipe decides the image, ports and
    // environment, so anything the caller sent for those is ignored rather than
    // merged. An egg that could be overridden would be a suggestion, not a recipe
    // — you could run any image at all and still be labelled a Minecraft server.
    let spec: { dockerImage: string; ports: Record<string, string>; env: Record<string, string>; type: string; dataPath?: string };
    // Kept in scope past the branch: the heap is derived from the memory cap
    // below (#308), and only the egg knows which variable the heap is.
    let egg: Egg | null = null;
    // A database the new server gets before its first start, from the wizard's
    // "Add a database" (or because the app needs one).
    let databaseEngine: DatabaseEngine | null = null;
    let databaseCreds: ReturnType<typeof generateDatabaseCredentials> | null = null;
    let appPersist: string[] = [];
    if (database !== undefined && database !== null) {
      const engine = (database as { engine?: unknown }).engine;
      if (!isDatabaseEngine(engine)) return res.status(400).json({ error: 'database.engine must be mysql, mariadb or postgres' });
      if (appId === undefined) return res.status(400).json({ error: 'a database can be added at creation for a catalogue app only — add one from the Databases tab' });
      databaseEngine = engine;
    }
    if (appId !== undefined) {
      // From the app catalogue: like an egg, the entry decides the image, port,
      // data directories and variables; the caller picks a version and a port.
      if (eggId !== undefined) return res.status(400).json({ error: 'name an egg or an app, not both' });
      const app = typeof appId === 'string' ? getApp(appId) : null;
      if (!app) return res.status(400).json({ error: `unknown app ${String(appId)}` });
      if (app.database?.required && !databaseEngine) databaseEngine = app.database.engines[0];
      if (databaseEngine) databaseCreds = generateDatabaseCredentials(name, []);
      try {
        const built = buildAppDeployment(app, {
          tag: appVersion,
          hostPort,
          database: databaseEngine && databaseCreds
            ? { engine: databaseEngine, host: databaseCreds.name, port: DATABASE_PORTS[databaseEngine], name: databaseCreds.name, user: databaseCreds.username, password: databaseCreds.password }
            : null,
        });
        spec = { dockerImage: built.dockerImage, ports: built.ports, env: built.env, type: built.type };
        appPersist = built.persistPaths;
      } catch (err) {
        if (err instanceof AppValidationError) return res.status(400).json({ error: err.message });
        throw err;
      }
    } else if (eggId !== undefined) {
      if (typeof eggId !== 'string') return res.status(400).json({ error: 'eggId must be a string' });
      egg = getEgg(eggId);
      if (!egg) return res.status(400).json({ error: `unknown egg ${eggId}` });
      try {
        const built = buildEggDeployment(egg, (eggValues ?? {}) as Record<string, string>, ports as Record<string, string> | undefined);
        // Reached by a domain, so nothing is published. Only Minecraft can be: no
        // other game says which name a player typed.
        if (hostPort === 'none' && egg.query?.protocol !== 'minecraft') return res.status(400).json({ error: `${egg.name} needs a port: it cannot be reached by a domain alone` });
        spec = { dockerImage: built.dockerImage, ports: hostPort === 'none' ? {} : built.ports, env: built.env, type: egg.id, dataPath: built.dataPath };
      } catch (err) {
        // The egg names the field as the person saw it, so pass the message through.
        if (err instanceof EggValidationError) return res.status(400).json({ error: err.message });
        throw err;
      }
    } else {
      if (typeof dockerImage !== 'string' || !dockerImage) {
        return res.status(400).json({ error: 'dockerImage is required when no egg is given' });
      }
      const parsedEnv = parseEnv(env ?? {});
      if (!parsedEnv.ok) return res.status(400).json({ error: parsedEnv.error });
      spec = {
        dockerImage,
        ports: ports ?? {},
        env: parsedEnv.env,
        type: typeof type === 'string' ? type : 'generic',
      };
    }

    // How long it gets to shut down when stopped (shared stopTimeout.ts).
    const stopTimeout = stopTimeoutSec === undefined ? null : parseStopTimeout(stopTimeoutSec);
    if (stopTimeout === undefined) return res.status(400).json({ error: STOP_TIMEOUT_ERROR });

    // Which variables the panel masks: the ones asked for, plus generated and
    // database passwords, which are secret whether anyone thought to say so.
    let secretKeys = startingSecretKeys(spec);
    if (secretEnvKeys !== undefined) {
      const parsed = parseSecretKeys(secretEnvKeys, spec.env);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      secretKeys = [...new Set([...secretKeys, ...parsed.keys])];
    }

    // Directories to keep across restarts beyond the egg's own (#324).
    let extraPersist: string[] = appPersist;
    if (persistPaths !== undefined) {
      const parsed = parsePersistPaths(persistPaths);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      extraPersist = [...new Set([...appPersist, ...parsed.paths])];
    }

    // Command, entrypoint, user, working directory, healthcheck (shared runOptions.ts).
    const runOptions = parseRunOptions(run);
    if (!runOptions.ok) return res.status(400).json({ error: runOptions.error });

    // Straight into a container group (groupRoutes.ts): the group's owner adds a
    // server on the group's node, under a service name of its own there.
    let membership: { groupId: string; nodeId: string; serviceName: string; startAfter: StartAfterEntry[]; groupEnv: Record<string, string> } | null = null;
    if (groupId !== undefined && groupId !== null && groupId !== '') {
      const group = typeof groupId === 'string' ? await repo.getGroup(groupId) : null;
      const memberIds = group ? (await repo.listDeployments()).filter((d) => d.groupId === group.id).map((d) => d.id) : [];
      const principal = principalOf(req);
      if (!group || !(await mayOnGroup(repo, principal, group, memberIds.map((id) => ({ id })), 'server.view'))) return res.status(404).json({ error: 'group not found' });
      if (group.userId !== principal.id) return res.status(403).json({ error: "a group's servers all belong to its owner — only they add new ones" });
      if (!(await mayOnGroup(repo, principal, group, memberIds.map((id) => ({ id })), 'server.edit'))) return res.status(403).json({ error: 'adding to a group needs server.edit on every server in it' });
      if (typeof nodeId === 'string' && nodeId && nodeId !== group.nodeId) return res.status(400).json({ error: "a group's servers all run on its node" });
      const service = parseServiceName(serviceName);
      if ('error' in service) return res.status(400).json({ error: service.error });
      const order = parseStartAfter(startAfter);
      if ('error' in order) return res.status(400).json({ error: order.error });
      const members = (await Promise.all(memberIds.map((id) => repo.getDeployment(id)))).filter((d): d is DeploymentDetail => d !== null);
      if (members.some((m) => m.serviceName === service.serviceName)) return res.status(409).json({ error: new ServiceNameTakenError(service.serviceName).message });
      const problem = startAfterProblem({ id: '', serviceName: service.serviceName }, order.startAfter, members);
      if (problem) return res.status(400).json({ error: problem });
      membership = { groupId: group.id, nodeId: group.nodeId, serviceName: service.serviceName, startAfter: order.startAfter, groupEnv: group.env };
    }

    // Enforce the plan's server quota (hosted edition; no-op in community).
    const userId = userIdOf(req);
    const currentServers = (await repo.listDeployments()).filter((d) => d.userId === userId).length;
    const serverQuota = await checkQuota(userId, 'servers', currentServers);
    if (!serverQuota.allowed) {
      return res.status(409).json({ error: `server quota reached for your plan (max ${serverQuota.limit})` });
    }
    if (databaseEngine) {
      const dbQuota = await checkQuota(userId, 'databases', await databaseCountOf(userId));
      if (!dbQuota.allowed) return res.status(409).json({ error: `database quota reached for your plan (max ${dbQuota.limit})` });
    }

    // Creating a server starts it, and starting needs credit (#365).
    const noCredit = creditProblem(await getStanding(userId));
    if (noCredit) return res.status(402).json({ error: noCredit });

    // Placement: a pinned node is honoured, anything else is least-loaded (#254).
    // Pinning is a deliberate choice — an unknown or unhealthy target is refused
    // rather than quietly reassigned, which is what made the picker a no-op.
    const nodes = await repo.listNodes();
    let node: NodeRecord | null;
    const pinnedId = membership ? membership.nodeId : nodeId;
    if (typeof pinnedId === 'string' && pinnedId) {
      const nodeId = pinnedId;
      const pinned = nodes.find((n) => n.id === nodeId);
      if (!pinned) return res.status(400).json({ error: `unknown node ${nodeId}` });
      if (nodeHealth(pinned, Date.now()) !== 'healthy') {
        return res.status(409).json({ error: `node ${nodeId} is not healthy` });
      }
      if (pinned.maintenance) {
        return res.status(409).json({ error: `node ${nodeId} is in maintenance` });
      }
      node = pinned;
    } else {
      node = selectNode(nodes, Date.now());
    }
    if (!node) {
      return res.status(503).json({ error: 'No healthy node available to place the deployment' });
    }

    // Importing an existing directory (#268). Platform-admin only: a bind mount is
    // a host-escape primitive, and a per-server role must never be able to point
    // one anywhere. The *node* decides whether the path is allowed — it is the only
    // process that can see its own filesystem — and it checks again at start.
    let importedPath: string | null = null;
    if (dataPath !== undefined && dataPath !== null && dataPath !== '') {
      if (!canOnPlatform(principalOf(req).platformRole, 'servers.importDirectory')) {
        return res.status(403).json({ error: 'only a platform administrator may import a directory' });
      }
      if (!spec.dataPath) {
        return res.status(400).json({ error: 'importing a directory needs an egg, which decides where it is mounted' });
      }
      try {
        const agentUrl = await agentUrlFor(node.id);
        const r = await agentFetch(`${agentUrl}/imports/resolve`, asJson('POST', { path: dataPath }));
        const body = (await r.json().catch(() => ({}))) as { path?: string; error?: string };
        if (!r.ok) return res.status(400).json({ error: body.error ?? 'the node refused that directory' });
        importedPath = body.path ?? String(dataPath);
      } catch {
        return res.status(502).json({ error: 'node agent unreachable' });
      }
    }

    // The container cap and the JVM heap are two settings for the same physical
    // RAM (#271). The kernel enforces the cap absolutely and the JVM commits its
    // heap, so a heap that does not fit is not a slow server — it is a container
    // killed mid-save, reported only as "crashed". Checked here because the cap is
    // a percentage of *this* node, so the answer needs the node.
    const limits: ResourceLimits = resourceLimits && typeof resourceLimits === 'object' ? resourceLimits : {};

    // The heap follows the cap unless somebody asked for a specific one (#308).
    // Two fields for one pool of memory is the same question in two units, and
    // the defaults collided: 50% of a 4 GB node is a 2048 MB cap, against a `2G`
    // heap default that needs ~2560 MB — so an untouched form was refused on a
    // small node and accepted on a large one.
    //
    // Derived server-side rather than in the form, so a caller that skips the
    // panel gets a heap that fits too. That is why eggs.ts validates here at all.
    if (egg?.memoryVariable) {
      const askedFor = (eggValues as Record<string, string> | undefined)?.[egg.memoryVariable];
      const derived = derivedHeapMb(containerMemoryMb(limits, node.ramTotalMb), askedFor);
      if (derived != null) spec.env[egg.memoryVariable] = formatHeapMb(derived);
    }

    const heapProblem = heapProblemFor(spec, limits, node);
    if (heapProblem) return res.status(400).json({ error: heapProblem });

    // The plan's memory (#297), measured on the node the server lands on: a
    // percentage cap is only a number of megabytes once the node is known.
    const entitlements = await getEntitlements(userId);
    if (entitlements) {
      const usage = usageFor(userId, await repo.listDeployments(), nodes, 0);
      const planProblem = ramProblem(entitlements, usage, committedRamMb(limits, node.ramTotalMb));
      if (planProblem) return res.status(409).json({ error: planProblem });
    }

    // Host ports on this node (#233): `auto` resolved from its pool, and a port
    // another server here already holds refused by name, instead of a start
    // that fails on the bind.
    const external = await externalPortsOn(node.id);
    const portsNamed = Object.keys((ports as Record<string, string> | undefined) ?? {}).length > 0;
    if (egg && !portsNamed && hostPort !== 'none') spec.ports = await gamePorts(repo, node, spec.ports, external);
    const portPlan = await checkPorts(repo, node, spec.ports, undefined, external, { allowOutsideRange: override.allow });
    if (!portPlan.ok) return res.status(portPlan.status).json(portRefusal(portPlan));
    spec.ports = portPlan.ports;

    // A private registry's login to pull the image with: the image is final here.
    const loginId = registryCredentialId === undefined || registryCredentialId === null || registryCredentialId === '' ? null : registryCredentialId;
    if (loginId !== null) {
      const problem = await registryLoginProblem(req, loginId, spec.dockerImage);
      if (problem) return res.status(problem.status).json({ error: problem.error });
    }

    let config: ServerConfigRecord;
    try {
      config = await repo.createServerConfig({
        userId,
        name,
        run: runOptions.value,
        ...(membership ? { groupId: membership.groupId, serviceName: membership.serviceName, startAfter: membership.startAfter } : {}),
        dataPath: importedPath,
        persistPaths: extraPersist,
        dockerImage: spec.dockerImage,
        ports: spec.ports,
        env: spec.env,
        secretEnvKeys: secretKeys,
        stopTimeoutSec: stopTimeout,
        resourceLimits: limits,
        autoRestart: Boolean(autoRestart),
        type: spec.type,
        registryCredentialId: loginId as string | null,
      });
    } catch (err) {
      // Another server took the name between the check and the write.
      if (err instanceof ServiceNameTakenError) return res.status(409).json({ error: err.message });
      throw err;
    }
    const deployment = await repo.createDeployment(config.id, node.id);
    const allocated = await allocatePorts(repo, deployment.id, node, config.ports, external, { allowOutsideRange: override.allow });
    if (!allocated.ok) {
      // Lost a race for a port between the check and the write.
      await repo.deleteDeployment(deployment.id);
      return res.status(allocated.status).json(portRefusal(allocated));
    }
    await repo.appendDeploymentEvent(deployment.id, 'created', `placed on node ${node.id}`);
    await logOutsideRange(req, deployment.id, node, allocated.outsideRange);

    await emit('infra.deployment.created', { type: 'deployment.created', payload: { deploymentId: deployment.id, userId: config.userId, resourceLimits: config.resourceLimits } });
    const start = () =>
      emit(KEY_START, { type: 'server.start', payload: startCommandFor(membership ? { ...config, groupEnv: membership.groupEnv } : config, deployment.id, node.id) });

    if ((databaseEngine && databaseCreds) || config.registryCredentialId) {
      // The database first: the server joins its network when it starts (#490),
      // and an app that finds no database on its first start may set itself up
      // without one. The variables already name it, so nothing is stored twice.
      // Then a private image is pulled with its login, which a start command
      // must never carry.
      const engine = databaseEngine;
      const creds = databaseCreds;
      const placedOn = node.id;
      runBeforeStart(async () => {
        if (engine && creds) {
          try {
            const made = await provisionDatabase({ agentUrl: await agentUrlFor(placedOn), engine, ...creds, deploymentId: deployment.id, expose: false });
            await repo.createDatabase({ deploymentId: deployment.id, engine, ...creds, host: made.host, port: made.port, lanHost: null, lanPort: null, containerId: made.containerId });
            await repo.appendDeploymentEvent(deployment.id, 'database', `${engine} database ${creds.name} ready`);
          } catch (err) {
            const reason = err instanceof Error ? err.message : 'database provisioning failed';
            await repo.appendDeploymentEvent(deployment.id, 'failed', `its database could not be made: ${reason}`);
            await repo.updateDeploymentStatus(deployment.id, { status: 'failed' });
            return;
          }
        }
        // Gone while the database was being made or the image pulled: nothing to start.
        if (!(await repo.getDeployment(deployment.id))) return;
        if (!(await pullBeforeStart(deployment.id, placedOn, config))) return;
        if (await repo.getDeployment(deployment.id)) await start();
      });
    } else {
      await start();
    }

    const detail = await repo.getDeployment(deployment.id);
    return res.status(201).json(detail && withEnvFor(detail, true));
  });

  // Scoped to what the caller may see: their own servers plus the ones shared
  // with them. A platform administrator sees the whole installation.
  /**
   * The servers this caller may see, filtered and paged (#237).
   *
   * Answers an envelope — `{ items, total, limit, offset }` — rather than a bare
   * array. A page of rows with no count beside it cannot tell a caller there is
   * more, and a list that silently returns the first 25 of 200 is worse than the
   * unbounded list it replaced.
   */
  router.get('/deployments', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    const filter = parseFilter(req.query as Record<string, unknown>);
    const page = parsePage(req.query as Record<string, unknown>);

    if (canOnPlatform(principal.platformRole, 'servers.all.manage')) {
      const all = (await repo.listDeployments()).map((d) => ({ ...d, role: 'owner' as const }));
      return res.json(pageOf(all, filter, page));
    }

    const caller = await repo.getUser(principal.id);
    if (!caller) return res.json({ items: [], total: 0, limit: page.limit, offset: page.offset });

    // Filter and cut the page *before* resolving roles: role resolution is two
    // reads per row, and doing it for rows nobody is about to see is the kind of
    // work that makes a list slow exactly when it is already long.
    // An observer sees every server, each with whatever role it resolves to
    // (a viewer's, unless something was shared with them).
    const visible = canOnPlatform(principal.platformRole, 'servers.all.view') ? await repo.listDeployments() : await repo.listDeploymentsForUser(caller);
    const selected = pageOf(visible, filter, page);

    // Each row carries the caller's role so the panel can offer only the actions
    // that will actually succeed (#178).
    const items = await Promise.all(
      selected.items.map(async (d) => {
        const share = await repo.getSubuserFor(d.id, caller.email);
        return {
          ...d,
          role: resolveRole({
            principal,
            ownerId: d.userId,
            teamId: d.teamId,
            grant: share?.status === 'active' && share.userId === principal.id ? share : null,
            membership: await teamStandingOn(repo, d.teamId, principal.id),
          }),
        };
      })
    );
    return res.json({ ...selected, items });
  });

  // Everything addressing one server passes through the guard, so a route added
  // below is protected by default; it only has to declare what it needs.
  router.use('/deployments/:id', accessGuard(repo));
  // Attaching a server to a team sits behind the same guard (#177).
  router.use(createServerTeamRouter({ repo }));

  router.get('/deployments/:id', requirePermission('server.view'), async (req: Request, res: Response) => {
    const { deployment, role } = accessOf(req);
    const portAllocations = (await repo.listPortAllocations({ deploymentId: deployment.id })).map((a) => ({ port: a.port, primary: a.primary }));
    // Values only for who may change them: a viewer gets the names (envVars.ts).
    res.json({ ...withEnvFor(deployment, can(role, 'server.edit')), role, migrating: isMigrating(deployment.id), portAllocations });
  });

  // Which of the server's ports the Network tab shows first (#233).
  router.put('/deployments/:id/ports/primary', requirePermission('server.edit'), async (req: Request, res: Response) => {
    const port = Number(req.body?.port);
    if (!Number.isInteger(port)) return res.status(400).json({ error: 'port must be one of this server\'s ports' });
    if (!(await repo.setPrimaryPort(req.params.id, port))) return res.status(404).json({ error: `this server holds no port ${port}` });
    return res.json({ port });
  });

  // Change an existing server's configuration (#220). Before this a server was
  // frozen at creation: correcting a typo in a name meant deleting it, and its
  // databases, backups, schedules and subusers went with it.
  //
  // Deliberately does not touch the running container. A config change that
  // silently restarted someone's server would be a worse surprise than one that
  // waits; the panel says the change lands on the next start.
  router.patch('/deployments/:id', requirePermission('server.edit'), async (req: Request, res: Response) => {
    const { name, dockerImage, ports, env, secretEnvKeys, stopTimeoutSec, resourceLimits, autoRestart, eggValues, persistPaths, allowPortsOutsideRange, registryCredentialId, run } = req.body ?? {};
    const patch: UpdateServerConfigInput = {};
    const override = portRangeOverride(req, allowPortsOutsideRange);
    if ('error' in override) return res.status(override.status).json({ error: override.error });

    const existing = await repo.getDeploymentConfig(req.params.id);
    if (!existing) return res.status(404).json({ error: 'deployment not found' });
    const egg = getEgg(existing.type);

    // A server created from an egg is edited through that egg (#272), so the same
    // rules apply as at creation: unknown keys dropped, values validated by the
    // name the person saw, fixedEnv untouchable. Editing it as a free-form env
    // object made the egg advisory the moment the server existed.
    if (eggValues !== undefined) {
      if (!egg) return res.status(400).json({ error: 'this server was not created from an egg' });
      try {
        // Merge over what is stored, so an untouched variable keeps its value
        // rather than silently reverting to the egg's default.
        const merged = { ...existing.env, ...((eggValues ?? {}) as Record<string, string>) };
        patch.env = buildEggDeployment(egg, merged, existing.ports).env;
      } catch (err) {
        if (err instanceof EggValidationError) return res.status(400).json({ error: err.message });
        throw err;
      }
    }

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'name cannot be empty' });
      patch.name = name.trim();
    }
    if (dockerImage !== undefined) {
      if (typeof dockerImage !== 'string' || !dockerImage.trim()) return res.status(400).json({ error: 'dockerImage cannot be empty' });
      patch.dockerImage = dockerImage.trim();
    }
    const isRecord = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
    if (ports !== undefined) {
      if (!isRecord(ports)) return res.status(400).json({ error: 'ports must be an object' });
      patch.ports = ports as Record<string, string>;
    }
    if (env !== undefined) {
      const parsed = parseEnv(env);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      // A catalogue app's generated secrets and database variables stay as they
      // were made: changing them would not change the database, only break it.
      const locked = lockedKeyProblem(existing.env, parsed.env, appLockedKeys(existing.type, existing.env));
      if (locked) return res.status(400).json({ error: locked });
      patch.env = parsed.env;
    }
    if (resourceLimits !== undefined) {
      if (!isRecord(resourceLimits)) return res.status(400).json({ error: 'resourceLimits must be an object' });
      patch.resourceLimits = resourceLimits as ServerConfigRecord['resourceLimits'];
    }
    if (autoRestart !== undefined) patch.autoRestart = Boolean(autoRestart);
    if (persistPaths !== undefined) {
      const parsed = parsePersistPaths(persistPaths);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      patch.persistPaths = parsed.paths;
    }
    if (stopTimeoutSec !== undefined) {
      const parsed = parseStopTimeout(stopTimeoutSec);
      if (parsed === undefined) return res.status(400).json({ error: STOP_TIMEOUT_ERROR });
      patch.stopTimeoutSec = parsed;
    }
    // Replaced whole, like resourceLimits; applies on the next start.
    if (run !== undefined) {
      const parsed = parseRunOptions(run);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      // A member others wait on to be healthy keeps a healthcheck, or their wait could never end.
      if (existing.groupId && existing.serviceName && !hasHealthcheck(parsed.value)) {
        const waiting = (await repo.listDeployments()).filter((d) => d.groupId === existing.groupId && d.id !== req.params.id);
        for (const w of waiting) {
          const detail = await repo.getDeployment(w.id);
          if (detail?.startAfter.some((e) => e.service === existing.serviceName && e.condition === 'healthy')) {
            return res.status(409).json({ error: `${detail.serviceName} waits for ${existing.serviceName} to be healthy — change its start order before removing the healthcheck` });
          }
        }
      }
      patch.run = parsed.value;
    }
    // Masked names follow the environment: one that is gone is no longer listed.
    if (secretEnvKeys !== undefined) {
      const parsed = parseSecretKeys(secretEnvKeys, patch.env ?? existing.env);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      patch.secretEnvKeys = parsed.keys;
    } else if (patch.env) {
      const nextEnv = patch.env;
      patch.secretEnvKeys = (existing.secretEnvKeys ?? []).filter((k) => k in nextEnv);
    }

    // The heap has to keep fitting the cap after an edit, not only at creation
    // (#271) — raising the heap is exactly how someone would break it later.
    const deployment = await repo.getDeployment(req.params.id);
    const node = deployment?.nodeId ? (await repo.listNodes()).find((n) => n.id === deployment.nodeId) : undefined;
    if (node) {
      let nextEnv = patch.env ?? existing.env;
      const nextLimits = patch.resourceLimits ?? existing.resourceLimits;

      // The same rule as at creation, and deliberately the same rule on *every*
      // write (#308): the heap is derived from the cap unless this request names
      // one. So raising the memory limit raises the heap with it, instead of
      // being refused for a heap the person never chose — and an override has to
      // be re-sent to survive, which keeps the intent in the request rather than
      // in hidden state nobody can see or correct.
      if (egg?.memoryVariable) {
        const askedFor = (eggValues as Record<string, string> | undefined)?.[egg.memoryVariable];
        const derived = derivedHeapMb(containerMemoryMb(nextLimits, node.ramTotalMb), askedFor);
        if (derived != null) {
          nextEnv = { ...nextEnv, [egg.memoryVariable]: formatHeapMb(derived) };
          patch.env = nextEnv;
        }
      }

      const problem = heapProblemFor({ type: existing.type, env: nextEnv }, nextLimits, node);
      if (problem) return res.status(400).json({ error: problem });

      // Against the *owner's* plan (#297), whoever is editing: an administrator
      // resizing somebody's server spends that person's memory.
      if (patch.resourceLimits) {
        const entitlements = await getEntitlements(existing.userId);
        if (entitlements) {
          const nodes = await repo.listNodes();
          const others = usageFor(existing.userId, await repo.listDeployments(), nodes, 0, req.params.id);
          const before = committedRamMb(existing.resourceLimits, node.ramTotalMb);
          const after = committedRamMb(patch.resourceLimits, node.ramTotalMb);
          const planProblem = ramChangeProblem(entitlements, others, before, after);
          if (planProblem) return res.status(409).json({ error: planProblem });
        }
      }
    }

    // New ports are claimed on the server's node before they are stored (#233),
    // so a config can never name a port that another server there holds.
    // The registry login (R2, R6): attaching or changing one needs `registries.use`,
    // and so does a new image while one is attached — the login must fit it.
    // Removing one, or keeping it while editing anything else, does not.
    let loginLine: string | null = null;
    const nextImage = patch.dockerImage ?? existing.dockerImage;
    if (registryCredentialId !== undefined && (registryCredentialId ?? null) !== (existing.registryCredentialId ?? null)) {
      if (registryCredentialId === null || registryCredentialId === '') {
        patch.registryCredentialId = null;
        loginLine = 'login changed: this server now pulls without a registry login';
      } else {
        const problem = await registryLoginProblem(req, registryCredentialId, nextImage);
        if (problem) return res.status(problem.status).json({ error: problem.error });
        patch.registryCredentialId = registryCredentialId as string;
        loginLine = `login changed: pulls with ${(await repo.getCredential(registryCredentialId as string))!.label}`;
      }
    } else if (patch.dockerImage && patch.dockerImage !== existing.dockerImage && existing.registryCredentialId) {
      const problem = await registryLoginProblem(req, existing.registryCredentialId, nextImage);
      if (problem) return res.status(problem.status).json({ error: `${problem.error} — choose another login or none` });
    }

    if (patch.ports && node) {
      const allocated = await allocatePorts(repo, req.params.id, node, patch.ports, await externalPortsOn(node.id), { allowOutsideRange: override.allow });
      if (!allocated.ok) return res.status(allocated.status).json(portRefusal(allocated));
      patch.ports = allocated.ports;
      await logOutsideRange(req, req.params.id, node, allocated.outsideRange);
    }

    const updated = await repo.updateDeploymentConfig(req.params.id, patch);
    if (!updated) return res.status(404).json({ error: 'deployment not found' });

    // Billing charges by size (#364); a resize it never hears about is charged at the old one.
    if (patch.resourceLimits) {
      await emit('infra.deployment.updated', {
        type: 'deployment.updated',
        payload: { deploymentId: req.params.id, userId: existing.userId, resourceLimits: patch.resourceLimits },
      });
    }

    await repo.appendDeploymentEvent(
      req.params.id,
      'config-updated',
      `configuration changed (${Object.keys(patch).join(', ') || 'no fields'})`
    );
    // Which variables, by name — a value never goes into the activity log.
    const envLine = patch.env ? envChangeSummary(envChanges(existing.env, patch.env)) : null;
    if (envLine) await repo.appendDeploymentEvent(req.params.id, 'env-updated', envLine);
    if (loginLine) await repo.appendDeploymentEvent(req.params.id, 'registry-login', loginLine);
    const detail = await repo.getDeployment(req.params.id);
    return res.json({ ...(detail && withEnvFor(detail, true)), role: accessOf(req).role });
  });

  // The audit trail, newest first (#223). Every lifecycle change has written a
  // DeploymentEvent since the beginning and nothing ever read them back, so the
  // trail was write-only — useless at the moment you actually need it ("who
  // stopped my server, and when did it crash"). Paginated because a long-lived
  // server accumulates these indefinitely.
  router.get('/deployments/:id/events', requirePermission('server.view'), (req: Request, res: Response) => {
    const clamp = (v: unknown, fallback: number, max: number) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), max) : fallback;
    };
    const limit = clamp(req.query.limit, 50, 200);
    const offset = clamp(req.query.offset, 0, Number.MAX_SAFE_INTEGER);

    // The repository stores them oldest-first; reading a trail starts at the end.
    const events = [...accessOf(req).deployment.events].reverse();
    return res.json(events.slice(offset, offset + limit));
  });

  // ── Control actions ──────────────────────────────────────────────────────
  // One implementation per action, shared by the single-server routes and the
  // bulk route (#238), so "stop ten servers" can never mean something slightly
  // different from stopping each of them.
  const controls: Record<ControlAction, (detail: DeploymentDetail) => Promise<ControlOutcome>> = {
    // Request a running deployment be stopped: command the agent, which reports
    // server.stopped back (lifecycle.ts flips the status).
    stop: async (detail) => {
      if (!isRunning(detail)) return { status: 409, body: { error: 'deployment is not running' } };
      await repo.appendDeploymentEvent(detail.id, 'stop-requested', 'stop requested by user');
      await emit(KEY_STOP, {
        type: 'server.stop',
        payload: { deploymentId: detail.id, nodeId: detail.nodeId, containerId: detail.containerId },
      });
      return { status: 202, body: { status: 'stopping', deploymentId: detail.id } };
    },

    // Force-terminate a container that ignores a graceful stop (#253). Same
    // permission as stop — it is the same intent, applied harder — but its own
    // command and its own audit entry, so the trail can say which one happened.
    kill: async (detail) => {
      if (!isRunning(detail)) return { status: 409, body: { error: 'deployment is not running' } };
      await repo.appendDeploymentEvent(detail.id, 'kill-requested', 'force kill requested by user');
      await emit(KEY_KILL, {
        type: 'server.kill',
        payload: { deploymentId: detail.id, nodeId: detail.nodeId, containerId: detail.containerId },
      });
      return { status: 202, body: { status: 'killing', deploymentId: detail.id } };
    },

    // Start (or re-run) a deployment that isn't currently running: re-place it on a
    // healthy node and command a fresh container from its saved config.
    start: async (detail) => {
      if (isMigrating(detail.id)) return { status: 409, body: { error: 'this server is being moved to another node' } };
      if (detail.status === 'running' || detail.status === 'pending') {
        return { status: 409, body: { error: 'deployment is already running' } };
      }
      const config = await repo.getDeploymentConfig(detail.id);
      if (!config) return { status: 404, body: { error: 'server config not found' } };

      // Prepaid means paid before (#365): a server the billing cycle stopped could
      // simply be started again. The owner's credit, whoever is asking.
      const noCredit = creditProblem(await getStanding(config.userId));
      if (noCredit) return { status: 402, body: { error: noCredit } };

      // A server that has run before starts where its data is (#329): its volumes
      // (#324) — or its imported directory (#268) — exist on that node and no
      // other. Re-placing it on the emptiest node, as start used to, could bring
      // it up somewhere with an empty world. Moving is a deliberate act (#234).
      const nodes = await repo.listNodes();
      const home = detail.nodeId ? nodes.find((n) => n.id === detail.nodeId) : undefined;
      let node: NodeRecord | null;
      if (home) {
        const health = nodeHealth(home, Date.now());
        if (health !== 'healthy') {
          return { status: 409, body: { error: `node ${home.id} is ${health}, and this server's data is on it — start it once the node is back, or migrate the server` } };
        }
        if (home.maintenance) {
          return { status: 409, body: { error: `node ${home.id} is in maintenance, and this server's data is on it — take the node out of maintenance, or migrate the server` } };
        }
        node = home;
      } else {
        // Never placed, or its node was deregistered: nothing is waiting anywhere.
        node = selectNode(nodes, Date.now());
      }
      if (!node) return { status: 503, body: { error: 'No healthy node available to place the deployment' } };

      // A first placement claims its ports there (#233); on its own node it
      // already holds them.
      const external = await externalPortsOn(node.id);
      if (!home) {
        const allocated = await allocatePorts(repo, detail.id, node, config.ports, external);
        if (!allocated.ok) return { status: allocated.status, body: { error: allocated.error } };
      } else {
        // Its own ports are held, but another stack may have taken one since —
        // say which, rather than starting into Docker's "already allocated".
        const clash = externalClash(config.ports, external);
        if (clash) return { status: 409, body: { error: clash } };
      }

      await repo.updateDeploymentStatus(detail.id, {
        status: 'pending',
        nodeId: node.id,
        containerId: null,
        startedAt: null,
        stoppedAt: null,
        // A start that got past the credit check ends a billing suspension (#380).
        suspendedAt: null,
        suspendedReason: null,
      });
      await repo.appendDeploymentEvent(detail.id, 'start-requested', home ? `starting on node ${node.id}` : `placed on node ${node.id}`);
      const command = startCommandFor(config, detail.id, node.id);
      if (config.registryCredentialId) {
        // A private image is pulled with its login first, in the background: a
        // large image outlasts a proxy's patience. A failure marks the server failed.
        const placedOn = node.id;
        runBeforeStart(async () => {
          if (await pullBeforeStart(detail.id, placedOn, config)) await emit(KEY_START, { type: 'server.start', payload: command });
        });
      } else {
        await emit(KEY_START, { type: 'server.start', payload: command });
      }
      return { status: 202, body: { status: 'starting', deploymentId: detail.id } };
    },

    // Request a running deployment be restarted — the agent restarts the container
    // and reports server.started back.
    restart: async (detail) => {
      if (!isRunning(detail)) return { status: 409, body: { error: 'deployment is not running' } };
      await repo.appendDeploymentEvent(detail.id, 'restart-requested', 'restart requested by user');
      await emit(KEY_RESTART, {
        type: 'server.restart',
        payload: { deploymentId: detail.id, nodeId: detail.nodeId, containerId: detail.containerId },
      });
      return { status: 202, body: { status: 'restarting', deploymentId: detail.id } };
    },
  };

  const controlRoute = (action: ControlAction) => async (req: Request, res: Response) => {
    const outcome = await controls[action](accessOf(req).deployment);
    return res.status(outcome.status).json(outcome.body);
  };

  router.post('/deployments/:id/stop', requirePermission(CONTROL_PERMISSION.stop), controlRoute('stop'));
  router.post('/deployments/:id/kill', requirePermission(CONTROL_PERMISSION.kill), controlRoute('kill'));
  router.post('/deployments/:id/start', requirePermission(CONTROL_PERMISSION.start), controlRoute('start'));
  router.post('/deployments/:id/restart', requirePermission(CONTROL_PERMISSION.restart), controlRoute('restart'));

  // Several servers at once (#238). Registered on the router *before* the
  // per-server guard below would claim `/deployments/bulk` as a server called
  // "bulk" — see the ordering note at the guard.
  //
  // Every id is authorized on its own with the guard's own resolver, and an id
  // the caller cannot see reports "not found" exactly as the single route would:
  // a bulk endpoint that said "forbidden" for some ids would be a way to probe
  // which servers exist. Runs sequentially — placement reads the fleet, and ten
  // concurrent starts would all read it before any of them had landed.
  bulkRouter.post('/deployments/bulk', async (req: Request, res: Response) => {
    const { action, ids } = req.body ?? {};
    if (!isControlAction(action)) {
      return res.status(400).json({ error: `action must be one of ${CONTROL_ACTIONS.join(', ')}` });
    }
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string' && id)) {
      return res.status(400).json({ error: 'ids must be a non-empty list of deployment ids' });
    }
    const unique = [...new Set(ids as string[])];
    if (unique.length > MAX_BULK) return res.status(400).json({ error: `at most ${MAX_BULK} servers per request` });

    const principal = principalOf(req);
    const results: BulkResult[] = [];
    for (const id of unique) {
      const access = await resolveAccess(repo, principal, id);
      if (!access) {
        results.push({ id, ok: false, status: 404, error: 'deployment not found' });
        continue;
      }
      if (!can(access.role, CONTROL_PERMISSION[action])) {
        results.push({ id, name: access.deployment.name, ok: false, status: 403, error: `your role on this server (${access.role}) cannot ${action} it` });
        continue;
      }
      try {
        const outcome = await controls[action](access.deployment);
        const ok = outcome.status < 300;
        results.push({
          id,
          name: access.deployment.name,
          ok,
          status: outcome.status,
          ...(ok ? {} : { error: String((outcome.body as { error?: unknown }).error ?? 'failed') }),
        });
      } catch (err) {
        // One server's failure is that server's result, not the whole request's.
        results.push({ id, name: access.deployment.name, ok: false, status: 500, error: err instanceof Error ? err.message : 'failed' });
      }
    }

    const succeeded = results.filter((r) => r.ok).length;
    return res.json({ action, succeeded, failed: results.length - succeeded, results });
  });

  // ── Image updates (#239) ────────────────────────────────────────────────────
  // Whether the registry has something newer than what this server runs. Asked of
  // the owning node, which is the only one that knows what it pulled.
  // How much disk this server uses (#347) — its volumes and its writable layer,
  // measured on the node that holds them. Stats, not configuration: whoever may
  // see the server's live figures may see this one.
  router.get('/deployments/:id/disk', requirePermission('server.stats'), async (req: Request, res: Response) => {
    const { deployment } = accessOf(req);
    if (!deployment.nodeId) return res.status(409).json({ error: 'deployment has no node yet' });
    try {
      return res.json(await diskUsage(await agentUrlFor(deployment.nodeId), deployment.id));
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : 'node agent unreachable' });
    }
  });

  // Is anybody on, and can anybody get on (#382) — players, version and MOTD,
  // asked of the game itself by the node it runs on. Anyone who may see the
  // server may see this: it is what the game tells any client that asks.
  router.get('/deployments/:id/query', requirePermission('server.view'), async (req: Request, res: Response) => {
    const { deployment } = accessOf(req);
    const query = getEgg(deployment.type)?.query;
    let target: QueryTarget | null = queryTargetFor(query, deployment.ports);
    // No published port, but a domain: the node asks over the proxy's network.
    if (!target && query?.protocol === 'minecraft' && (await repo.listProxyRoutes(deployment.id)).some((r) => r.protocol === 'minecraft' && r.containerPort === Number(query.port))) {
      target = { protocol: 'minecraft', hostPort: Number(query.port), throughProxy: deployment.id };
    }
    if (!target) return res.json(emptyQuery('unsupported'));
    if (!isRunning(deployment)) return res.json(emptyQuery('stopped', { protocol: target.protocol }));

    const key = `${deployment.id}:${deployment.nodeId}:${target.protocol}:${target.hostPort}${target.throughProxy ? ':proxy' : ''}`;
    const answer = await gameQueryCache(key, async () => {
      try {
        return fromAgentAnswer(target.protocol, await gameQuery(await agentUrlFor(deployment.nodeId), target.protocol, target.hostPort, target.throughProxy));
      } catch (err) {
        return emptyQuery('unknown', { protocol: target.protocol, error: err instanceof Error ? err.message : 'node agent unreachable' });
      }
    });
    return res.json(answer);
  });

  // Resource history: what this server used, per minute, over a range (7 days at
  // most). Same permission as the live stats: it is their history.
  router.get('/deployments/:id/history', requirePermission('server.stats'), async (req: Request, res: Response) => {
    const range = parseRange(req.query.range);
    if (!range) return res.status(400).json({ error: `range must be one of ${Object.keys(HISTORY_RANGES).join(', ')}` });
    const { deployment } = accessOf(req);
    const at = historyNow();
    const samples = await repo.listServerSamples(deployment.id, new Date(rangeStart(range, at)).toISOString());
    return res.json(serverHistory(samples, range, at));
  });

  router.get('/deployments/:id/image', requirePermission('server.view'), async (req: Request, res: Response) => {
    const { deployment } = accessOf(req);
    if (!deployment.nodeId) return res.status(409).json({ error: 'deployment has no node yet' });
    try {
      const status = await imageStatus({
        agentUrl: await agentUrlFor(deployment.nodeId),
        image: deployment.dockerImage,
        containerId: isRunning(deployment) ? deployment.containerId : null,
        // A private image's registry is asked with the server's login.
        auth: await registryAuthFor(deployment.registryCredentialId),
      });
      return res.json(status);
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : 'node agent unreachable' });
    }
  });

  // Pull the tag afresh and recreate a running server from it. `server.edit`,
  // not a control permission: this changes which software runs, which is the
  // server admin's call rather than an operator's.
  router.post('/deployments/:id/update', requirePermission('server.edit'), async (req: Request, res: Response) => {
    if (isMigrating(req.params.id)) return res.status(409).json({ error: 'this server is being moved to another node' });
    const outcome = await requestImageUpdate({ repo, publish, ensureImage, agentUrlFor, runInBackground: runBeforeStart }, req.params.id, 'user');
    return res.status(outcome.status).json(outcome.body);
  });

  // Move a stopped server to another node (#234). A platform administrator's
  // call: it moves data between machines, which is fleet management, not
  // something a server role decides. Answers once the move is validated; the
  // copy runs in the background and reports in the audit trail.
  router.post('/deployments/:id/migrate', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    const nodeId = typeof req.body?.nodeId === 'string' ? req.body.nodeId : '';
    if (!nodeId) return res.status(400).json({ error: 'nodeId is required' });
    const override = portRangeOverride(req, req.body?.allowPortsOutsideRange);
    if ('error' in override) return res.status(override.status).json({ error: override.error });
    const me = await repo.getUser(principalOf(req).id);
    const plan = await planMigration({ repo, transport: migrationTransport, agentUrlFor, ensureImage }, req.params.id, nodeId, Date.now(), {
      allowOutsideRange: override.allow,
      allowedBy: me?.displayName || me?.email || principalOf(req).id,
    });
    if (!plan.ok) return res.status(plan.status).json({ error: plan.error, ...(plan.code ? { code: plan.code, ports: plan.ports } : {}) });
    runMigration(plan.run);
    return res.status(202).json({ status: 'migrating', deploymentId: req.params.id, nodeId });
  });

  // Permanently delete a deployment: stop its container if running, deprovision
  // any managed database containers, then drop the deployment and its records.
  //
  // One function for the single route and a container group's delete, so
  // deleting a group with its servers is exactly deleting each of them.
  const deleteServer = async (detail: DeploymentDetail): Promise<ControlOutcome> => {
    // Its data is between two nodes right now; deleting would strand one half.
    if (isMigrating(detail.id)) return { status: 409, body: { error: 'this server is being moved to another node' } };

    if (detail.containerId && detail.nodeId) {
      await emit(KEY_STOP, {
        type: 'server.stop',
        payload: { deploymentId: detail.id, nodeId: detail.nodeId, containerId: detail.containerId },
      });
    }
    const ownerAgentUrl = await agentUrlFor(detail.nodeId);
    for (const db of await repo.listDatabases(detail.id)) {
      if (db.containerId) {
        try {
          await deprovisionDatabase(ownerAgentUrl, db.containerId);
        } catch {
          // Best-effort: still remove the record so nothing is orphaned in the UI.
        }
      }
    }
    // The server's data lives in volumes on its node now (#324), and the delete
    // dialog promises its files go with it. Best-effort like the databases above:
    // a node that is gone cannot be asked, and that must not strand the record.
    // The agent force-removes the container itself, so this does not wait on the
    // stop command above to land first.
    if (detail.nodeId) {
      try {
        await purgeDeploymentData(ownerAgentUrl, detail.id);
      } catch (err) {
        console.warn(`[orchestrator] could not remove the data of deleted server ${detail.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
    // Its backups too (#390) — the dialog promises they go, and the rows are
    // deleted with the server, after which nothing could reach the archives
    // again. The agent's delete also removes the off-site copy (#232).
    for (const backup of await repo.listBackups(detail.id)) {
      try {
        await removeBackup(ownerAgentUrl, backup.ref);
      } catch (err) {
        console.warn(`[orchestrator] could not remove backup ${backup.ref} of deleted server ${detail.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
    await repo.deleteDeployment(detail.id);
    deps.onServerDeleted?.(detail.nodeId);
    return { status: 204, body: null };
  };
  router.delete('/deployments/:id', requirePermission('server.delete'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const outcome = await deleteServer(detail);
    return outcome.status === 204 ? res.status(204).end() : res.status(outcome.status).json(outcome.body);
  });

  // Container groups (groupRoutes.ts): start and stop through the members' own
  // controls, delete through their own delete.
  const groupRunner = createGroupRunner({
    repo,
    start: controls.start,
    stop: controls.stop,
    restore: async (detail, part) => {
      if (!detail.containerId) throw new Error('it is not running');
      await restoreBackup({ agentUrl: await agentUrlFor(detail.nodeId), containerId: detail.containerId, ref: part.ref, path: part.path });
    },
    stepTimeoutMs: deps.groupStepTimeoutMs,
    pollMs: deps.groupPollMs,
  });
  const runGroupSchedule = createGroupScheduleAction({
    repo,
    runner: groupRunner,
    backups: () => backupDeps(),
    runInBackground:
      deps.runGroupJob ??
      ((run) => {
        void run().catch((err) => console.error('[orchestrator] a scheduled group run crashed:', err));
      }),
  });
  deps.onGroupScheduleAction?.(runGroupSchedule);
  router.use(
    createGroupRouter({
      repo,
      runner: groupRunner,
      runSchedule: runGroupSchedule,
      serverHistory: async (deploymentId, range) => {
        const now = historyNow();
        const samples = await repo.listServerSamples(deploymentId, new Date(rangeStart(range, now)).toISOString());
        return { history: serverHistory(samples, range, now), now };
      },
      network: deps.groupNetwork ?? defaultGroupNetwork,
      agentUrlFor,
      deleteServer,
      // Read when a request comes in: the backup routes below define it.
      backups: () => backupDeps(),
      runInBackground: deps.runGroupJob,
    })
  );

  // The egg catalogue (#231) — what a server can be created from. Readable to any
  // signed-in user: it is a menu, and the panel builds its form from it rather
  // than carrying a second copy that could drift.
  /**
   * The egg catalogue, with a `version` variable's suggestions filled in (#311).
   *
   * Resolved here rather than in eggs.ts so the catalogue stays pure data, and
   * here rather than in the panel so every caller sees the same list. The list is
   * a *suggestion*: it is never what validates a version, because it can be stale
   * or come from the offline fallback.
   */
  router.get('/eggs', async (_req: Request, res: Response) => {
    const versions = await minecraftVersions();
    res.json(
      EGGS.map((egg) => ({
        ...egg,
        variables: egg.variables.map((v) =>
          v.optionsSource === 'minecraft-versions' ? { ...v, options: versions } : v
        ),
      }))
    );
  });

  /**
   * The app catalogue (catalogue.ts) for the New Deployment wizard, each entry
   * with the versions to offer, asked of the registry and endoflife.date
   * (imageVersions.ts). Readable to any signed-in user, like the eggs.
   */
  router.get('/apps', async (_req: Request, res: Response) => {
    const shown = APPS.filter((a) => !a.hidden);
    const versions = await Promise.all(shown.map((a) => appVersions(a)));
    res.json(
      shown.map((a, i) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        category: a.category,
        logo: a.logo,
        description: a.description,
        image: a.image,
        port: a.port,
        database: a.database ? { engines: a.database.engines, required: a.database.required } : null,
        // Where uploaded site files go; the owner stays here (uploadOwnerFor).
        webRoot: a.webRoot ? { path: a.webRoot.path } : null,
        versions: versions[i],
        defaultTag: defaultVersion(versions[i])?.tag ?? null,
      }))
    );
  });

  /**
   * Images on Docker Hub, for when the catalogue has nothing (imageSearch.ts).
   * Community images — anybody's — only with `community=true`; the rest are
   * Docker's own, verified publishers' and sponsored open-source projects'.
   * `reachable: false` means Docker Hub could not be asked, not that nothing
   * matched. Readable to any signed-in user, like the catalogue.
   */
  router.get('/images/search', async (req: Request, res: Response) => {
    const query = parseSearchQuery(req.query.q);
    if (!query) return res.status(400).json({ error: 'search for 2 to 100 letters, digits, spaces or . _ - /' });
    const withCommunity = req.query.community === 'true';
    const answer = await imageSearch(query);
    res.json({ reachable: answer.reachable, results: answer.results.filter((r) => withCommunity || isTrusted(r.source)) });
  });

  /** A Docker Hub image's tags, newest-updated first (`repo` is `nginx` or `org/name`). */
  router.get('/images/tags', async (req: Request, res: Response) => {
    const repo = parseHubRepo(req.query.repo);
    if (!repo) return res.status(400).json({ error: 'repo must be a Docker Hub repository, e.g. nginx or grafana/grafana' });
    res.json(await imageTags(repo));
  });

  // Node health is what the Overview renders, so it stays readable to any
  // signed-in user; changing the fleet does not.
  /**
   * Which node an automatically-placed server would land on right now (#309).
   *
   * The form used to work this out itself, to turn "50% of RAM" into a number of
   * megabytes. Its rule was not this rule — it filtered neither unhealthy nor
   * draining nodes and scored unknown metrics differently — so with two or more
   * nodes it could show the cap, the headroom and the heap check for a machine
   * the server was never going to land on. A plausible number about the wrong
   * host is worse than no number (#250).
   *
   * A preview, not a reservation: placement is decided again at creation, and
   * between the two the fleet can move.
   */
  // What your plan allows and how much of it you have used (#297) — shown in the
  // New Deployment form so a size is chosen with the boundary in view rather
  // than discovered by a refusal. 404 where there is no plan: the community
  // edition, or a Billing Bridge that cannot answer.
  router.get('/me/entitlements', async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const entitlements = await getEntitlements(userId);
    if (!entitlements) return res.status(404).json({ error: 'no plan applies to this account' });
    const deployments = await repo.listDeployments();
    let databases = 0;
    for (const d of deployments) if (d.userId === userId) databases += (await repo.listDatabases(d.id)).length;
    return res.json({ entitlements, usage: usageFor(userId, deployments, await repo.listNodes(), databases) });
  });

  router.get('/placement', async (_req: Request, res: Response) => {
    const node = selectNode(await repo.listNodes(), Date.now());
    res.json({ nodeId: node?.id ?? null });
  });

  router.get('/nodes', async (req: Request, res: Response) => {
    const now = Date.now();
    // Where a node is (its address, agent URL, connection and link state) is
    // `nodes.network`; everyone else gets the member view.
    const sight = nodeSightOf(principalOf(req));
    const nodes = await repo.listNodes();
    // Each node carries what it has, what it has already promised, and what it is
    // using — three different numbers (#275). "How much can I still give a new
    // server" is answered by committed; the form used to answer it with live
    // usage, which is wrong in both directions. Committed counts the servers that
    // hold capacity now; reserved adds the stopped ones.
    const deployments = await repo.listDeployments();
    res.json(
      nodes.map((n) => {
        const capacity = nodeCapacity(n, deployments);
        const view = {
          ...n,
          // Whether an outbound node's agent link is up right now (#416) — the
          // difference between "healthy" and "can be controlled" for a node
          // behind NAT. A direct node has no link to report.
          ...(n.connection === 'outbound' ? { linked: links.isLinked(n.id) } : {}),
          // Whether the node has an agent token of its own (#582) — never the token.
          agentToken: nodeAgentTokens.has(n.id),
          // The fingerprint of its agent's CA (#608), or null.
          agentCa: nodeAgentCas.get(n.id)?.fingerprint ?? null,
          health: nodeHealth(n, now),
          capacity: {
            ...capacity,
            ramAvailableMb: availableRamMb(capacity),
            cpuCoresAvailable: availableCpuCores(capacity),
            overCommitted: isOverCommitted(capacity),
            overReserved: isOverReserved(capacity),
          },
        };
        return nodeViewFor(view, sight);
      })
    );
  });

  // Register (or relabel) a node's metadata (#113). It reads offline until an agent
  // started with NODE_ID=<id> heartbeats in. Body: { id?, name?, location?,
  // agentUrl?, connection? }. `connection: "outbound"` (#416) is a node whose
  // agent dials in over an agent link; it has no address, so agentUrl is ignored.
  router.post('/nodes', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    const { id, name, location, agentUrl, connection } = req.body ?? {};
    if (connection !== undefined && connection !== 'direct' && connection !== 'outbound') {
      return res.status(400).json({ error: 'connection must be "direct" or "outbound"' });
    }
    const nodeId = typeof id === 'string' && id.trim() ? id.trim() : `node-${randomToken()}`;
    const existing = (await repo.listNodes()).find((n) => n.id === nodeId);
    const outbound = connection === 'outbound' || (connection === undefined && existing?.connection === 'outbound');
    const node = await repo.registerNode({
      id: nodeId,
      name: typeof name === 'string' && name.trim() ? name.trim() : undefined,
      location: typeof location === 'string' ? location.trim() || null : undefined,
      agentUrl: !outbound && typeof agentUrl === 'string' ? agentUrl.trim() || null : undefined,
      // A new node is direct unless told otherwise; an existing one keeps what it was.
      connection: connection ?? (existing ? undefined : 'direct'),
    });
    return res.status(201).json(
      nodeViewFor(
        {
          ...node,
          ...(node.connection === 'outbound' ? { linked: links.isLinked(node.id) } : {}),
          agentToken: nodeAgentTokens.has(node.id),
          agentCa: nodeAgentCas.get(node.id)?.fingerprint ?? null,
          health: nodeHealth(node, Date.now()),
        },
        nodeSightOf(principalOf(req))
      )
    );
  });

  // Mint (or rotate) a node's agent link token (#416). Returned once, stored only
  // as a digest. Whatever link the node had is closed: a rotation that left the
  // old link up would not have revoked anything.
  router.post('/nodes/:id/link-token', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    const existing = (await repo.listNodes()).find((n) => n.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'node not found' });
    const { token, hash } = mintLinkToken();
    await repo.setNodeLinkTokenHash(existing.id, hash);
    links.close(existing.id, 'link token rotated');
    res.setHeader('cache-control', 'no-store');
    return res.status(201).json({ token });
  });

  // Mint (or rotate) a node's own agent token (#582). Returned once; stored sealed
  // with SECRETS_KEY, because the orchestrator sends it on every call to that
  // node. From now on the node is sent this token and never the shared one, so
  // its agent must be given it as AGENT_TOKEN (and restarted) right after.
  router.post('/nodes/:id/agent-token', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    const existing = (await repo.listNodes()).find((n) => n.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'node not found' });
    if (!agentTokenBox) return res.status(503).json({ error: 'SECRETS_KEY is not set, so the panel cannot keep a node agent token; set it and restart the orchestrator' });
    const token = mintAgentToken();
    await repo.setNodeAgentToken(existing.id, agentTokenBox.seal(token, agentTokenAad(existing.id)));
    nodeAgentTokens.set(existing.id, token);
    res.setHeader('cache-control', 'no-store');
    return res.status(201).json({ token });
  });

  // Forget a node's own agent token (#582): the node is sent the shared token
  // again, which its agent accepts only once AGENT_TOKEN is removed there.
  router.delete('/nodes/:id/agent-token', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    const existing = (await repo.listNodes()).find((n) => n.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'node not found' });
    await repo.setNodeAgentToken(existing.id, null);
    nodeAgentTokens.delete(existing.id);
    return res.status(204).end();
  });

  // The CA of a node's agent (#608): calls to this node accept certificates of
  // that CA only. Answers the CA it replaces, so an installer can put it back.
  router.put('/nodes/:id/agent-ca', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    const existing = (await repo.listNodes()).find((n) => n.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'node not found' });
    try {
      const ca = parseAgentCa((req.body ?? {}).certificate);
      const previous = nodeAgentCas.get(existing.id)?.pem ?? null;
      await repo.setNodeAgentCa(existing.id, ca.pem);
      nodeAgentCas.set(existing.id, ca);
      return res.json({ agentCa: ca.fingerprint, previous });
    } catch (err) {
      if (err instanceof AgentCaError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  // Back to the public CAs for this node (#608).
  router.delete('/nodes/:id/agent-ca', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    const existing = (await repo.listNodes()).find((n) => n.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'node not found' });
    await repo.setNodeAgentCa(existing.id, null);
    nodeAgentCas.delete(existing.id);
    return res.status(204).end();
  });

  // A node's host-port pool (#233). Existing allocations outside a new range
  // are kept — servers are not renumbered behind their owners' backs — and the
  // answer says how many there are.
  // Every server on a node by disk use, largest first (#347). `nodes.stats`:
  // it lists every account's servers. A volume the panel has no server
  // for is named as such — data a deletion left behind is the first place to
  // look when a disk fills.
  router.get('/nodes/:id/disk', requirePlatformPermission('nodes.stats'), async (req: Request, res: Response) => {
    const node = (await repo.listNodes()).find((n) => n.id === req.params.id);
    if (!node) return res.status(404).json({ error: 'node not found' });
    // This answer is how a client proves it can control a node (NexusFleet relies
    // on it), so an outbound node with no link says so rather than guessing.
    if (node.connection === 'outbound' && !links.isLinked(node.id)) return res.status(502).json({ error: NO_LINK });
    let usage: Record<string, unknown>;
    try {
      usage = await diskUsage(await agentUrlFor(node.id));
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : 'node agent unreachable' });
    }
    const names = new Map((await repo.listDeployments()).map((d) => [d.id, d.name]));
    const deployments = (Array.isArray(usage.deployments) ? usage.deployments : []) as Array<{ deploymentId: string }>;
    return res.json({
      measuredAt: usage.measuredAt,
      deployments: deployments.map((d) => ({ ...d, name: names.get(d.deploymentId) ?? null, known: names.has(d.deploymentId) })),
    });
  });

  // A node's resource history. `nodes.stats`, like disk by server: it is the
  // whole machine, every account's servers included.
  router.get('/nodes/:id/history', requirePlatformPermission('nodes.stats'), async (req: Request, res: Response) => {
    const range = parseRange(req.query.range);
    if (!range) return res.status(400).json({ error: `range must be one of ${Object.keys(HISTORY_RANGES).join(', ')}` });
    const node = (await repo.listNodes()).find((n) => n.id === req.params.id);
    if (!node) return res.status(404).json({ error: 'node not found' });
    const at = historyNow();
    const samples = await repo.listNodeSamples(node.id, new Date(rangeStart(range, at)).toISOString());
    return res.json(nodeHistory(samples, range, at));
  });

  router.patch('/nodes/:id/ports', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    const parsed = parsePortRange(req.body?.range === undefined ? undefined : req.body.range);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const existing = (await repo.listNodes()).find((n) => n.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'node not found' });
    const node = await repo.registerNode({ id: req.params.id, portRange: parsed.range });
    const outside = parsed.range
      ? (await repo.listPortAllocations({ nodeId: node.id })).filter((a) => a.port < parsed.range!.start || a.port > parsed.range!.end).length
      : 0;
    return res.json({ ...nodeViewFor({ ...node, health: nodeHealth(node, Date.now()) }, nodeSightOf(principalOf(req))), outsideRange: outside });
  });

  // Every port held on a node, and by which server — administrators only, since
  // it names servers the caller may not otherwise see.
  router.get('/nodes/:id/ports', requirePlatformPermission('nodes.view'), async (req: Request, res: Response) => {
    const names = new Map((await repo.listDeployments()).map((d) => [d.id, d.name]));
    const allocations = await repo.listPortAllocations({ nodeId: req.params.id });
    return res.json(allocations.map((a) => ({ port: a.port, deploymentId: a.deploymentId, name: names.get(a.deploymentId) ?? null, primary: a.primary })));
  });

  // Drain a node, or put it back in the pool (#258). Maintenance means "keep
  // running what you have, take nothing new"; it deliberately does not stop the
  // deployments already there, which is the operator's separate decision.
  router.patch('/nodes/:id/maintenance', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    const { maintenance } = req.body ?? {};
    if (typeof maintenance !== 'boolean') {
      return res.status(400).json({ error: 'maintenance must be a boolean' });
    }
    const existing = (await repo.listNodes()).find((n) => n.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'node not found' });

    const node = await repo.registerNode({ id: req.params.id, maintenance });
    return res.json(nodeViewFor({ ...node, health: nodeHealth(node, Date.now()) }, nodeSightOf(principalOf(req))));
  });

  // Deregister a node — refused while it still hosts a running deployment. An id
  // with no node is a 404 like on every other node route (#411): Prisma's delete
  // throws on a missing row, which used to answer 500.
  router.delete('/nodes/:id', requirePlatformPermission('nodes.manage'), async (req: Request, res: Response) => {
    const existing = (await repo.listNodes()).find((n) => n.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'node not found' });
    const running = (await repo.listDeployments()).some((d) => d.nodeId === req.params.id && (d.status === 'running' || d.status === 'pending'));
    if (running) return res.status(409).json({ error: 'node still hosts a running deployment' });
    await repo.deleteNode(req.params.id);
    // Its agent token goes with it (#582): a node registered again under this id starts without one.
    nodeAgentTokens.delete(req.params.id);
    nodeAgentCas.delete(req.params.id);
    return res.status(204).end();
  });

  // Pipe an SSE stream from the owning Node Agent's internal `/{kind}/:containerId`
  // endpoint straight to the client, resolving the running container first.
  const proxyContainerStream = (kind: 'logs' | 'stats') => async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    const target = resolveContainerTarget(detail);
    if (target.status !== 200) return res.status(target.status).json({ error: target.error });
    const agentUrl = await agentUrlFor(detail!.nodeId);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const controller = new AbortController();
    // A quiet server logs nothing for minutes; without this a proxy in front
    // (Cloudflare: 100 s) closes the stream as idle (shared/src/keepAlive.ts).
    const stopKeepAlive = keepAlive(() => res.write(SSE_KEEP_ALIVE));
    req.on('close', () => {
      stopKeepAlive();
      controller.abort();
    });
    try {
      const upstream = await agentFetch(`${agentUrl}/${kind}/${target.containerId}`, { signal: controller.signal });
      if (!upstream.body) {
        stopKeepAlive();
        return res.end();
      }
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    } catch {
      // client disconnected or upstream closed
    }
    stopKeepAlive();
    res.end();
  };

  // Stream a running deployment's logs / resource stats (SSE), proxied from the
  // owning Node Agent.
  router.get('/deployments/:id/logs', requirePermission('server.logs'), proxyContainerStream('logs'));
  router.get('/deployments/:id/stats', requirePermission('server.stats'), proxyContainerStream('stats'));

  // ── File management (#108) — proxy CRUD to the owning Node Agent ─────────────
  // Resolve the running container, forward the file op, and mirror the agent's
  // status + JSON body back to the caller.
  const fileBase = (agentUrl: string, containerId: string) => `${agentUrl}/files/${containerId}`;
  const withContainer = async (req: Request, res: Response, upstream: (containerId: string, agentUrl: string) => Promise<globalThis.Response>) => {
    const detail = await repo.getDeployment(req.params.id);
    const target = resolveContainerTarget(detail);
    if (target.status !== 200) return res.status(target.status).json({ error: target.error });
    try {
      const r = await upstream(target.containerId!, await agentUrlFor(detail!.nodeId));
      const body = await r.text();
      res.status(r.status);
      return body ? res.type('application/json').send(body) : res.end();
    } catch {
      return res.status(502).json({ error: 'node agent unreachable' });
    }
  };
  const q = (v: unknown) => encodeURIComponent(String(v ?? ''));
  const asJson = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

  router.get('/deployments/:id/files', requirePermission('file.read'), (req, res) => withContainer(req, res, (c, a) => agentFetch(`${fileBase(a, c)}?path=${q(req.query.path ?? '/')}`)));
  router.get('/deployments/:id/files/content', requirePermission('file.read'), (req, res) => withContainer(req, res, (c, a) => agentFetch(`${fileBase(a, c)}/content?path=${q(req.query.path)}`)));
  router.put('/deployments/:id/files/content', requirePermission('file.write'), (req, res) => withContainer(req, res, (c, a) => agentFetch(`${fileBase(a, c)}/content`, asJson('PUT', req.body))));
  router.post('/deployments/:id/files/dir', requirePermission('file.write'), (req, res) => withContainer(req, res, (c, a) => agentFetch(`${fileBase(a, c)}/dir`, asJson('POST', req.body))));
  router.post('/deployments/:id/files/rename', requirePermission('file.write'), (req, res) => withContainer(req, res, (c, a) => agentFetch(`${fileBase(a, c)}/rename`, asJson('POST', req.body))));
  router.delete('/deployments/:id/files', requirePermission('file.write'), (req, res) => withContainer(req, res, (c, a) => agentFetch(`${fileBase(a, c)}?path=${q(req.query.path)}`, { method: 'DELETE' })));

  // Binary-safe upload (#263). The body stays raw bytes the whole way: reading an
  // upload as text and re-encoding it destroys every byte that is not valid UTF-8,
  // which silently corrupted every JAR, zip and image the panel uploaded.
  router.put(
    '/deployments/:id/files/binary',
    requirePermission('file.write'),
    raw({ type: 'application/octet-stream', limit: MAX_UPLOAD_BYTES }),
    (req, res) =>
      withContainer(req, res, (c, a) =>
        agentFetch(`${fileBase(a, c)}/binary?path=${q(req.query.path)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : new Uint8Array(),
        })
      )
  );

  // A whole folder at once — the site upload. The browser sends a tar; it is
  // streamed to the owning agent, which checks every entry (archive.ts there)
  // and unpacks it with putArchive. Who owns the files is decided here, from the
  // catalogue (the image's web user inside its web root), never by the caller.
  router.put('/deployments/:id/files/archive', requirePermission('file.write'), async (req: Request, res: Response) => {
    const path = typeof req.query.path === 'string' ? req.query.path : '';
    if (!path.startsWith('/')) return res.status(400).json({ error: 'path must be an absolute directory, like /app' });
    if (!String(req.headers['content-type'] ?? '').startsWith('application/x-tar')) {
      return res.status(415).json({ error: 'send the archive as application/x-tar' });
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_ARCHIVE_BYTES) {
      return res.status(413).json({ error: `the upload is larger than ${Math.round(MAX_ARCHIVE_BYTES / 1024 / 1024)} MB` });
    }
    const detail = await repo.getDeployment(req.params.id);
    const owner = detail ? uploadOwnerFor(detail.type, path) : null;
    const query = new URLSearchParams({ path, clear: req.query.clear === 'true' ? 'true' : 'false', ...(owner ? { uid: String(owner.uid), gid: String(owner.gid) } : {}) });
    return withContainer(req, res, (c, a) =>
      agentFetch(`${fileBase(a, c)}/archive?${query}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/x-tar' },
        body: Readable.toWeb(req) as unknown as ReadableStream,
        duplex: 'half',
      } as RequestInit)
    );
  });

  // ── Console (#68) — run a one-shot command in the running container ─────────
  router.post('/deployments/:id/exec', requirePermission('console.exec'), (req, res) => withContainer(req, res, (c, a) => agentFetch(`${a}/exec/${c}`, asJson('POST', req.body))));
  // A line typed into the server process itself (stdin) — `op someone` on a game
  // server — where /exec runs a shell. Same permission: whoever may run commands in
  // the container may type into its console. The agent checks the line.
  router.post('/deployments/:id/console', requirePermission('console.exec'), (req, res) =>
    withContainer(req, res, (c, a) => agentFetch(`${a}/console/${c}`, asJson('POST', { line: (req.body ?? {}).line })))
  );

  // ── Managed databases (#109) ────────────────────────────────────────────────
  // A database is its own engine container the owning node starts, with generated
  // credentials the Orchestrator records and hands back to the user.
  router.get('/deployments/:id/databases', requirePermission('database.manage'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    res.json(await repo.listDatabases(detail.id));
  });

  router.post('/deployments/:id/databases', requirePermission('database.manage'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    // Only a node is needed, not a running server: the database joins the
    // server's network, which the server joins on its next start.
    if (!detail.nodeId) return res.status(409).json({ error: 'this server is not on a node yet' });

    const engine = (req.body ?? {}).engine;
    if (!isDatabaseEngine(engine)) return res.status(400).json({ error: 'engine must be mysql, mariadb or postgres' });
    // Reachable from its own server only, unless an administrator also exposes it
    // on the node's LAN (#490). Managing the server's databases is not enough.
    const expose = (req.body ?? {}).expose === true;
    if (expose && !canExposeDatabases(principalOf(req))) {
      return res.status(403).json({ error: 'only a platform administrator may expose a database on the LAN' });
    }

    // Enforce the plan's database quota across all of the user's servers (hosted).
    const dbQuota = await checkQuota(detail.userId, 'databases', await databaseCountOf(detail.userId));
    if (!dbQuota.allowed) {
      return res.status(409).json({ error: `database quota reached for your plan (max ${dbQuota.limit})` });
    }

    const existing = await repo.listDatabases(detail.id);
    const creds = generateDatabaseCredentials(detail.name, existing.map((d) => d.name));
    try {
      const { containerId, host, port, lan } = await provisionDatabase({
        agentUrl: await agentUrlFor(detail.nodeId),
        engine,
        ...creds,
        deploymentId: detail.id,
        expose,
      });
      const db = await repo.createDatabase({
        deploymentId: detail.id,
        engine,
        ...creds,
        host,
        port,
        lanHost: lan?.host ?? null,
        lanPort: lan?.port ?? null,
        containerId,
      });
      return res.status(201).json(db);
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : 'database provisioning failed' });
    }
  });

  router.delete('/deployments/:id/databases/:dbId', requirePermission('database.manage'), async (req: Request, res: Response) => {
    const db = await repo.getDatabase(req.params.dbId);
    if (!db || db.deploymentId !== req.params.id) return res.status(404).json({ error: 'database not found' });
    if (db.containerId) {
      try {
        const owner = await repo.getDeployment(db.deploymentId);
        await deprovisionDatabase(await agentUrlFor(owner?.nodeId ?? null), db.containerId);
      } catch {
        // Best-effort: still drop the record so the UI isn't stuck on a ghost.
      }
    }
    await repo.deleteDatabase(db.id);
    return res.status(204).end();
  });

  // ── Backups (#110) — snapshot / restore a server's data volume ──────────────
  router.get('/deployments/:id/backups', requirePermission('backup.manage'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    res.json(await repo.listBackups(detail.id));
  });

  const backupDeps = () => ({
    repo,
    snapshot: snapshotBackup,
    remove: removeBackup,
    agentUrlFor,
    backupCeiling: async (userId: string) => (await getEntitlements(userId))?.maxBackupsPerServer ?? null,
  });

  // Snapshot now. Defaults to the server's own data directory (#324), then lets
  // the retention policy (#232) drop what it no longer keeps.
  router.post('/deployments/:id/backups', requirePermission('backup.manage'), async (req: Request, res: Response) => {
    const path = typeof (req.body ?? {}).path === 'string' && req.body.path ? req.body.path : undefined;
    const outcome = await takeBackup(backupDeps(), req.params.id, { path, by: 'user' });
    if (!outcome.ok) return res.status(outcome.status).json({ error: outcome.error });
    return res.status(201).json({ ...outcome.backup, expired: outcome.expired });
  });

  // How many backups to keep, and for how long (#232). Applied at once, so the
  // answer says what it cost rather than leaving that to the next backup.
  router.put('/deployments/:id/backups/retention', requirePermission('backup.manage'), async (req: Request, res: Response) => {
    const parsed = parseRetention(req.body ?? {});
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    await repo.updateDeploymentConfig(req.params.id, { backupRetention: parsed.policy });
    const expired = await enforceRetention(backupDeps(), req.params.id, new Date());
    await repo.appendDeploymentEvent(
      req.params.id,
      'backup-retention-changed',
      parsed.policy.keepLast || parsed.policy.keepDays
        ? `keep ${[parsed.policy.keepLast && `the last ${parsed.policy.keepLast}`, parsed.policy.keepDays && `${parsed.policy.keepDays} days`].filter(Boolean).join(', at most ')}`
        : 'keep every backup',
    );
    return res.json({ backupRetention: parsed.policy, expired });
  });

  // Download a backup's tar (#232) — so it can leave the machine it protects.
  router.get('/deployments/:id/backups/:backupId/download', requirePermission('backup.manage'), async (req: Request, res: Response) => {
    const backup = await repo.getBackup(req.params.backupId);
    if (!backup || backup.deploymentId !== req.params.id) return res.status(404).json({ error: 'backup not found' });
    let upstream: globalThis.Response;
    try {
      upstream = await downloadBackup(await agentUrlFor(accessOf(req).deployment.nodeId), backup.ref);
    } catch {
      return res.status(502).json({ error: 'node agent unreachable' });
    }
    if (!upstream.ok || !upstream.body) {
      const body = (await upstream.json().catch(() => ({}))) as { error?: string };
      return res.status(upstream.status === 404 ? 404 : 502).json({ error: body.error ?? 'the node could not produce this backup' });
    }
    const filename = `${accessOf(req).deployment.name.replace(/[^A-Za-z0-9._-]+/g, '-')}-${backup.name}.tar`;
    res.setHeader('content-type', 'application/x-tar');
    res.setHeader('content-disposition', `attachment; filename="${filename}"`);
    const length = upstream.headers.get('content-length');
    if (length) res.setHeader('content-length', length);
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    return res.end();
  });

  router.post('/deployments/:id/backups/:backupId/restore', requirePermission('backup.manage'), async (req: Request, res: Response) => {
    const backup = await repo.getBackup(req.params.backupId);
    if (!backup || backup.deploymentId !== req.params.id) return res.status(404).json({ error: 'backup not found' });
    const detail = await repo.getDeployment(req.params.id);
    if (!detail?.containerId) return res.status(409).json({ error: 'deployment is not running' });
    try {
      await restoreBackup({ agentUrl: await agentUrlFor(detail.nodeId), containerId: detail.containerId, ref: backup.ref, path: backup.path });
      return res.status(200).json({ status: 'restored', backupId: backup.id });
    } catch (err) {
      return res.status(err instanceof BackupGoneError ? 404 : 502).json({ error: err instanceof Error ? err.message : 'restore failed' });
    }
  });

  router.delete('/deployments/:id/backups/:backupId', requirePermission('backup.manage'), async (req: Request, res: Response) => {
    const backup = await repo.getBackup(req.params.backupId);
    if (!backup || backup.deploymentId !== req.params.id) return res.status(404).json({ error: 'backup not found' });
    try {
      const owner = await repo.getDeployment(backup.deploymentId);
      await removeBackup(await agentUrlFor(owner?.nodeId ?? null), backup.ref);
    } catch {
      // Best-effort: drop the record even if the node file is already gone.
    }
    await repo.deleteBackup(backup.id);
    return res.status(204).end();
  });

  // ── Schedules (#111) — recurring restart/backup on a cron ───────────────────
  router.get('/deployments/:id/schedules', requirePermission('server.view'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    res.json(await repo.listSchedules(detail.id));
  });

  router.post('/deployments/:id/schedules', requirePermission('schedule.manage'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const { name, cron, action, enabled, timezone } = req.body ?? {};
    if (typeof name !== 'string' || !name) return res.status(400).json({ error: 'name is required' });
    if (typeof cron !== 'string' || !isValidCron(cron)) return res.status(400).json({ error: 'a valid 5-field cron expression is required' });
    if (!SCHEDULE_ACTIONS.includes(action)) return res.status(400).json({ error: 'action must be restart, backup or update' });
    if (timezone !== undefined && !isValidTimeZone(timezone)) return res.status(400).json({ error: 'timezone must be an IANA time zone, like Europe/Brussels' });
    const schedule = await repo.createSchedule({ deploymentId: detail.id, name, cron, action, enabled: enabled !== false, timezone });
    return res.status(201).json(schedule);
  });

  router.patch('/deployments/:id/schedules/:sid', requirePermission('schedule.manage'), async (req: Request, res: Response) => {
    const s = await repo.getSchedule(req.params.sid);
    if (!s || s.deploymentId !== req.params.id) return res.status(404).json({ error: 'schedule not found' });
    const { name, cron, action, enabled, timezone } = req.body ?? {};
    if (cron !== undefined && (typeof cron !== 'string' || !isValidCron(cron))) return res.status(400).json({ error: 'invalid cron expression' });
    if (action !== undefined && !SCHEDULE_ACTIONS.includes(action)) return res.status(400).json({ error: 'action must be restart, backup or update' });
    if (timezone !== undefined && !isValidTimeZone(timezone)) return res.status(400).json({ error: 'timezone must be an IANA time zone, like Europe/Brussels' });
    const updated = await repo.updateSchedule(s.id, { name, cron, action, enabled, timezone });
    return res.json(updated);
  });

  router.delete('/deployments/:id/schedules/:sid', requirePermission('schedule.manage'), async (req: Request, res: Response) => {
    const s = await repo.getSchedule(req.params.sid);
    if (!s || s.deploymentId !== req.params.id) return res.status(404).json({ error: 'schedule not found' });
    await repo.deleteSchedule(s.id);
    return res.status(204).end();
  });

  // Run a schedule immediately ("Run now").
  router.post('/deployments/:id/schedules/:sid/run', requirePermission('schedule.manage'), async (req: Request, res: Response) => {
    const s = await repo.getSchedule(req.params.sid);
    if (!s || s.deploymentId !== req.params.id) return res.status(404).json({ error: 'schedule not found' });
    try {
      await runScheduleAction(scheduleActions, s);
      await repo.updateSchedule(s.id, { lastRunAt: new Date().toISOString() });
      return res.status(200).json({ status: 'ran', scheduleId: s.id });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : 'schedule run failed' });
    }
  });

  // ── Subusers (#112) — per-server access control ─────────────────────────────
  // Who may access this server, and as what. These grants are what accessGuard
  // resolves on every request, so a change here takes effect immediately (#175).
  // Managing them is itself a permission, so an operator cannot widen their own
  // access or see who else has any.
  router.get('/deployments/:id/subusers', requirePermission('subuser.manage'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    res.json(await repo.listSubusers(detail.id));
  });

  router.post('/deployments/:id/subusers', requirePermission('subuser.manage'), async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const { email, role } = req.body ?? {};
    if (typeof email !== 'string' || !isEmail(email)) return res.status(400).json({ error: 'a valid email is required' });
    if (!isGrantableRole(role)) return res.status(400).json({ error: 'role must be admin, operator or viewer' });

    const address = email.trim().toLowerCase();
    if (address === (await repo.getUser(userIdOf(req)))?.email) {
      return res.status(400).json({ error: 'you already have access to this server' });
    }

    // Bind straight away when that person already has an account; otherwise the
    // invitation waits for them, granting nothing until then (#176).
    const invitee = await repo.getUserByEmail(address);
    const su = await repo.createSubuser({
      deploymentId: detail.id,
      email: address,
      role,
      userId: invitee?.id ?? null,
      status: invitee ? 'active' : 'pending',
    });
    return res.status(201).json(su);
  });

  router.patch('/deployments/:id/subusers/:sid', requirePermission('subuser.manage'), async (req: Request, res: Response) => {
    const su = await repo.getSubuser(req.params.sid);
    if (!su || su.deploymentId !== req.params.id) return res.status(404).json({ error: 'subuser not found' });
    const { role } = req.body ?? {};
    if (!isGrantableRole(role)) return res.status(400).json({ error: 'role must be admin, operator or viewer' });
    return res.json(await repo.updateSubuserRole(su.id, role));
  });

  router.delete('/deployments/:id/subusers/:sid', requirePermission('subuser.manage'), async (req: Request, res: Response) => {
    const su = await repo.getSubuser(req.params.sid);
    if (!su || su.deploymentId !== req.params.id) return res.status(404).json({ error: 'subuser not found' });
    await repo.deleteSubuser(su.id);
    return res.status(204).end();
  });

  // Hand the server to another account (#230). Ownership used to be fixed at
  // creation, so an owner who left orphaned their servers: `owner` is the only
  // role that may delete one or manage its access, and nobody could ever hold it
  // again. Owner-level permission, because a server admin who could transfer
  // could hand the server to themselves.
  router.post('/deployments/:id/transfer', requirePermission('server.transfer'), async (req: Request, res: Response) => {
    const { deployment } = accessOf(req);

    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!isEmail(email)) return res.status(400).json({ error: 'a valid email is required' });

    // The recipient must already have an account. An invitation may wait for
    // someone to sign up (#176) because it grants nothing meanwhile; ownership
    // cannot wait, since a server with a pending owner is the orphan again.
    const newOwner = await repo.getUserByEmail(email);
    if (!newOwner) return res.status(404).json({ error: 'no account with that email — ask them to sign up first' });
    if (!canOnPlatform(newOwner.platformRole, 'servers.create')) return res.status(400).json({ error: 'that account cannot own servers' });

    const planned = planTransfer({
      currentOwner: await repo.getUser(deployment.userId),
      newOwner,
      retainRole: req.body?.retainRole,
      existingShareForNewOwner: await repo.getSubuserFor(deployment.id, newOwner.email),
    });
    if (!planned.ok) return res.status(planned.status).json({ error: planned.error });

    const config = await repo.transferDeploymentOwner({ deploymentId: deployment.id, ...planned.plan });
    if (!config) return res.status(404).json({ error: 'deployment not found' });

    await repo.appendDeploymentEvent(deployment.id, 'ownership-transferred', planned.plan.auditMessage);
    return res.json({
      deploymentId: deployment.id,
      ownerId: config.userId,
      retainedRole: planned.plan.retainedShare?.role ?? null,
    });
  });

  return router;
}
