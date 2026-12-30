// Domain types + the Repository interface. These are deliberately decoupled from
// Prisma so the logic modules (node selection, registry, lifecycle, API) depend on
// an interface, not a concrete database — enabling an in-memory fake in tests.

import type { HealthStatus, NodeGpu, ResourceLimits, RunOptions } from 'shared';
import type { BackupRetention } from './retention.js';

// Re-exported so the rest of the Orchestrator imports it from one place; the
// canonical definition lives in shared (it also rides on the server.start event).
export type { HealthStatus, ResourceLimits, RunOptions };

export type DeploymentStatus = 'pending' | 'running' | 'stopped' | 'crashed' | 'failed';

/**
 * One member a group member starts after (container groups): once that member
 * runs (`started`), or once its healthcheck says healthy (`healthy`).
 */
export interface StartAfterEntry {
  service: string;
  condition: 'started' | 'healthy';
}

/** Servers on one node that run together (container groups). No permissions of its own. */
export interface ServerGroupRecord {
  id: string;
  name: string;
  /** The owner: every member has this owner. */
  userId: string;
  /** Every member runs here. */
  nodeId: string;
  createdAt: string;
  /** Variables every member starts with; a member's own variable of the same name wins. */
  env: Record<string, string>;
  /** Which of them the panel masks. */
  secretEnvKeys: string[];
}

/** One backup of a whole group: a server backup per member, taken together. */
export interface GroupBackupRecord {
  id: string;
  groupId: string;
  /** running while it is taken, then ready, or failed when a member's backup failed. */
  status: 'running' | 'ready' | 'failed';
  /** A user id, or `schedule`. */
  createdBy: string;
  /** Why it failed. */
  note: string | null;
  createdAt: string;
}

export type GroupScheduleAction = 'start' | 'stop' | 'restart' | 'backup';

/** A recurring task for a whole group, ticked with the servers' schedules. */
export interface GroupScheduleRecord {
  id: string;
  groupId: string;
  name: string;
  cron: string;
  timezone: string;
  action: string;
  enabled: boolean;
  lastRunAt: string | null;
  createdAt: string;
}

/** A panel account (#174). `passwordHash` never leaves the service — see `toPublicUser`. */
export interface UserRecord {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  platformRole: string;
  createdAt: string;
  /** Present from the moment TOTP enrolment starts (#229). Never leaves the server. */
  totpSecret?: string | null;
  /** Set once the person has proved they can produce a code from that secret. */
  totpEnabledAt?: string | null;
  /** When the address was shown to reach its owner (#367); null or absent until then. */
  emailVerifiedAt?: string | null;
  /** Set while an administrator has locked the account out; null or absent otherwise. */
  disabledAt?: string | null;
  /** The order of the boxes on their Servers page: group ids and `unassigned`; null until they drag one. */
  groupOrder?: string[] | null;
}

/** A platform role as stored: built-in or made by an administrator. `platform.ts` turns these into the role table. */
export interface PlatformRoleRecord {
  /** What an account's `platformRole` names. Never changes. */
  slug: string;
  name: string;
  /** Platform permissions; one this release does not know is ignored when read. */
  permissions: string[];
  createdAt: string;
  /** Whether every new account gets this role — exactly one role is. */
  isDefault: boolean;
}

export interface CreateUserInput {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  platformRole: string;
  /** Set when whoever creates the account vouches for the address (#367). */
  emailVerifiedAt?: string | null;
}

export interface UpdateUserInput {
  platformRole?: string;
  displayName?: string;
  /** Already normalised and checked to be free by the caller. */
  email?: string;
  /** Lock the account out (a time) or let it back in (null). */
  disabledAt?: string | null;
  /** The Servers page's box order, already checked by the caller. */
  groupOrder?: string[] | null;
}

export type NodeHealth = 'healthy' | 'degraded' | 'offline';

/**
 * How the control plane reaches a node's agent (#416): `direct` calls it on its
 * `agentUrl`; `outbound` means the agent dials in over an agent link, for a node
 * behind NAT that has no address anybody can call.
 */
export type NodeConnection = 'direct' | 'outbound';

/** A node's part in the built-in reverse proxy: none, the cluster's way in, or serving its own servers to the ways in. */
export type ProxyRole = 'off' | 'entry' | 'internal';

export interface NodeRecord {
  id: string;
  name: string;
  location: string | null;
  ipAddress: string | null;
  /** Base URL of this node's agent HTTP API; null until the node reports one (#171). */
  agentUrl: string | null;
  lastHeartbeat: string; // ISO-8601 UTC
  cpuPercent: number | null;
  /** Physical/virtual CPUs the node reports; null until an agent says (#261). */
  cpuCores: number | null;
  ramUsedMb: number | null;
  ramTotalMb: number | null;
  diskUsedGb: number | null;
  diskTotalGb: number | null;
  /**
   * The node's GPUs from its latest heartbeat, checked (nodeGpus.ts). Live only:
   * kept in memory by `LiveNodes`, never written to the node row, so it is
   * absent until the node's first beat after a restart — and absent for a node
   * without a GPU it can see.
   */
  gpus?: NodeGpu[];
  /**
   * Drained on purpose (#258): the node stays healthy and keeps running what it
   * has, but takes nothing new. Set by an administrator, never by a heartbeat.
   */
  maintenance: boolean;
  /** The host ports servers here may be given (#233); null for no pool. */
  portRangeStart: number | null;
  portRangeEnd: number | null;
  /** How the control plane reaches this node's agent (#416). */
  connection: NodeConnection;
  /** This node's part in the built-in reverse proxy (proxyRoutes.ts). An administrator's setting. */
  proxyRole: ProxyRole;
  /** The LAN address the other nodes' proxies reach this one on; null until an administrator sets it. */
  proxyAddress: string | null;
  /** What counts as the LAN for its LAN-only routes; null means the private ranges. */
  proxyLanRanges: string[] | null;
}

/** One host port held by one server on one node (#233). */
export interface PortAllocationRecord {
  id: string;
  nodeId: string;
  port: number;
  deploymentId: string;
  primary: boolean;
  createdAt: string;
}

/** Where an account hears about events (#236). */
export interface NotificationChannelRecord {
  id: string;
  userId: string;
  kind: string;
  target: string;
  format: string;
  events: string[];
  /** HMAC key for webhook signatures; never returned after creation. */
  secret: string | null;
  allowPrivate: boolean;
  enabled: boolean;
  lastDeliveryAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface NotificationDeliveryRecord {
  id: string;
  channelId: string;
  event: string;
  payload: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface ServerConfigRecord {
  id: string;
  userId: string;
  /** The team this server is shared with, if any (#177). */
  teamId: string | null;
  name: string;
  dockerImage: string;
  ports: Record<string, string>;
  env: Record<string, string>;
  resourceLimits: ResourceLimits;
  autoRestart: boolean;
  /**
   * A host directory on the owning node, mounted as this server's data directory
   * (#268). Null for a server that starts from an empty container.
   */
  dataPath: string | null;
  /**
   * Extra container directories to keep across restarts (#324), on top of the
   * egg's data directory and any `VOLUME` the image declares. How a plain
   * application — which has no egg to say where its data lives — keeps it.
   */
  persistPaths: string[];
  /** Environment variables the panel masks (names); generated passwords start here. */
  secretEnvKeys: string[];
  /** Seconds the server gets to shut down when stopped; null = Docker's 10 (shared `stopTimeout.ts`). */
  stopTimeoutSec: number | null;
  /** How many backups to keep and for how long (#232); empty keeps all. */
  backupRetention: BackupRetention;
  /** The panel's registry login this server's image is pulled with; null for a public image. */
  registryCredentialId: string | null;
  type: string;
  createdAt: string;
  /** Command, entrypoint, user, working directory, healthcheck; `{}` runs the image as it is. */
  run: RunOptions;
  /** The container group it belongs to, and its hostname there; both null outside a group. */
  groupId: string | null;
  serviceName: string | null;
  /** Which members of its group start before it. */
  startAfter: StartAfterEntry[];
  /**
   * Its group's shared variables, read with the config for a start
   * (`getDeploymentConfig`); startCommand.ts lays its own over them.
   */
  groupEnv?: Record<string, string>;
}

/** One node's resources over one minute (resource history). */
export interface NodeSampleRecord {
  nodeId: string;
  /** The start of the minute, ISO-8601. */
  at: string;
  cpuPercent: number;
  cpuCores: number | null;
  ramUsedMb: number;
  ramTotalMb: number | null;
  diskUsedGb: number | null;
  diskTotalGb: number | null;
  /** The GPUs' average utilisation over the minute; null without a GPU (nodeGpus.ts `gpuSummary`). */
  gpuPercent: number | null;
  /** GPU memory over all cards: used averaged over the minute, total as last seen. */
  gpuMemUsedMb: number | null;
  gpuMemTotalMb: number | null;
}

/** One server's resources over one minute, as its node's agent averaged them. */
export interface ServerSampleRecord {
  deploymentId: string;
  at: string;
  /** Per core, as `docker stats`. */
  cpuPercent: number;
  /** What it was measured against: its CPU cap, or the machine's cores. */
  cpuCores: number;
  memUsedMb: number;
  memLimitMb: number;
  /** Traffic in that minute. */
  rxKb: number;
  txKb: number;
}

export interface DeploymentRecord {
  id: string;
  serverConfigId: string;
  nodeId: string | null;
  containerId: string | null;
  status: DeploymentStatus;
  startedAt: string | null;
  stoppedAt: string | null;
  createdAt: string;
  /**
   * When billing stopped this server for lack of credit, and why (#380) — null
   * otherwise. Recorded with the server rather than inferred from the audit
   * trail, so the list and the page can say so; cleared when it next starts.
   */
  suspendedAt: string | null;
  suspendedReason: string | null;
  /** What Docker's healthcheck last said; null with none, or nothing said since it started. */
  health: HealthStatus | null;
}

/** A deployment joined with its config — what the API/dashboard render in a list. */
export interface DeploymentView extends DeploymentRecord {
  name: string;
  dockerImage: string;
  userId: string;
  teamId: string | null;
  type: string;
  /**
   * The caps this server was given (#106). On the list view because the Overview
   * sums them per node to show what is actually committed there — it used to
   * invent that figure from the server count (#261).
   */
  resourceLimits: ResourceLimits;
  /**
   * Whether this server asked to be kept alive. On the list view because
   * reconciliation reads it (#244) — guessing it would start containers nobody
   * asked for.
   */
  autoRestart: boolean;
  /** Its container group and its hostname there (container groups); null outside one. */
  groupId: string | null;
  serviceName: string | null;
}

export type DatabaseEngine = 'mysql' | 'mariadb' | 'postgres';

/**
 * What a route speaks on its entry port. http, https and minecraft are routed
 * by the name a client used; tcp and udp carry no name, so their entry port
 * goes to one server whatever the domain.
 */
export type RouteProtocol = 'http' | 'https' | 'minecraft' | 'tcp' | 'udp';
export const ROUTE_PROTOCOLS: RouteProtocol[] = ['http', 'https', 'minecraft', 'tcp', 'udp'];

/** A domain the node's reverse proxy sends to one of a server's container ports (proxyRoutes.ts). */
export interface ProxyRouteRecord {
  id: string;
  deploymentId: string;
  /** Lower case. Unique per entry port across the platform. */
  domain: string;
  containerPort: number;
  /** Answered only for addresses in the node's LAN ranges. */
  lanOnly: boolean;
  /** The entry port it answers on: 80 (HTTP), 443 (HTTPS), 25565 (Minecraft) or any other, which the entry nodes open while a route uses it. */
  entryPort: number;
  /** What it speaks there. 80 is always http and 443 always https. */
  protocol: RouteProtocol;
  /** The administrator who made it. */
  createdBy: string;
  createdAt: string;
}

export interface ServerDatabaseRecord {
  id: string;
  deploymentId: string;
  engine: string;
  name: string;
  username: string;
  password: string;
  /** How its server reaches it: its name on their private network, and the engine's port (#490). */
  host: string;
  port: number;
  /** Where it is also reachable on the node's LAN, when an administrator exposed it; null otherwise. */
  lanHost: string | null;
  lanPort: number | null;
  containerId: string | null;
  status: string;
  createdAt: string;
}

export interface CreateServerDatabaseInput {
  deploymentId: string;
  engine: string;
  name: string;
  username: string;
  password: string;
  host: string;
  port: number;
  lanHost: string | null;
  lanPort: number | null;
  containerId: string | null;
}

export interface ServerBackupRecord {
  id: string;
  deploymentId: string;
  name: string;
  path: string;
  ref: string;
  sizeBytes: number;
  status: string;
  createdAt: string;
  /** Whether a copy left the node (#232): null when it has no off-site target. */
  offsite: string | null;
  /** The group backup it is part of; such a backup is kept by the group, not by retention. */
  groupBackupId: string | null;
}

export interface CreateServerBackupInput {
  deploymentId: string;
  name: string;
  path: string;
  ref: string;
  sizeBytes: number;
  offsite?: string | null;
  groupBackupId?: string | null;
}

export type SubuserRole = 'admin' | 'viewer';

/** A group that shares servers (#177). */
export interface TeamRecord {
  id: string;
  name: string;
  ownerId: string;
  createdAt: string;
}

export interface TeamMemberRecord {
  id: string;
  teamId: string;
  userId: string;
  role: string;
  createdAt: string;
}

/** A server a team holds — what the Teams page lists under it. */
export interface TeamServerView {
  /** The deployment id, which is what the server's page is addressed by. */
  id: string;
  name: string;
  status: string;
  /** The account that owns it; only they (or a platform admin) may detach it. */
  ownerId: string;
}

/** A team with the figures the Teams list shows beside its name. */
export interface TeamSummary extends TeamRecord {
  memberCount: number;
  serverCount: number;
  /** The caller's standing: `owner`, or the server role their membership gives. */
  yourRole: string;
}

/** A member joined with the account behind it — what the Teams page renders. */
export interface TeamMemberView extends TeamMemberRecord {
  email: string;
  displayName: string;
}

/** `pending` = invited but not yet bound to an account, and carries no access (#176). */
export type SubuserStatus = 'pending' | 'active';

export interface ServerSubuserRecord {
  id: string;
  deploymentId: string;
  email: string;
  userId: string | null;
  status: string;
  role: string;
  createdAt: string;
}

export interface CreateServerSubuserInput {
  deploymentId: string;
  email: string;
  role: string;
  userId?: string | null;
  status?: string;
}

export type ScheduleAction = 'restart' | 'backup' | 'update';

export interface ServerScheduleRecord {
  id: string;
  deploymentId: string;
  name: string;
  cron: string;
  /** IANA time zone the cron is read in (`Europe/Brussels`); `UTC` for schedules made before it existed. */
  timezone: string;
  action: string;
  enabled: boolean;
  lastRunAt: string | null;
  createdAt: string;
}

export interface CreateServerScheduleInput {
  deploymentId: string;
  name: string;
  cron: string;
  timezone?: string;
  action: string;
  enabled?: boolean;
}

export interface UpdateServerScheduleInput {
  name?: string;
  cron?: string;
  timezone?: string;
  action?: string;
  enabled?: boolean;
  lastRunAt?: string | null;
}

export interface DeploymentEventRecord {
  id: string;
  deploymentId: string;
  event: string;
  message: string;
  timestamp: string;
}

/**
 * One server, everything the detail page needs: the deployment, its audit trail,
 * and the runtime configuration it was created with. The config lives here
 * because the Network and Startup tabs render it — without it they had nothing
 * true to show and displayed invented values (#217, #218).
 */
export interface DeploymentDetail extends DeploymentView {
  events: DeploymentEventRecord[];
  ports: Record<string, string>;
  env: Record<string, string>;
  resourceLimits: ResourceLimits;
  autoRestart: boolean;
  /** Directories kept across restarts in addition to the egg's own (#324). */
  persistPaths: string[];
  secretEnvKeys: string[];
  stopTimeoutSec: number | null;
  backupRetention: BackupRetention;
  /** The registry login the image is pulled with (registry logins); null for none. */
  registryCredentialId: string | null;
  run: RunOptions;
  startAfter: StartAfterEntry[];
}

export interface UpsertNodeInput {
  id: string;
  name?: string;
  location?: string | null;
  ipAddress?: string | null;
  agentUrl?: string | null;
  lastHeartbeat: string;
  cpuPercent?: number | null;
  cpuCores?: number | null;
  ramUsedMb?: number | null;
  ramTotalMb?: number | null;
  diskUsedGb?: number | null;
  diskTotalGb?: number | null;
  /** Only `outbound`, from an agent that says it dials in (#416); absent leaves it as it is. */
  connection?: NodeConnection;
}

export interface CreateServerConfigInput {
  userId: string;
  teamId?: string | null;
  name: string;
  dockerImage: string;
  ports?: Record<string, string>;
  env?: Record<string, string>;
  resourceLimits?: ResourceLimits;
  autoRestart?: boolean;
  /** Import an existing host directory as this server's data directory (#268). */
  dataPath?: string | null;
  persistPaths?: string[];
  secretEnvKeys?: string[];
  stopTimeoutSec?: number | null;
  registryCredentialId?: string | null;
  type?: string;
  run?: RunOptions;
  groupId?: string | null;
  serviceName?: string | null;
  startAfter?: StartAfterEntry[];
}

export interface DeploymentStatusPatch {
  status?: DeploymentStatus;
  nodeId?: string | null;
  containerId?: string | null;
  startedAt?: string | null;
  stoppedAt?: string | null;
  suspendedAt?: string | null;
  suspendedReason?: string | null;
  health?: HealthStatus | null;
}

/**
 * Persistence boundary for the Orchestrator. Implemented by PrismaRepository
 * (production, SQLite) and InMemoryRepository (tests, and a DB-less local mode).
 */
/** Register/relabel a node's human metadata without touching its liveness/resources (#113). */
/**
 * A configuration change to an existing server (#220). Every field is optional and
 * an omitted one is left alone — a server's config used to be frozen at creation,
 * so fixing a typo meant deleting it and losing its databases and backups with it.
 */
/**
 * Everything one ownership transfer changes (#230), applied together.
 *
 * Three writes that must not half-happen: a server whose owner moved but whose
 * outgoing owner never got their retained share is a server the previous owner
 * has silently lost, and that is not recoverable from the outside.
 */
export interface TransferOwnershipInput {
  deploymentId: string;
  newOwnerId: string;
  /** A share to write for the outgoing owner, already bound to their account. */
  retainedShare: { email: string; userId: string; role: string } | null;
  /** A share the incoming owner held on their new server, now redundant. */
  dropShareId: string | null;
}

export interface UpdateServerConfigInput {
  name?: string;
  dockerImage?: string;
  ports?: Record<string, string>;
  env?: Record<string, string>;
  resourceLimits?: ResourceLimits;
  autoRestart?: boolean;
  persistPaths?: string[];
  secretEnvKeys?: string[];
  stopTimeoutSec?: number | null;
  backupRetention?: BackupRetention;
  /** Attach a registry login, or with null detach it. */
  registryCredentialId?: string | null;
  run?: RunOptions;
  /** Joining, moving within, or leaving (null) a group; leaving clears the service name and start order too. */
  groupId?: string | null;
  serviceName?: string | null;
  startAfter?: StartAfterEntry[];
}

/** One signed-in session (#227). A token names one; deleting it ends that login. */
export interface SessionRecord {
  id: string;
  userId: string;
  createdAt: string;
  lastSeenAt: string;
  userAgent: string | null;
  ipAddress: string | null;
}

export interface CreateSessionInput {
  userId: string;
  userAgent?: string | null;
  ipAddress?: string | null;
}

/**
 * A non-interactive credential belonging to one account (#228).
 *
 * `tokenHash` is the only trace of the secret that is kept; the secret itself is
 * shown once, at creation, and is not recoverable afterwards.
 */
export interface ApiTokenRecord {
  id: string;
  userId: string;
  name: string;
  tokenHash: string;
  /** Space-separated; absent `write`/`admin` leaves the token read-only. */
  scopes: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

/**
 * A browser allowed to skip the two-factor code until `expiresAt` ("Remember
 * this device"). Like an API token, only the secret's digest is kept.
 */
export interface RememberedDeviceRecord {
  id: string;
  userId: string;
  secretHash: string;
  label: string | null;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
}

export interface CreateRememberedDeviceInput {
  userId: string;
  secretHash: string;
  label?: string | null;
  expiresAt: string;
}

/** What a stored login is for (credentials.ts). A set: one token may serve several. */
export type CredentialKind = 'registry' | 'git' | 'dns';

/** How the last test of a login went (registryAuth.ts). */
export type CredentialTestResult = 'ok' | 'unauthorized' | 'unreachable';

/**
 * A login the panel holds for something outside it — a private registry today.
 * `secret` is sealed (secretBox.ts) and never leaves the orchestrator: every
 * answer goes through `publicCredential`.
 */
export interface CredentialRecord {
  id: string;
  label: string;
  kinds: CredentialKind[];
  /** Normalized registry host (and port); Docker Hub is `docker.io`. */
  host: string;
  username: string;
  secret: string;
  createdBy: string;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastTestedAt: string | null;
  lastTestResult: CredentialTestResult | null;
  lastTestMessage: string | null;
  lastUsedAt: string | null;
}

export interface CreateCredentialInput {
  /** Chosen by the caller: the sealed secret is bound to it. */
  id: string;
  label: string;
  kinds: CredentialKind[];
  host: string;
  username: string;
  secret: string;
  createdBy: string;
}

export interface UpdateCredentialInput {
  label?: string;
  kinds?: CredentialKind[];
  host?: string;
  username?: string;
  secret?: string;
  updatedBy?: string;
  lastTest?: { at: string; result: CredentialTestResult; message: string | null };
}

export interface CreateApiTokenInput {
  userId: string;
  name: string;
  tokenHash: string;
  scopes: string;
  expiresAt?: string | null;
}

export interface RegisterNodeInput {
  id: string;
  name?: string;
  location?: string | null;
  /** Explicitly set the node's agent base URL (#171); otherwise learned from heartbeats. */
  agentUrl?: string | null;
  /** Drain (or un-drain) the node — no new placements while true (#258). */
  maintenance?: boolean;
  /** Set (or with null, remove) the node's host-port pool (#233). */
  portRange?: { start: number; end: number } | null;
  /** How the control plane reaches the node's agent (#416); a new node defaults to `direct`. */
  connection?: NodeConnection;
  /** The node's part in the reverse proxy. */
  proxyRole?: ProxyRole;
  /** Set (or with null, clear) the LAN address other proxies reach this node on. */
  proxyAddress?: string | null;
  /** Set (or with null, reset to the private ranges) what counts as the node's LAN. */
  proxyLanRanges?: string[] | null;
}

export interface Repository {
  // Accounts (#174).
  createUser(input: CreateUserInput): Promise<UserRecord>;
  getUser(id: string): Promise<UserRecord | null>;
  getUserByEmail(email: string): Promise<UserRecord | null>;
  listUsers(): Promise<UserRecord[]>;
  countUsers(): Promise<number>;
  setUserPassword(id: string, passwordHash: string): Promise<UserRecord | null>;
  /** Change an account's role, name or address; an omitted field is left alone. Null when there is no such account. */
  updateUser(id: string, patch: UpdateUserInput): Promise<UserRecord | null>;
  /**
   * Move an account to another address, as one change: the account (confirmed —
   * an administrator vouches for it), its shares (looked up by address; a
   * pending invitation to the new address on a server it already shares is
   * dropped), invitations waiting for the new address, and its email
   * notification channels, which may only ever mail the account's own address.
   */
  changeUserEmail(id: string, email: string): Promise<UserRecord | null>;
  /** Stop every webhook of this account reaching private addresses — it no longer may. */
  restrictUserWebhooks(userId: string): Promise<void>;
  /** What an account owns that must go to someone else before it can be deleted. */
  accountHoldings(userId: string): Promise<{ serverIds: string[]; teamIds: string[] }>;
  /**
   * Delete an account, in one transaction: its servers and the teams it owns go
   * to `heirId` (whose now-redundant share or membership there is dropped), and
   * everything that was only the account's — sessions, tokens, recovery codes,
   * remembered devices, reset and confirmation links, notification channels,
   * its shares and team memberships — goes with it. `heirId` may be null only
   * when it owns nothing. Null when there is no such account.
   */
  deleteUser(id: string, heirId: string | null): Promise<{ serverIds: string[]; teamIds: string[] } | null>;

  // Platform roles (custom roles).
  /** Every platform role, the built-ins included, oldest first; the one new accounts get says `isDefault`. */
  listPlatformRoles(): Promise<PlatformRoleRecord[]>;
  createPlatformRole(input: { slug: string; name: string; permissions: string[] }): Promise<PlatformRoleRecord>;
  /**
   * Make `slug` the role every new account gets, in place of the one that was.
   * There is one default by construction, so two changes at once leave the
   * later one. False when there is no such role.
   */
  setDefaultPlatformRole(slug: string): Promise<boolean>;
  /** Rename a role or replace its permissions; null when there is no such role. */
  updatePlatformRole(slug: string, patch: { name?: string; permissions?: string[] }): Promise<PlatformRoleRecord | null>;
  /**
   * Delete a role and move every account that has it to `replacement`, in one
   * transaction — an account never points at a role that is gone. Answers the
   * ids of the accounts moved, null when there is no such role, or
   * `'is-default'` (nothing changed) when it is the role new accounts get.
   */
  deletePlatformRole(slug: string, replacement: string): Promise<{ accountIds: string[] } | null | 'is-default'>;

  // Teams (#177).
  createTeam(input: { id: string; name: string; ownerId: string }): Promise<TeamRecord>;
  getTeam(id: string): Promise<TeamRecord | null>;
  /** Teams this person owns or belongs to. */
  listTeamsForUser(userId: string): Promise<TeamRecord[]>;
  /** Give a team a new name; null when there is no such team. */
  renameTeam(id: string, name: string): Promise<TeamRecord | null>;
  deleteTeam(id: string): Promise<void>;
  /** The servers shared with a team, newest first. */
  listTeamServers(teamId: string): Promise<TeamServerView[]>;
  addTeamMember(input: { teamId: string; userId: string; role: string }): Promise<TeamMemberRecord>;
  listTeamMembers(teamId: string): Promise<TeamMemberView[]>;
  /** This person's standing in one team, if they belong to it — the authorization lookup. */
  getTeamMember(teamId: string, userId: string): Promise<TeamMemberRecord | null>;
  removeTeamMember(teamId: string, userId: string): Promise<void>;
  /** Attach a server to a team, or detach it with null. */
  setServerTeam(serverConfigId: string, teamId: string | null): Promise<void>;

  upsertNode(input: UpsertNodeInput): Promise<NodeRecord>;
  listNodes(): Promise<NodeRecord[]>;
  /** Create or relabel a node (name/location); leaves lastHeartbeat/resources intact. */
  // ── Sessions (#227) — what makes a token revocable ────────────────────────
  createSession(input: CreateSessionInput): Promise<SessionRecord>;
  getSession(id: string): Promise<SessionRecord | null>;
  listSessions(userId: string): Promise<SessionRecord[]>;
  deleteSession(id: string): Promise<void>;
  /** End every session for a user, optionally sparing the one making the request. */
  deleteSessionsForUser(userId: string, exceptId?: string): Promise<void>;
  touchSession(id: string, at: string): Promise<void>;

  // ── Password resets (#344) — single-use, short-lived, stored as a digest ───
  /** Record a reset for a user, superseding any they had not used. */
  createPasswordReset(input: { userId: string; tokenHash: string; expiresAt: string }): Promise<void>;
  /**
   * Claim a reset: marks it used and returns its user, or null when there is no
   * such reset, it expired, or it was already used. Atomic — two submissions of
   * one link cannot both succeed.
   */
  consumePasswordReset(tokenHash: string, now: string): Promise<string | null>;

  // ── Email confirmation (#367) — same shape as a password reset ────────────
  /** Record a confirmation link for a user, superseding any they had not used. */
  createEmailVerification(input: { userId: string; tokenHash: string; expiresAt: string }): Promise<void>;
  /** Claim a link: marks it used and returns its user, or null. Atomic. */
  consumeEmailVerification(tokenHash: string, now: string): Promise<string | null>;
  /** Mark an account's address confirmed. Keeps the first time it was. */
  setUserEmailVerified(id: string, at: string): Promise<void>;

  // ── API tokens (#228) — a credential a script may hold ────────────────────
  createApiToken(input: CreateApiTokenInput): Promise<ApiTokenRecord>;
  /** The authentication lookup: by digest, because the secret is never stored. */
  getApiTokenByHash(tokenHash: string): Promise<ApiTokenRecord | null>;
  listApiTokens(userId: string): Promise<ApiTokenRecord[]>;
  getApiToken(id: string): Promise<ApiTokenRecord | null>;
  deleteApiToken(id: string): Promise<void>;
  /** Record that a token was used, so a list can show what is still in service. */
  touchApiToken(id: string, at: string): Promise<void>;

  // ── Remembered devices — a browser that may skip the 2FA code a while ─────
  createRememberedDevice(input: CreateRememberedDeviceInput): Promise<RememberedDeviceRecord>;
  /** The sign-in lookup: by digest, because the secret is never stored. */
  getRememberedDeviceByHash(secretHash: string): Promise<RememberedDeviceRecord | null>;
  listRememberedDevices(userId: string): Promise<RememberedDeviceRecord[]>;
  getRememberedDevice(id: string): Promise<RememberedDeviceRecord | null>;
  deleteRememberedDevice(id: string): Promise<void>;
  /** Forget every device of an account — the code is asked again everywhere. */
  deleteRememberedDevicesForUser(userId: string): Promise<void>;
  touchRememberedDevice(id: string, at: string): Promise<void>;

  // ── Stored logins (credentials.ts) — panel-wide, kept by administrators ────
  createCredential(input: CreateCredentialInput): Promise<CredentialRecord>;
  /** Every login, oldest first. */
  listCredentials(): Promise<CredentialRecord[]>;
  getCredential(id: string): Promise<CredentialRecord | null>;
  /** Changes what is given; `updatedAt` moves on every change except a test result alone. */
  updateCredential(id: string, patch: UpdateCredentialInput): Promise<CredentialRecord | null>;
  /**
   * Remove a login and detach it from every server that pulls with it, in one
   * go. Returns those servers' deployment ids, so each can say so in its activity.
   */
  deleteCredential(id: string): Promise<string[]>;
  /** The servers that pull with a login: deployment id and name. */
  listServersUsingCredential(id: string): Promise<{ deploymentId: string; name: string }[]>;
  /** Record that a login was just used to pull. */
  touchCredential(id: string, at: string): Promise<void>;

  // ── Two-factor (#229) ──────────────────────────────────────────────────────
  /** Store (or clear) a TOTP secret and whether it has been confirmed. */
  setUserTotp(id: string, totp: { secret: string | null; enabledAt: string | null }): Promise<UserRecord | null>;
  /** Replace every recovery code with a fresh set; the old ones stop working. */
  replaceRecoveryCodes(userId: string, codeHashes: string[]): Promise<void>;
  /** Spend one code if it exists. True when it did — a code works exactly once. */
  consumeRecoveryCode(userId: string, codeHash: string): Promise<boolean>;
  /** How many are left, so a person can be told before they run out. */
  countRecoveryCodes(userId: string): Promise<number>;

  registerNode(input: RegisterNodeInput): Promise<NodeRecord>;
  /** Remove a node record; detaches it from any deployments first. */
  deleteNode(id: string): Promise<void>;
  /**
   * The digest of a node's agent link token (#416). Kept out of `NodeRecord` on
   * purpose: node records are returned over HTTP, and this must never be.
   */
  setNodeLinkTokenHash(id: string, hash: string): Promise<void>;
  getNodeLinkTokenHash(id: string): Promise<string | null>;
  /**
   * A node's own agent token, sealed with SECRETS_KEY (#582) — never the token,
   * and never part of `NodeRecord`. `null` clears it. Deleting the node deletes it.
   */
  setNodeAgentToken(id: string, sealed: string | null): Promise<void>;
  /** Every node that holds an agent token, with the sealed value. */
  listNodeAgentTokens(): Promise<{ id: string; sealed: string }[]>;
  /** The CA of a node's agent (#608), in PEM; `null` clears it. Deleting the node deletes it. */
  setNodeAgentCa(id: string, pem: string | null): Promise<void>;
  /** Every node that has a CA of its own. */
  listNodeAgentCas(): Promise<{ id: string; pem: string }[]>;

  // Resource history — per-minute samples. Adding a row that exists replaces it.
  addNodeSamples(rows: NodeSampleRecord[]): Promise<void>;
  addServerSamples(rows: ServerSampleRecord[]): Promise<void>;
  /** A node's samples from `since` (inclusive), oldest first. */
  listNodeSamples(nodeId: string, since: string): Promise<NodeSampleRecord[]>;
  listServerSamples(deploymentId: string, since: string): Promise<ServerSampleRecord[]>;
  /** Drop every sample older than `cutoff`; returns how many went. */
  deleteSamplesBefore(cutoff: string): Promise<number>;

  createServerConfig(input: CreateServerConfigInput): Promise<ServerConfigRecord>;
  createDeployment(serverConfigId: string, nodeId: string | null): Promise<DeploymentRecord>;
  updateDeploymentStatus(id: string, patch: DeploymentStatusPatch): Promise<DeploymentRecord | null>;
  appendDeploymentEvent(deploymentId: string, event: string, message: string): Promise<void>;

  listDeployments(): Promise<DeploymentView[]>;
  /**
   * Deployments this person may see: the ones they own plus the ones shared with
   * them (#175). Shares are addressed by email until they are bound to accounts
   * (#176), so both identifiers are needed.
   */
  listDeploymentsForUser(user: { id: string; email: string }): Promise<DeploymentView[]>;
  getDeployment(id: string): Promise<DeploymentDetail | null>;
  /** Change an existing server's configuration; takes effect on its next start (#220). */
  updateDeploymentConfig(deploymentId: string, patch: UpdateServerConfigInput): Promise<ServerConfigRecord | null>;
  /** Hand a server to another account, share changes and all, in one go (#230). */
  transferDeploymentOwner(input: TransferOwnershipInput): Promise<ServerConfigRecord | null>;
  /** The server config behind a deployment (image/ports/env), for re-starting it. */
  getDeploymentConfig(deploymentId: string): Promise<ServerConfigRecord | null>;
  /** Remove a deployment and all of its child records (events/databases/backups/schedules/subusers). */
  deleteDeployment(id: string): Promise<void>;

  // Host ports (#233).
  listPortAllocations(filter: { nodeId?: string; deploymentId?: string }): Promise<PortAllocationRecord[]>;
  /**
   * Make a server's allocations exactly `ports` on `nodeId` (or none, with a
   * null node), in one step. Throws PortConflictError when another server holds
   * one of them — the unique constraint, not a prior read, is the guard.
   * The primary survives when its port is kept; otherwise the first port is.
   */
  replacePortAllocations(deploymentId: string, nodeId: string | null, ports: number[]): Promise<PortAllocationRecord[]>;
  /** Mark one of a server's ports as its primary. False when it holds no such port. */
  setPrimaryPort(deploymentId: string, port: number): Promise<boolean>;

  // Notifications (#236).
  createNotificationChannel(input: Omit<NotificationChannelRecord, 'id' | 'lastDeliveryAt' | 'lastError' | 'createdAt'>): Promise<NotificationChannelRecord>;
  listNotificationChannels(userIds: string[]): Promise<NotificationChannelRecord[]>;
  getNotificationChannel(id: string): Promise<NotificationChannelRecord | null>;
  updateNotificationChannel(
    id: string,
    patch: Partial<Pick<NotificationChannelRecord, 'events' | 'enabled' | 'lastDeliveryAt' | 'lastError'>>,
  ): Promise<NotificationChannelRecord | null>;
  /** Removes the channel and anything still queued for it. */
  deleteNotificationChannel(id: string): Promise<void>;
  enqueueDeliveries(rows: Array<{ channelId: string; event: string; payload: string }>): Promise<NotificationDeliveryRecord[]>;
  listDueDeliveries(now: string, limit: number): Promise<NotificationDeliveryRecord[]>;
  /**
   * Take a pending delivery for sending, if nobody else has. Conditional on the
   * attempt count read with it, so two drains that read the same row cannot
   * both win; the winner's next update moves the count on.
   */
  claimDelivery(id: string, attempts: number): Promise<boolean>;
  updateDelivery(id: string, patch: Partial<Pick<NotificationDeliveryRecord, 'status' | 'attempts' | 'nextAttemptAt' | 'lastError' | 'sentAt'>>): Promise<void>;
  listDeliveries(channelId: string, limit: number): Promise<NotificationDeliveryRecord[]>;

  // Managed databases (#109).
  createDatabase(input: CreateServerDatabaseInput): Promise<ServerDatabaseRecord>;
  listDatabases(deploymentId: string): Promise<ServerDatabaseRecord[]>;
  getDatabase(id: string): Promise<ServerDatabaseRecord | null>;
  deleteDatabase(id: string): Promise<void>;

  // The built-in reverse proxy's routes (proxyRoutes.ts): a domain on one entry
  // port. A domain already routed on that port is a `ProxyDomainTakenError`
  // from create and update, whatever the storage underneath.
  createProxyRoute(input: Omit<ProxyRouteRecord, 'id' | 'createdAt'>): Promise<ProxyRouteRecord>;
  /** One server's routes, or every route when no server is named. Oldest first. */
  listProxyRoutes(deploymentId?: string): Promise<ProxyRouteRecord[]>;
  /** Change where a route goes, who may use it, and its entry port and protocol; the domain stays. Null when there is no such route. */
  updateProxyRoute(id: string, patch: { containerPort?: number; lanOnly?: boolean; entryPort?: number; protocol?: RouteProtocol }): Promise<ProxyRouteRecord | null>;
  deleteProxyRoute(id: string): Promise<void>;

  // Backups (#110).
  createBackup(input: CreateServerBackupInput): Promise<ServerBackupRecord>;
  listBackups(deploymentId: string): Promise<ServerBackupRecord[]>;
  getBackup(id: string): Promise<ServerBackupRecord | null>;
  deleteBackup(id: string): Promise<void>;

  // Schedules (#111).
  createSchedule(input: CreateServerScheduleInput): Promise<ServerScheduleRecord>;
  listSchedules(deploymentId: string): Promise<ServerScheduleRecord[]>;
  listAllSchedules(): Promise<ServerScheduleRecord[]>;
  getSchedule(id: string): Promise<ServerScheduleRecord | null>;
  updateSchedule(id: string, patch: UpdateServerScheduleInput): Promise<ServerScheduleRecord | null>;
  deleteSchedule(id: string): Promise<void>;

  // Subusers (#112).
  createSubuser(input: CreateServerSubuserInput): Promise<ServerSubuserRecord>;
  listSubusers(deploymentId: string): Promise<ServerSubuserRecord[]>;
  getSubuser(id: string): Promise<ServerSubuserRecord | null>;
  /** The share held by one person on one server, if any — the authorization lookup. */
  getSubuserFor(deploymentId: string, email: string): Promise<ServerSubuserRecord | null>;
  /**
   * Bind every pending invitation addressed to `email` to that account and
   * activate it (#176). Called when the person first appears; returns how many
   * were claimed.
   */
  claimSubuserInvites(userId: string, email: string): Promise<number>;
  updateSubuserRole(id: string, role: string): Promise<ServerSubuserRecord | null>;
  deleteSubuser(id: string): Promise<void>;
  // ── Container groups ─────────────────────────────────────────────────────────
  createGroup(input: { name: string; userId: string; nodeId: string }): Promise<ServerGroupRecord>;
  getGroup(id: string): Promise<ServerGroupRecord | null>;
  listGroups(): Promise<ServerGroupRecord[]>;
  renameGroup(id: string, name: string): Promise<ServerGroupRecord | null>;
  setGroupEnv(id: string, env: Record<string, string>, secretEnvKeys: string[]): Promise<ServerGroupRecord | null>;
  createGroupBackup(input: { groupId: string; createdBy: string }): Promise<GroupBackupRecord>;
  updateGroupBackup(id: string, patch: { status: GroupBackupRecord['status']; note?: string | null }): Promise<GroupBackupRecord | null>;
  /** Newest first. */
  listGroupBackups(groupId: string): Promise<GroupBackupRecord[]>;
  getGroupBackup(id: string): Promise<GroupBackupRecord | null>;
  /** The server backups a group backup is made of. */
  listGroupBackupParts(groupBackupId: string): Promise<ServerBackupRecord[]>;
  /** The row only; its parts (if any are left) become the servers' own backups. */
  deleteGroupBackup(id: string): Promise<void>;
  createGroupSchedule(input: Omit<GroupScheduleRecord, 'id' | 'createdAt' | 'lastRunAt' | 'timezone' | 'enabled'> & { timezone?: string; enabled?: boolean }): Promise<GroupScheduleRecord>;
  listGroupSchedules(groupId: string): Promise<GroupScheduleRecord[]>;
  listAllGroupSchedules(): Promise<GroupScheduleRecord[]>;
  getGroupSchedule(id: string): Promise<GroupScheduleRecord | null>;
  updateGroupSchedule(id: string, patch: UpdateServerScheduleInput): Promise<GroupScheduleRecord | null>;
  deleteGroupSchedule(id: string): Promise<void>;
  /**
   * Delete a group; its remaining members become standalone servers (no group,
   * service name or start order), its schedules go, and what is left of its
   * backups becomes those servers' own.
   */
  deleteGroup(id: string): Promise<void>;
}

/** A service name is already used in that group: a hostname means one member. */
export class ServiceNameTakenError extends Error {
  constructor(serviceName: string) {
    super(`${serviceName} is already a member's name in this group`);
  }
}

/** A route's domain is already routed on that entry port somewhere on this platform. */
export class ProxyDomainTakenError extends Error {
  constructor(domain: string, port?: number) {
    super(port === undefined ? `${domain} is already routed` : `${domain} is already routed on port ${port}`);
  }
}
