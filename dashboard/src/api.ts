import { endExpiredSession } from './session';
import type { PlatformPermission } from './platformAccess';
// Typed client for the Orchestrator HTTP API (:9200). In dev the base URL is
// `/api`, which Vite proxies to the Orchestrator (see vite.config.ts); override
// with VITE_ORCHESTRATOR_URL for other setups. The JWT (set by the login page)
// is read from localStorage and sent as a Bearer token.

const BASE = (import.meta.env.VITE_ORCHESTRATOR_URL as string | undefined) ?? '/api';

export const TOKEN_KEY = 'nexusinfra.token';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export type DeploymentStatus = 'pending' | 'running' | 'stopped' | 'crashed' | 'failed';
export type NodeHealth = 'healthy' | 'degraded' | 'offline';

export interface NodeView {
  id: string;
  name: string;
  location?: string; // free-form label for a self-hosted node (e.g. "home-server")
  lastHeartbeat: string;
  cpuPercent: number | null;
  /** The node's real CPU count; null until its agent reports one (#261). */
  cpuCores?: number | null;
  ramUsedMb: number | null;
  ramTotalMb: number | null;
  diskUsedGb: number | null;
  diskTotalGb: number | null;
  /** The node's NVIDIA GPUs from its latest heartbeat; absent for a node without one it can see. */
  gpus?: NodeGpu[];
  health: NodeHealth;
  /** Drained on purpose (#258): still running, but taking nothing new. */
  /** The node's host-port pool (#233); null for none. */
  portRangeStart?: number | null;
  portRangeEnd?: number | null;
  maintenance?: boolean;
  /**
   * What the node has, what it has already promised, and what it is using (#275).
   * Three different numbers: "how much can I still give away" is answered by
   * `ramAvailableMb` / `cpuCoresAvailable`, which come from *committed*, never
   * from live usage.
   */
  capacity?: NodeCapacity;
  /**
   * Where the node is — only for `nodes.network` (absent otherwise): its
   * address, its agent's URL, how the control plane reaches it, and whether an
   * outbound node's link is up.
   */
  ipAddress?: string | null;
  agentUrl?: string | null;
  connection?: 'direct' | 'outbound';
  linked?: boolean;
}

/** One GPU on a node. A figure the driver cannot report is absent, never 0. */
export interface NodeGpu {
  index: number;
  name: string;
  utilPercent?: number;
  memUsedMb?: number;
  memTotalMb?: number;
  temperatureC?: number;
}

export interface NodeCapacity {
  ramTotalMb: number | null;
  /** Caps of the servers that hold capacity now: running, starting, or crashed with a restart policy. */
  ramCommittedMb: number;
  /** Caps of every server on the node, stopped ones included. Absent from an older orchestrator. */
  ramReservedMb?: number;
  ramUsedMb: number | null;
  ramAvailableMb: number | null;
  cpuCoresTotal: number | null;
  cpuCoresCommitted: number;
  cpuCoresReserved?: number;
  cpuUsedPercent: number | null;
  cpuCoresAvailable: number | null;
  /** Active servers promised more than the node has. */
  overCommitted: boolean;
  /** Would be over if the stopped servers started too. */
  overReserved?: boolean;
}

export interface DeploymentView {
  id: string;
  name: string;
  dockerImage: string;
  type: string;
  /** The account that owns this server — not necessarily the caller (#178). */
  userId?: string;
  /** The team this server is shared with, if any (#177). */
  teamId?: string | null;
  /** The caller's role on this server (#175) — absent only on older responses. */
  role?: 'owner' | 'admin' | 'operator' | 'viewer';
  nodeId: string | null;
  containerId: string | null;
  /** The caps this server was given — summed per node for "committed" (#261). */
  resourceLimits?: ResourceLimits;
  status: DeploymentStatus;
  startedAt: string | null;
  stoppedAt: string | null;
  createdAt: string;
  /** When billing stopped it for lack of credit, and why (#380); cleared when it next starts. */
  suspendedAt?: string | null;
  suspendedReason?: string | null;
  /** The container group it is in, and its hostname there; absent on older responses. */
  groupId?: string | null;
  serviceName?: string | null;
  /** What its healthcheck says while it runs; null without one. */
  health?: HealthStatus | null;
}

export type HealthStatus = 'starting' | 'healthy' | 'unhealthy';

/** A container healthcheck, as Docker runs it: `['CMD', ...]` or `['CMD-SHELL', '...']`. */
export interface Healthcheck {
  test: string[];
  intervalSec?: number;
  timeoutSec?: number;
  retries?: number;
  startPeriodSec?: number;
}

/** What the container runs and as whom, beyond the image's own defaults. */
export interface RunOptions {
  command?: string[];
  entrypoint?: string[];
  user?: string;
  workingDir?: string;
  healthcheck?: Healthcheck;
}

/** One member a group member starts after: once it runs, or once it is healthy. */
export interface StartAfterEntry {
  service: string;
  condition: 'started' | 'healthy';
}

export interface DeploymentEvent {
  id: string;
  event: string;
  message: string;
  timestamp: string;
}

export interface DeploymentDetail extends DeploymentView {
  events: DeploymentEvent[];
  /** Host port → container port, as configured at creation (#217). */
  ports: Record<string, string>;
  /**
   * The server's own environment variables (#218) — **only for who may edit the
   * server** (`server.edit`); everyone else gets `envKeys` alone.
   */
  env?: Record<string, string>;
  /** The private registry login the image is pulled with (`GET /registries`), or none. */
  registryCredentialId?: string | null;
  /** The variables' names, for everyone who can see the server. Absent on older responses. */
  envKeys?: string[];
  /** Names whose values the panel masks. */
  secretEnvKeys?: string[];
  /** Variables a catalogue app keeps for itself: shown, not editable. */
  lockedEnvKeys?: string[];
  /** Seconds it gets to shut down when stopped; null or absent = Docker's 10. */
  stopTimeoutSec?: number | null;
  resourceLimits: ResourceLimits;
  autoRestart: boolean;
  /**
   * Extra directories kept across restarts (#324). The egg's data directory and
   * any `VOLUME` the image declares are kept as well, without being listed here.
   * Absent on older responses.
   */
  persistPaths?: string[];
  /** Absent on older responses. */
  backupRetention?: BackupRetention;
  /** True while the server is being moved to another node (#234). */
  migrating?: boolean;
  /** The host ports this server holds on its node, and which is primary (#233). */
  portAllocations?: Array<{ port: number; primary: boolean }>;
  /** Command, entrypoint, user, working directory and healthcheck; absent on older responses. */
  run?: RunOptions;
  /** In a group: the members it starts after. */
  startAfter?: StartAfterEntry[];
}

export interface ResourceLimits {
  /** Absolute memory in MB; preferred over ramPercent and wins when both are set (#275). */
  ramMb?: number;
  /** Absolute CPU in cores, fractional allowed. Preferred over cpuPercent. */
  cpuCores?: number;
  cpuPercent?: number;
  ramPercent?: number;
  diskPercent?: number;
  swapPercent?: number;
  ioPriority?: 'low' | 'normal' | 'high';
  restartPolicy?: 'no' | 'on-failure' | 'always';
  oomKill?: boolean;
}

// ── Eggs (#231) — the recipes a server can be created from ────────────────────
export type EggVariableKind = 'string' | 'integer' | 'boolean' | 'choice' | 'version';

/** When a variable applies at all — `NEOFORGE_VERSION` only to NeoForge (#311). */
export interface EggVariableCondition {
  key: string;
  equals: string[];
}

export interface EggVariable {
  key: string;
  label: string;
  description: string;
  kind: EggVariableKind;
  default: string;
  /**
   * For `choice`, the allowed values. For `version`, the *suggestions* the
   * orchestrator resolved — never a closed set, since the list can be stale or
   * come from the offline fallback (#311).
   */
  options?: string[];
  min?: number;
  max?: number;
  showWhen?: EggVariableCondition;
  /** A blank answer is filled with a random secret by the API (#388). */
  generate?: 'password';
}

/** Whether `variable` applies, given the answers so far. Mirrors eggs.ts (#311). */
export function variableApplies(variable: EggVariable, values: Record<string, string>): boolean {
  if (!variable.showWhen) return true;
  return variable.showWhen.equals.includes(values[variable.showWhen.key] ?? '');
}

export interface Egg {
  id: string;
  name: string;
  description: string;
  dockerImage: string;
  ports: Record<string, string>;
  dataPath: string;
  variables: EggVariable[];
  /** Which variable is the JVM heap, when this server has one (#271). */
  memoryVariable?: string;
  /** How its status is asked. `minecraft` is also the one kind of game a domain can reach without a port. */
  query?: { protocol: 'minecraft' | 'bedrock' | 'a2s'; port: string };
}

/**
 * The egg catalogue. Fetched rather than bundled: the orchestrator owns the
 * recipes and validates against them, so the panel renders whatever it is told
 * about instead of keeping a copy that could drift.
 */
export function listEggs(): Promise<Egg[]> {
  return request('/eggs');
}

/** A version the wizard offers for an app, looked up by the orchestrator. */
export interface AppVersion {
  version: string;
  tag: string;
  /** `security`: past active support, still patched. `unknown`: nobody tracks it. */
  support: 'active' | 'security' | 'unknown';
  eol: string | null;
}

/** One entry of the app catalogue (`GET /apps`): a website kind, an app or a database. */
export interface AppEntry {
  id: string;
  name: string;
  kind: 'website' | 'app';
  category: 'web' | 'tools' | 'database' | 'admin';
  logo: string;
  description: string;
  image: string;
  port: number;
  database: { engines: DatabaseEngine[]; required: boolean } | null;
  /** Where uploaded site files go, for the website apps; null for the rest. */
  webRoot?: { path: string } | null;
  versions: AppVersion[];
  defaultTag: string | null;
}

export function listApps(): Promise<AppEntry[]> {
  return request('/apps');
}

/** Who stands behind an image on Docker Hub: Docker, a verified publisher, a sponsored project, or anybody. */
export type ImageSource = 'official' | 'verified' | 'open-source' | 'community';

/** One Docker Hub search result (`GET /images/search`). `name` is what to pull. */
export interface HubImage {
  name: string;
  description: string;
  source: ImageSource;
  stars: number | null;
  pulls: string | null;
}

/**
 * Images on Docker Hub, asked by the orchestrator. Community images only when
 * asked for. `reachable: false` means Docker Hub could not be asked.
 */
export function searchImages(query: string, community: boolean): Promise<{ reachable: boolean; results: HubImage[] }> {
  const params = new URLSearchParams({ q: query });
  if (community) params.set('community', 'true');
  return request(`/images/search?${params}`);
}

/** A Docker Hub image's tags, newest-updated first, `latest` at the top when it has one. */
export function imageTags(repo: string): Promise<{ reachable: boolean; tags: string[] }> {
  return request(`/images/tags?${new URLSearchParams({ repo })}`);
}

/**
 * Creating a server is one of two things, and the types say so: an egg decides
 * its own image (#231), or you name an image yourself. Requiring both would let
 * a caller send an image that is then ignored.
 */
export type CreateDeploymentInput = CreateDeploymentBase &
  ({
    eggId: string;
    eggValues?: Record<string, string>;
    dockerImage?: never;
    /** Import an existing directory on the node as this server's data (#268). */
    dataPath?: string;
  } | {
    dockerImage: string;
    /** A private registry's login to pull it with (`registries.use`). */
    registryCredentialId?: string | null;
    eggId?: never;
    appId?: never;
  }
  | {
    /** From the app catalogue: the entry decides image, port and data directories. */
    appId: string;
    /** Any image tag; the offered versions are suggestions. */
    appVersion?: string;
    /** A host port, `auto` from the node's range, or `none` for a server reached by a domain only. */
    hostPort?: number | 'auto' | 'none';
    /** A database made before the first start; the app's variables name it. */
    database?: { engine: DatabaseEngine };
    eggId?: never;
    dockerImage?: never;
  });

interface CreateDeploymentBase {
  name: string;
  ports?: Record<string, string>;
  /** An administrator's "Continue anyway" for ports outside the node's range (#520); refused (403) for anyone else. */
  allowPortsOutsideRange?: boolean;
  env?: Record<string, string>;
  /** Which of `env` the panel masks; generated passwords are added by the API. */
  secretEnvKeys?: string[];
  resourceLimits?: ResourceLimits;
  autoRestart?: boolean;
  type?: string;
  /** Pin the server to a node; omit to let the orchestrator pick the emptiest (#254). */
  nodeId?: string;
  /** Container directories to keep across restarts, beyond the egg's own (#324). */
  persistPaths?: string[];
  run?: RunOptions;
  /** Create it in this container group, on the group's node, under this hostname. */
  groupId?: string;
  serviceName?: string;
  startAfter?: Array<string | StartAfterEntry>;
}

/** Thrown when the API responds with a non-2xx status; carries the HTTP status. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /**
     * The parsed error body, when there was one.
     *
     * Some refusals carry a flag as well as a message — `totpRequired` (#229),
     * `enrolmentRequired` — and the panel has to act on them rather than only
     * display the sentence.
     */
    public readonly body: Record<string, unknown> | null = null
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** The server's mark on a 401 that means this sign-in is over (orchestrator `auth.ts`). */
export const SESSION_EXPIRED = 'session_expired';

/**
 * A 401 that says the sign-in is over goes to the login page — but only when this
 * request carried a session (a wrong password on a form is a 401 too, without the
 * mark). `body` is the error body when the caller already read it.
 */
async function endIfSessionExpired(res: Response, token: string | null, body?: unknown): Promise<void> {
  if (res.status !== 401 || !token) return;
  let parsed = body;
  if (parsed === undefined) {
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
  }
  if ((parsed as { code?: unknown } | null)?.code === SESSION_EXPIRED) endExpiredSession();
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(options.headers ?? {}),
    },
  });

  if (!res.ok) {
    let message = res.statusText;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = (await res.json()) as Record<string, unknown>;
      if (typeof parsed?.error === 'string') message = parsed.error;
    } catch {
      // non-JSON error body; keep the status text
    }
    await endIfSessionExpired(res, token, parsed);
    throw new ApiError(res.status, message, parsed);
  }

  if (res.status === 204) return undefined as T;
  // Some 2xx responses have no body (e.g. mkdir returns 201 with no payload);
  // parsing an empty body would throw, so treat "no JSON" as no content.
  try {
    return (await res.json()) as T;
  } catch {
    return undefined as T;
  }
}

// ── Accounts (#174) ───────────────────────────────────────────────────────────
/** A platform role's slug: `owner`, `admin`, `observer`, `user`, or one an administrator made. */
export type PlatformRole = string;

export interface CurrentUser {
  id: string;
  email: string;
  displayName: string;
  platformRole: PlatformRole;
  /** The role's name (`GET /me` only). */
  platformRoleName?: string;
  createdAt: string;
  /** Whether this account has a second factor confirmed (#229). */
  twoFactorEnabled?: boolean;
  /** Whether the address has been confirmed by a mailed link (#367). */
  emailVerified?: boolean;
  /** Locked out by an administrator: no sign-in, API tokens or SFTP. */
  disabled?: boolean;
  /** What this account may do to the panel (`GET /me` only) — read it with `hasPermission`. */
  permissions?: PlatformPermission[];
  /** The roles this account may create others with (`GET /me`, account managers only). */
  creatableRoles?: PlatformRole[];
  /** The role every new account gets — what the new-account form starts on (`GET /me`, account managers only). */
  defaultRole?: PlatformRole;
  /** The order of the boxes on the Servers page: group ids and `unassigned` (`GET /me` only). */
  groupOrder?: string[];
}

/** What the caller may do to one account — the orchestrator's rank rules, answered per row. */
export type AccountAction = 'password' | 'edit' | 'role' | 'disable' | 'delete';

/** An account as `GET /users` lists it. */
export interface AccountRow extends CurrentUser {
  allowed: AccountAction[];
  /** The roles the caller may change this account to. */
  assignableRoles: PlatformRole[];
}

/**
 * Accepts an email, or the legacy username for installs that predate accounts.
 *
 * `code` is a six-digit TOTP code or a recovery code (#229) — one field, because
 * the server tells them apart and asking someone which kind they are holding is
 * a question about our implementation, not theirs.
 */
/** What the person ticked on the login page. Each is sent only when ticked. */
export interface LoginOptions {
  /** A 7-day session instead of 12 hours. */
  keepSignedIn?: boolean;
  /** With a code: this browser may skip the code for the installation's days. */
  rememberDevice?: boolean;
}

export function login(
  email: string,
  password: string,
  code?: string,
  options: LoginOptions = {}
): Promise<{ token: string; mustEnrolTotp?: boolean }> {
  return request('/auth/login', {
    method: 'POST',
    body: JSON.stringify({
      email,
      password,
      ...(code ? { code } : {}),
      ...(options.keepSignedIn ? { keepSignedIn: true } : {}),
      ...(code && options.rememberDevice ? { rememberDevice: true } : {}),
    }),
  });
}

// ── Two-factor authentication (#229) ────────────────────────────────────────
export interface TotpStatus {
  enabled: boolean;
  enabledAt: string | null;
  recoveryCodesRemaining: number;
}

export function getTotpStatus(): Promise<TotpStatus> {
  return request('/me/totp');
}

/** Begin enrolment. Nothing is enforced until a code proves the secret was scanned. */
export function startTotpEnrolment(): Promise<{ secret: string; otpauthUrl: string }> {
  return request('/me/totp', { method: 'POST', body: JSON.stringify({}) });
}

/** Finish it. The recovery codes are shown once; the token replaces the current one. */
export function confirmTotpEnrolment(code: string): Promise<{ recoveryCodes: string[]; token: string }> {
  return request('/me/totp/verify', { method: 'POST', body: JSON.stringify({ code }) });
}

/** Turn it off. The password is required — a session alone is not enough. */
export function disableTotp(password: string): Promise<void> {
  return request('/me/totp', { method: 'DELETE', body: JSON.stringify({ password }) });
}

/** Self-registration — only reachable in the hosted edition; 403 otherwise. */
export function register(email: string, password: string, displayName?: string): Promise<{ token: string; user: CurrentUser }> {
  return request('/auth/register', { method: 'POST', body: JSON.stringify({ email, password, displayName }) });
}

export function getCurrentUser(): Promise<CurrentUser> {
  return request('/me');
}

/** Save the order of the boxes on the Servers page on the account. */
export function setGroupOrder(order: string[]): Promise<{ groupOrder: string[] }> {
  return request('/me/group-order', { method: 'PUT', body: JSON.stringify({ order }) });
}

// ── Sessions (#227) — where you are signed in, and ending it ─────────────────
export interface SessionView {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  userAgent: string | null;
  ipAddress: string | null;
  /** The session making this request. Never offered for removal as "another". */
  current: boolean;
}

export function listSessions(): Promise<SessionView[]> {
  return request('/me/sessions');
}

/** End one other session — the "that wasn't me" button. */
export function endSession(id: string): Promise<void> {
  return request(`/me/sessions/${id}`, { method: 'DELETE' });
}

/** End every session but this one. */
export function endOtherSessions(): Promise<void> {
  return request('/me/sessions', { method: 'DELETE' });
}

// ── Remembered devices — browsers that may skip the 2FA code a while ────────
export interface RememberedDevice {
  id: string;
  /** Browser and system, from its user agent ("Firefox on Windows"); null when it sent none. */
  label: string | null;
  createdAt: string;
  /** When it stops skipping the code — fixed when it was ticked, never renewed. */
  expiresAt: string;
  lastUsedAt: string | null;
  /** The browser making this request. */
  current: boolean;
}

export function listRememberedDevices(): Promise<RememberedDevice[]> {
  return request('/me/devices');
}

/** Forget one: that browser is asked for the code at its next sign-in. */
export function forgetDevice(id: string): Promise<void> {
  return request(`/me/devices/${id}`, { method: 'DELETE' });
}

export function forgetAllDevices(): Promise<void> {
  return request('/me/devices', { method: 'DELETE' });
}

// ── API tokens (#228) — a credential a script can hold ──────────────────────
/** `write` covers anything that changes state; `admin` covers the panel itself. */
export type ApiScope = 'write' | 'admin';

export interface ApiTokenView {
  id: string;
  name: string;
  scopes: ApiScope[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

/** The one response that carries the secret. It is not recoverable afterwards. */
export interface CreatedApiToken extends ApiTokenView {
  secret: string;
}

export function listApiTokens(): Promise<ApiTokenView[]> {
  return request('/me/tokens');
}

export function createApiToken(name: string, scopes: ApiScope[], expiresAt?: string | null): Promise<CreatedApiToken> {
  return request('/me/tokens', { method: 'POST', body: JSON.stringify({ name, scopes, expiresAt: expiresAt ?? null }) });
}

export function revokeApiToken(id: string): Promise<void> {
  return request(`/me/tokens/${id}`, { method: 'DELETE' });
}

/** End this session server-side, so the token stops working immediately. */
export function logoutSession(): Promise<void> {
  return request('/auth/logout', { method: 'POST' });
}

export function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  return request('/me/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) });
}

/** Administrator-only account list — how a panel admin sees who has access. */
export function listUsers(): Promise<AccountRow[]> {
  return request('/users');
}

/**
 * Set somebody's password without their old one (#226) — the community edition's
 * answer to a forgotten password. Ends every session that account has.
 */
export function resetUserPassword(id: string, newPassword: string): Promise<void> {
  return request(`/users/${id}/password`, { method: 'POST', body: JSON.stringify({ newPassword }) });
}

/** Change an account's role, name, address or whether it is disabled — the rank rules decide. */
export function updateUser(
  id: string,
  patch: { platformRole?: PlatformRole; displayName?: string; email?: string; disabled?: boolean }
): Promise<CurrentUser> {
  return request(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

/**
 * Delete an account. One that owns servers or teams needs `newOwnerId` — without
 * it the API answers 409 with `{ servers, teams }` (an `ApiError` whose `body` has them).
 */
export function deleteUser(id: string, newOwnerId?: string): Promise<{ serversMoved: number; teamsMoved: number }> {
  return request(`/users/${id}`, { method: 'DELETE', body: JSON.stringify(newOwnerId ? { newOwnerId } : {}) });
}

/** Administrator-created account: the way in when self-registration is closed. */
export function createUser(input: { email: string; password: string; displayName?: string; platformRole?: PlatformRole }): Promise<CurrentUser> {
  return request('/users', { method: 'POST', body: JSON.stringify(input) });
}

// ── Platform roles ────────────────────────────────────────────────────────────
/** How the Roles editor groups permissions. */
export type PermissionGroup = 'servers' | 'nodes' | 'proxy' | 'accounts' | 'system' | 'other';

/** One platform permission, with the words the panel shows — from the orchestrator, never copied here. */
export interface PermissionInfo {
  id: PlatformPermission;
  group: PermissionGroup;
  label: string;
  /** A permission this one only adds to: a role holds it only with that one too. */
  requires?: PlatformPermission;
}

/** A platform role as `GET /roles` lists it, with what the caller may do to it. */
export interface PlatformRoleInfo {
  slug: PlatformRole;
  name: string;
  builtIn: boolean;
  /** Owner and admin: every permission, always. */
  locked: boolean;
  permissions: PlatformPermission[];
  /** How many accounts have it. */
  accounts: number;
  editable: boolean;
  deletable: boolean;
  /** Permissions this role can never be given here (the default role on hosted). */
  forbidden: PlatformPermission[];
  /** Every new account gets this role. */
  isDefault: boolean;
  /** Whether the caller may make it the default. */
  canMakeDefault: boolean;
}

export interface RolesAnswer {
  permissions: PermissionInfo[];
  roles: PlatformRoleInfo[];
  canCreate: boolean;
  /** The slug of the role every new account gets. */
  defaultRole: PlatformRole;
}

export function listRoles(): Promise<RolesAnswer> {
  return request('/roles');
}

export function createRole(input: { name: string; permissions: PlatformPermission[] }): Promise<PlatformRoleInfo> {
  return request('/roles', { method: 'POST', body: JSON.stringify(input) });
}

export function updateRole(slug: string, patch: { name?: string; permissions?: PlatformPermission[] }): Promise<PlatformRoleInfo> {
  return request(`/roles/${encodeURIComponent(slug)}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

/** Make a role the one every new account gets. */
export function setDefaultRole(slug: string): Promise<PlatformRoleInfo> {
  return request('/roles/default', { method: 'PUT', body: JSON.stringify({ slug }) });
}

/** Delete a role; its accounts move to `replacement` (the default role when absent). */
export function deleteRole(slug: string, replacement?: string): Promise<{ accountsMoved: number }> {
  return request(`/roles/${encodeURIComponent(slug)}`, { method: 'DELETE', body: JSON.stringify(replacement ? { replacement } : {}) });
}

// ── Runtime config (edition flag) ─────────────────────────────────────────────
export type Edition = 'community' | 'hosted';

export interface AppConfig {
  edition: Edition;
  /** Whether a forgotten password can be reset by email here (#344). */
  passwordResetByEmail?: boolean;
  /** The port SFTP listens on (#235), or null when it is off. */
  sftpPort?: number | null;
  /** Whether this installation confirms email addresses (#367); a top-up then needs a confirmed one. */
  emailVerification?: boolean;
  /** Hosted only, when configured (#435, #436): a link to FinVault, and the payee a top-up's QR names. */
  finvault?: { url: string | null; payee: { name: string; iban: string } | null };
  /** TEMPORARY (#439): hosted, with BILLING_TEST_TOOLS=true — the Customers page shows its test tools. */
  billingTestTools?: boolean;
  /** The release the server runs (#447). */
  version?: string;
  /** What this control plane supports beyond the basics — `agent-link` (#416), `fleet-install` (#522). */
  features?: string[];
}

/** One server's disk use (#347); a null is something the node could not measure. */
export interface DeploymentDisk {
  deploymentId: string;
  measuredAt: string;
  volumesBytes: number | null;
  writableBytes: number | null;
  volumes: Array<{ name: string; path: string | null; bytes: number | null }>;
}

export function getDeploymentDisk(id: string): Promise<DeploymentDisk> {
  return request(`/deployments/${id}/disk`);
}

/**
 * What a game server says about itself (#382). Only `online` carries figures;
 * `players` is null when the server hides its count, which is not zero.
 */
export interface ServerQuery {
  status: 'online' | 'offline' | 'stopped' | 'unsupported' | 'unknown';
  protocol: 'minecraft' | 'bedrock' | 'a2s' | null;
  players: { online: number; max: number } | null;
  version: string | null;
  motd: string | null;
  name: string | null;
  map: string | null;
  latencyMs: number | null;
  checkedAt: string;
  error?: string;
}

export function getServerQuery(id: string): Promise<ServerQuery> {
  return request(`/deployments/${id}/query`);
}

/** Every server on a node by disk use, largest first — administrators only (#347). */
export function getNodeDisk(nodeId: string): Promise<{ measuredAt: string; deployments: Array<Omit<DeploymentDisk, 'measuredAt'> & { name: string | null; known: boolean }> }> {
  return request(`/nodes/${encodeURIComponent(nodeId)}/disk`);
}

/** One stored history: a point per bucket that had data; a missing bucket is a gap. */
export interface History<P> {
  range: '1h' | '3h' | '24h' | '7d';
  bucketMinutes: number;
  from: string;
  to: string;
  points: P[];
}

export interface NodeHistoryPoint {
  at: string;
  /** Share of the whole machine. */
  cpuPercent: number;
  cpuCores: number | null;
  ramUsedMb: number;
  ramTotalMb: number | null;
  diskUsedGb: number | null;
  diskTotalGb: number | null;
  /** All of the node's GPUs together: average utilisation, memory added up. Null where it reported none. */
  gpuPercent: number | null;
  gpuMemUsedMb: number | null;
  gpuMemTotalMb: number | null;
}

export interface ServerHistoryPoint {
  at: string;
  /** Per core, as `docker stats`: 150 = one and a half cores. */
  cpuPercent: number;
  /** What it was measured against: its CPU cap, or the machine's cores. */
  cpuCores: number;
  memUsedMb: number;
  memLimitMb: number;
  rxKbps: number;
  txKbps: number;
}

/** A node's resource history (administrators). */
export function getNodeHistory(nodeId: string, range: History<unknown>['range']): Promise<History<NodeHistoryPoint>> {
  return request(`/nodes/${encodeURIComponent(nodeId)}/history?range=${range}`);
}

/** A server's resource history (anyone who may see the server). */
export function getServerHistory(deploymentId: string, range: History<unknown>['range']): Promise<History<ServerHistoryPoint>> {
  return request(`/deployments/${encodeURIComponent(deploymentId)}/history?range=${range}`);
}

/** A group's history: the members' summed as `points` (from the API's `total`), and each member's own. */
export type GroupHistory = History<ServerHistoryPoint> & { members: Array<{ deploymentId: string; name: string; points: ServerHistoryPoint[] }> };

export async function getGroupHistory(groupId: string, range: History<unknown>['range']): Promise<GroupHistory> {
  const h = await request<Omit<GroupHistory, 'points'> & { total: ServerHistoryPoint[] }>(`/groups/${encodeURIComponent(groupId)}/history?range=${range}`);
  return { ...h, points: h.total };
}

/** Ask for a reset link (#344). The answer is the same whether or not the account exists. */
export function requestPasswordReset(email: string): Promise<{ status: string; message: string }> {
  return request('/auth/password-reset', { method: 'POST', body: JSON.stringify({ email }) });
}

/** Set a new password with the token from the mailed link (#344). */
export function confirmPasswordReset(token: string, newPassword: string): Promise<void> {
  return request('/auth/password-reset/confirm', { method: 'POST', body: JSON.stringify({ token, newPassword }) });
}

/** Spend the link from the confirmation mail (#367). Public: no session needed. */
export function confirmEmail(token: string): Promise<{ status: string }> {
  return request('/auth/verify-email/confirm', { method: 'POST', body: JSON.stringify({ token }) });
}

/** Ask for the confirmation mail again, for the signed-in account. */
export function requestEmailVerification(): Promise<{ status: 'sent' | 'verified'; email?: string }> {
  return request('/me/verify-email', { method: 'POST' });
}

/** Public config — read before login to decide whether billing UI renders (#144). */
export function getConfig(): Promise<AppConfig> {
  return request('/config');
}

// ── System (#447, platform administrators) ─────────────────────────────────
export interface SystemComponent {
  service: string;
  nodeId?: string;
  label: string;
  reachable: boolean;
  version: string | null;
  edition: string | null;
  problem?: string;
}

export interface SystemFeature {
  id: string;
  label: string;
  state: 'on' | 'off' | 'warning';
  summary: string;
  variables: string[];
}

export interface SystemReport {
  components: SystemComponent[];
  versionProblem: string | null;
  features: SystemFeature[];
}

export function getSystemReport(): Promise<SystemReport> {
  return request('/admin/system');
}

// ── Private registry logins (community; orchestrator registryRoutes.ts) ────────
export type RegistryTestResult = 'ok' | 'unauthorized' | 'unreachable';

/** A stored login as a manager sees it. The password or token is never sent back. */
export interface RegistryLogin {
  id: string;
  label: string;
  host: string;
  username?: string;
  hasSecret?: true;
  createdBy?: string;
  updatedBy?: string | null;
  createdAt?: string;
  updatedAt?: string;
  lastTestedAt?: string | null;
  lastTestResult?: RegistryTestResult | null;
  lastTestMessage?: string | null;
  lastUsedAt?: string | null;
  /** Managers only: the servers that pull with it. */
  servers?: { deploymentId: string; name: string }[];
}

export interface RegistryList {
  /** False without a usable SECRETS_KEY: nothing can be stored. */
  available: boolean;
  problem: string | null;
  items: RegistryLogin[];
}

export interface RegistryTest {
  result: RegistryTestResult;
  message: string;
}

export function listRegistries(): Promise<RegistryList> {
  return request('/registries');
}

export function addRegistry(input: { label?: string; host: string; username: string; secret: string }): Promise<{ credential: RegistryLogin; test: RegistryTest }> {
  return request('/registries', { method: 'POST', body: JSON.stringify(input) });
}

export function testRegistry(id: string): Promise<{ credential: RegistryLogin; test: RegistryTest }> {
  return request(`/registries/${encodeURIComponent(id)}/test`, { method: 'POST' });
}

export function removeRegistry(id: string): Promise<void> {
  return request(`/registries/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export interface RegistryTags {
  reachable: boolean;
  unauthorized: boolean;
  tags: string[];
  message?: string;
}

/** An image's tags on its private registry, asked with a login (`registries.use`). */
export function registryTags(id: string, image: string): Promise<RegistryTags> {
  return request(`/registries/${encodeURIComponent(id)}/tags?image=${encodeURIComponent(image)}`);
}

// ── Billing (hosted edition; proxied through the orchestrator, #149) ───────────
export interface CreditWallet {
  userId: string;
  balance: number;
  currency: string;
}

export interface BillingPlan {
  id: string;
  name: string;
  pricePerHour: number;
  currency: string;
  freeHoursPerMonth: number;
  maxServers: number;
  maxDatabases: number;
}

/** How a hosted plan charges (#297) — the same constants the Billing Bridge computes with. */
export interface ChargingModel {
  basis: 'runtime-hours';
  pricePerHour: number;
  currency: string;
  freeHoursPerMonth: number;
  sizeFactor: { standardCpuPercent: number; standardRamPercent: number; minimum: number };
}

/** What a hosted plan allows; null means no ceiling. */
export interface Entitlements {
  planId: string;
  planName: string;
  maxServers: number | null;
  maxDatabases: number | null;
  maxRamMb: number | null;
  maxBackupsPerServer: number | null;
  charging: ChargingModel;
}

export interface EntitlementUsage {
  servers: number;
  databases: number;
  ramMb: number;
  uncappedServers: number;
}

/** Your plan and how much of it is spent (hosted, #297). 404 where no plan applies. */
export function getEntitlements(): Promise<{ entitlements: Entitlements; usage: EntitlementUsage }> {
  return request('/me/entitlements');
}

export interface BillingUsage {
  hours: number;
  cost: number;
  plan: BillingPlan;
}

export interface LedgerEntry {
  id: string;
  userId: string;
  type: 'topup' | 'charge';
  amount: number;
  currency: string;
  reference: string;
  /** `expired`: FinVault did not confirm it in time (#298) — not final; a late confirmation still credits. */
  status: 'pending' | 'confirmed' | 'failed' | 'expired';
  description: string;
  /** Why a top-up failed, in FinVault's words (#351). */
  failureReason?: string | null;
  /** The FinVault address a top-up's request went to (#445); null when it is paid by QR alone. */
  payerEmail?: string | null;
  createdAt: string;
}

export function getWallet(): Promise<CreditWallet> {
  return request('/billing/wallet');
}

export function getUsage(): Promise<BillingUsage> {
  return request('/billing/usage');
}

// ── Plans and the provider's view (#369, hosted) ────────────────────────────

/** A plan in the catalogue. */
export interface BillingPlanOption {
  id: string;
  name: string;
  pricePerHour: number;
  currency: string;
  freeHoursPerMonth: number;
  maxServers: number;
  maxDatabases: number;
  maxRamMb: number | null;
  maxBackupsPerServer: number | null;
  /** False once retired: accounts on it keep it, nobody new may choose it. */
  active: boolean;
}

export interface PlanOptions {
  currentPlanId: string;
  /** `problem` says why this account's servers do not fit the plan, or is null. */
  plans: Array<BillingPlanOption & { problem: string | null }>;
}

export function getPlanOptions(): Promise<PlanOptions> {
  return request('/billing/plans');
}

export function choosePlan(planId: string): Promise<BillingPlanOption> {
  return request('/billing/plan', { method: 'PUT', body: JSON.stringify({ planId }) });
}

/** One account as the provider sees it. */
export interface BillingAccount {
  userId: string;
  email: string;
  displayName: string;
  platformRole: PlatformRole;
  createdAt: string;
  servers: number;
  runningServers: number;
  planId: string | null;
  planName: string | null;
  balance: number;
  /** Balance less usage not yet charged. */
  available: number;
  /** Null when billing has never heard of the account. */
  canRun: boolean | null;
  currency: string;
  hours: number;
  cost: number;
}

type PlanFields = Pick<BillingPlanOption, 'name' | 'pricePerHour' | 'freeHoursPerMonth' | 'maxServers' | 'maxDatabases' | 'maxRamMb' | 'maxBackupsPerServer'>;

export function adminListPlans(): Promise<BillingPlanOption[]> {
  return request('/billing/admin/plans');
}

export function adminCreatePlan(plan: PlanFields): Promise<BillingPlanOption> {
  return request('/billing/admin/plans', { method: 'POST', body: JSON.stringify(plan) });
}

export function adminUpdatePlan(id: string, changes: Partial<PlanFields> & { active?: boolean }): Promise<BillingPlanOption> {
  return request(`/billing/admin/plans/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(changes) });
}

export function adminListAccounts(): Promise<BillingAccount[]> {
  return request('/billing/admin/accounts');
}

export function adminSetAccountPlan(userId: string, planId: string): Promise<BillingPlanOption> {
  return request(`/billing/admin/accounts/${encodeURIComponent(userId)}/plan`, { method: 'PUT', body: JSON.stringify({ planId }) });
}

/** TEMPORARY test tools (#439): the billing clock, which only moves forward. */
export interface TestClock {
  now: string;
  offsetHours: number;
}

export function adminTestClock(): Promise<TestClock> {
  return request('/billing/admin/test/clock');
}

export function adminAdvanceTestClock(hours: number): Promise<TestClock> {
  return request('/billing/admin/test/clock', { method: 'POST', body: JSON.stringify({ hours }) });
}

/** Puts the account on its own test plan with these numbers (anything left out stays as it is). */
export function adminSetTestPlan(userId: string, change: { pricePerHour?: number; freeHoursPerMonth?: number }): Promise<BillingPlanOption> {
  return request(`/billing/admin/test/accounts/${encodeURIComponent(userId)}/plan`, { method: 'POST', body: JSON.stringify(change) });
}

/** A negative amount removes credit. The reason is shown to the customer. */
export function adminAdjustCredit(userId: string, amount: number, reason: string): Promise<{ wallet: CreditWallet }> {
  return request(`/billing/admin/accounts/${encodeURIComponent(userId)}/credit`, { method: 'POST', body: JSON.stringify({ amount, reason }) });
}

/** What an account has left to spend, and whether it may run servers (#365). */
export interface CreditStanding {
  balance: number;
  /** Used this cycle and not yet charged to the balance. */
  accrued: number;
  available: number;
  freeHoursLeft: number;
  canRun: boolean;
  currency: string;
  /** Hours what is left lasts at the running servers' rate (#379); null when nothing is running. Absent from an older bridge. */
  hoursLeft?: number | null;
  /** Whether that is under the installation's warning threshold. */
  runsLow?: boolean;
}

export function getStanding(): Promise<CreditStanding> {
  return request('/billing/standing');
}

export function getLedger(): Promise<LedgerEntry[]> {
  return request('/billing/ledger');
}

/** `payerEmail` is the FinVault account that was asked to pay — where the customer goes to approve it (#351). */
/**
 * How a top-up is paid (#445): a payment request in a FinVault account — the
 * signed-in one's own address unless `finvaultEmail` names another — or, with
 * `payWith: 'qr'`, no request in anybody's inbox, only the QR code.
 */
export type TopUpPayer = { payWith: 'qr' } | { payWith?: 'email'; finvaultEmail?: string };

export function topUp(amount: number, payer: TopUpPayer = {}): Promise<{ status: string; reference: string; payerEmail?: string | null }> {
  return request('/billing/topup', { method: 'POST', body: JSON.stringify({ amount, ...payer }) });
}

/**
 * Which node an automatically-placed server would land on right now (#309).
 *
 * Asked rather than worked out here: the form used to reimplement the rule and
 * got it wrong — it filtered neither unhealthy nor draining nodes — so with two
 * or more nodes it could describe a machine the server never lands on.
 *
 * A preview, not a reservation: placement is decided again at creation.
 */
export function getPlacement(): Promise<{ nodeId: string | null }> {
  return request('/placement');
}

export function listNodes(): Promise<NodeView[]> {
  return request('/nodes');
}

// ── Service monitoring (Control Room, proxied via the orchestrator, #157) ──────
export interface MonitoredService {
  source: string;
  status: NodeHealth;
  lastSeenMsAgo: number;
  /** Share of observed time this source was healthy, 0–100 (#165). */
  uptimePercent?: number;
}

export interface MonitoringSnapshot {
  monitored: MonitoredService[];
  reachable: boolean;
  /** Whether any event failed to process and is sitting in the DLQ (#243). */
  deadLetters?: DeadLetterSnapshot;
}

export interface DeadLetterSnapshot {
  status: 'empty' | 'messages-waiting' | 'unknown';
  depth: number | null;
  error?: string;
}

/** The Control Room's live view of every service/node heartbeat on the bus. */
export function getMonitoring(): Promise<MonitoringSnapshot> {
  return request('/monitoring');
}

/** Register (or relabel) a node's metadata (#113). It reads offline until its agent connects. */
export function registerNode(input: { id?: string; name?: string; location?: string }): Promise<NodeView> {
  return request('/nodes', { method: 'POST', body: JSON.stringify(input) });
}

// ── Installing a node through NexusFleet (#522, with the `fleet-install` feature) ──
export interface FleetInstallInput {
  address: string;
  user: string;
  port?: number;
  name?: string;
  location?: string;
  /** A freshly installed machine: the user's login password, and its sudo password when it differs. */
  password?: string;
  sudoPassword?: string;
}

export type FleetJobState = 'queued' | 'running' | 'succeeded' | 'failed';

/** A NexusFleet install job, as its runner reports it. `results` are NexusFleet's InstallResult objects. */
export interface FleetJob {
  id: string;
  state: FleetJobState;
  address?: string;
  name?: string | null;
  createdAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  results?: unknown[];
  log?: string[];
  /** The newest log line while the job runs: which step NexusFleet is on. */
  progress?: { at?: string; step?: string; message?: string } | null;
  error?: string | null;
}

/** The runner's public SSH key, for the new machine's authorized_keys. */
export function getFleetSshKey(): Promise<{ publicKey: string }> {
  return request('/nodes/install/ssh-key');
}

/** Start installing a machine. A bad field answers 400 with `problems` (on the `ApiError`'s body). */
export function startFleetInstall(input: FleetInstallInput): Promise<{ jobId: string }> {
  return request('/nodes/install', { method: 'POST', body: JSON.stringify(input) });
}

/** Several machines at once (#579): `machines` with their own address (and user or name), the rest shared. */
export interface FleetInstallBatchInput extends Omit<FleetInstallInput, 'address' | 'name'> {
  machines: Array<{ address: string; user?: string; name?: string }>;
}

/** One line of a batch's answer: the machine's job, or why the runner did not take it. */
export interface FleetBatchJob {
  address: string;
  jobId?: string;
  error?: string;
  problems?: string[];
}

/** Start one job per machine. A bad list answers 400 with `problems` naming each machine. */
export function startFleetInstallBatch(input: FleetInstallBatchInput): Promise<{ jobs: FleetBatchJob[] }> {
  return request('/nodes/install/batch', { method: 'POST', body: JSON.stringify(input) });
}

export function getFleetInstallJob(jobId: string): Promise<FleetJob> {
  return request(`/nodes/install/${encodeURIComponent(jobId)}`);
}

/** Drain a node, or put it back in the placement pool (#258). Platform admins only. */
export function setNodeMaintenance(id: string, maintenance: boolean): Promise<NodeView> {
  return request(`/nodes/${id}/maintenance`, { method: 'PATCH', body: JSON.stringify({ maintenance }) });
}

export function deregisterNode(id: string): Promise<void> {
  return request(`/nodes/${id}`, { method: 'DELETE' });
}

/** Filtering and paging for the server list (#237). */
export interface DeploymentQuery {
  /** Case-insensitive substring of the name. */
  q?: string;
  status?: string;
  /** A node id, or `unassigned` for servers not placed anywhere. */
  nodeId?: string;
  /** false leaves out members of container groups, true keeps only them. */
  grouped?: boolean;
  limit?: number;
  offset?: number;
}

export interface Page<T> {
  items: T[];
  /** How many match the filter in total — not how many are in `items`. */
  total: number;
  limit: number;
  offset: number;
}

/**
 * One page of the servers this account can see.
 *
 * The envelope is deliberate: a page of rows with no count beside it cannot tell
 * anyone there is more, and a list that silently shows the first 25 of 200 is
 * worse than the unbounded one it replaced.
 */
export function listDeployments(query: DeploymentQuery = {}): Promise<Page<DeploymentView>> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  const qs = params.toString();
  return request(`/deployments${qs ? `?${qs}` : ''}`);
}

/**
 * Every server the caller can see, for the places that genuinely need all of
 * them — the overview's counts, a node's hosted list.
 *
 * Named so the cost is visible at the call site: it walks the pages rather than
 * pretending the first one is everything.
 */
export async function listAllDeployments(query: DeploymentQuery = {}): Promise<DeploymentView[]> {
  const limit = 200;
  const all: DeploymentView[] = [];
  for (let offset = 0; ; offset += limit) {
    const page = await listDeployments({ ...query, limit, offset });
    all.push(...page.items);
    if (all.length >= page.total || page.items.length === 0) return all;
  }
}

export function getDeployment(id: string): Promise<DeploymentDetail> {
  return request(`/deployments/${id}`);
}

export function createDeployment(input: CreateDeploymentInput): Promise<DeploymentDetail> {
  return request('/deployments', { method: 'POST', body: JSON.stringify(input) });
}

/**
 * A server's audit trail, newest first (#223). Written since the beginning and
 * never read back until now, which is why "who stopped this" was unanswerable.
 */
export function listDeploymentEvents(id: string, opts: { limit?: number; offset?: number } = {}): Promise<DeploymentEvent[]> {
  const q = new URLSearchParams();
  if (opts.limit != null) q.set('limit', String(opts.limit));
  if (opts.offset != null) q.set('offset', String(opts.offset));
  const qs = q.toString();
  return request(`/deployments/${id}/events${qs ? `?${qs}` : ''}`);
}

export interface UpdateDeploymentInput {
  name?: string;
  /** An administrator's "Continue anyway" for ports outside the node's range (#520); refused (403) for anyone else. */
  allowPortsOutsideRange?: boolean;
  /** Edit an egg server through its own variables (#272), validated server-side. */
  eggValues?: Record<string, string>;
  dockerImage?: string;
  ports?: Record<string, string>;
  env?: Record<string, string>;
  /** Which variables to mask; omitted keeps the stored marks for the names still there. */
  secretEnvKeys?: string[];
  /** Seconds to shut down when stopped (1–600); null = Docker's default. */
  stopTimeoutSec?: number | null;
  resourceLimits?: ResourceLimits;
  autoRestart?: boolean;
  persistPaths?: string[];
  /** Attach, change (`registries.use`) or drop (`null`) the registry login the image is pulled with. */
  registryCredentialId?: string | null;
  /** Replaces the run options whole; `{}` goes back to the image's defaults. */
  run?: RunOptions;
}

/**
 * Change an existing server's configuration (#220). Omitted fields are left
 * alone, and nothing restarts — the change lands on the server's next start.
 */
export function updateDeployment(id: string, patch: UpdateDeploymentInput): Promise<DeploymentDetail> {
  return request(`/deployments/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export function stopDeployment(id: string): Promise<{ status: string; deploymentId: string }> {
  return request(`/deployments/${id}/stop`, { method: 'POST' });
}

/** Force-terminate (SIGKILL) a container that will not stop gracefully (#253). */
export function killDeployment(id: string): Promise<{ status: string; deploymentId: string }> {
  return request(`/deployments/${id}/kill`, { method: 'POST' });
}

export function restartDeployment(id: string): Promise<{ status: string; deploymentId: string }> {
  return request(`/deployments/${id}/restart`, { method: 'POST' });
}

export function startDeployment(id: string): Promise<{ status: string; deploymentId: string }> {
  return request(`/deployments/${id}/start`, { method: 'POST' });
}

/** Servers that run together on one node, reach each other by service name, and start in order. */
export interface ServerGroup {
  id: string;
  name: string;
  userId: string;
  nodeId: string;
  createdAt: string;
  /** running, partial, stopped — or empty with no members. */
  status: 'empty' | 'running' | 'partial' | 'stopped';
  /** What the caller may do to it: every member has to allow it. */
  allowed: GroupAllowed;
  /** Variables every member starts with: the names for everyone, values only with `edit`. */
  envKeys?: string[];
  env?: Record<string, string>;
  secretEnvKeys?: string[];
  /** Its current or last start/stop, since the orchestrator started. */
  run: GroupRunState | null;
  members: GroupMember[];
}

/** What the caller may do to a group; each needs that permission on every member (older orchestrators send only the first five). */
export interface GroupAllowed {
  start: boolean;
  stop: boolean;
  restart: boolean;
  edit: boolean;
  delete: boolean;
  stats?: boolean;
  logs?: boolean;
  backups?: boolean;
  schedules?: boolean;
}

export interface GroupRunState {
  /** A control, or restoring a group backup. */
  action: GroupAction | 'restore';
  state: 'running' | 'done' | 'failed';
  step: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface GroupMember {
  id: string;
  name: string;
  serviceName: string | null;
  startAfter: StartAfterEntry[];
  status: DeploymentStatus;
  health: HealthStatus | null;
  hasHealthcheck: boolean;
  ports: Record<string, string>;
  nodeId: string | null;
}

export type GroupAction = 'start' | 'stop' | 'restart';

/** A group change that worked, with a note when a running member joins its network only on its next start. */
export type GroupChange = ServerGroup & { note?: string };

export function listGroups(): Promise<ServerGroup[]> {
  return request('/groups');
}

export function getGroup(id: string): Promise<ServerGroup> {
  return request(`/groups/${encodeURIComponent(id)}`);
}

export function createGroup(input: { name: string; nodeId: string }): Promise<ServerGroup> {
  return request('/groups', { method: 'POST', body: JSON.stringify(input) });
}

export function renameGroup(id: string, name: string): Promise<ServerGroup> {
  return request(`/groups/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ name }) });
}

/** An existing server of the group's owner, on its node, joins under `serviceName`. */
export function addGroupMember(id: string, input: { deploymentId: string; serviceName: string; startAfter?: StartAfterEntry[] }): Promise<GroupChange> {
  return request(`/groups/${encodeURIComponent(id)}/members`, { method: 'POST', body: JSON.stringify(input) });
}

export function updateGroupMember(id: string, deploymentId: string, patch: { serviceName?: string; startAfter?: StartAfterEntry[] }): Promise<GroupChange> {
  return request(`/groups/${encodeURIComponent(id)}/members/${encodeURIComponent(deploymentId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

/** The member leaves and is a standalone server; its group hostname stops working. */
export function removeGroupMember(id: string, deploymentId: string): Promise<ServerGroup> {
  return request(`/groups/${encodeURIComponent(id)}/members/${encodeURIComponent(deploymentId)}`, { method: 'DELETE' });
}

/** Start in order, stop in reverse, or both; answers once the run is under way. */
export function groupAction(id: string, action: GroupAction): Promise<{ status: string; groupId: string }> {
  return request(`/groups/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
}

/** One backup of a whole group: a server backup per member, taken together. */
export interface GroupBackup {
  id: string;
  groupId: string;
  status: 'running' | 'ready' | 'failed';
  /** A user id, or `schedule`. */
  createdBy: string;
  /** Which members failed, and why. */
  note: string | null;
  createdAt: string;
  sizeBytes: number;
  parts: Array<{ id: string; deploymentId: string; sizeBytes: number; offsite: string | null }>;
}

export function listGroupBackups(id: string): Promise<GroupBackup[]> {
  return request(`/groups/${encodeURIComponent(id)}/backups`);
}

/** Back up every member now; answers once every member's backup is taken or has failed. */
export function createGroupBackup(id: string): Promise<GroupBackup> {
  return request(`/groups/${encodeURIComponent(id)}/backups`, { method: 'POST' });
}

/** Restore every member from it, then restart the group (a group run). */
export function restoreGroupBackup(id: string, backupId: string): Promise<{ status: string }> {
  return request(`/groups/${encodeURIComponent(id)}/backups/${encodeURIComponent(backupId)}/restore`, { method: 'POST' });
}

export function deleteGroupBackup(id: string, backupId: string): Promise<void> {
  return request(`/groups/${encodeURIComponent(id)}/backups/${encodeURIComponent(backupId)}`, { method: 'DELETE' });
}

/** Variables every member starts with; a member's own of the same name wins. Used from each member's next start. */
export function setGroupEnv(id: string, input: { env: Record<string, string>; secretEnvKeys: string[] }): Promise<ServerGroup> {
  return request(`/groups/${encodeURIComponent(id)}/env`, { method: 'PUT', body: JSON.stringify(input) });
}

export type GroupScheduleAction = 'start' | 'stop' | 'restart' | 'backup';

/** A recurring task for a whole group, ticked with the servers' own schedules. */
export interface GroupSchedule {
  id: string;
  groupId: string;
  name: string;
  cron: string;
  timezone: string;
  action: GroupScheduleAction;
  enabled: boolean;
  lastRunAt: string | null;
  createdAt: string;
}

export function listGroupSchedules(id: string): Promise<GroupSchedule[]> {
  return request(`/groups/${encodeURIComponent(id)}/schedules`);
}

export function createGroupSchedule(id: string, input: { name: string; cron: string; timezone: string; action: GroupScheduleAction }): Promise<GroupSchedule> {
  return request(`/groups/${encodeURIComponent(id)}/schedules`, { method: 'POST', body: JSON.stringify(input) });
}

export function updateGroupSchedule(id: string, scheduleId: string, patch: { enabled?: boolean }): Promise<GroupSchedule> {
  return request(`/groups/${encodeURIComponent(id)}/schedules/${encodeURIComponent(scheduleId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export function runGroupSchedule(id: string, scheduleId: string): Promise<{ status: string }> {
  return request(`/groups/${encodeURIComponent(id)}/schedules/${encodeURIComponent(scheduleId)}/run`, { method: 'POST' });
}

export function deleteGroupSchedule(id: string, scheduleId: string): Promise<void> {
  return request(`/groups/${encodeURIComponent(id)}/schedules/${encodeURIComponent(scheduleId)}`, { method: 'DELETE' });
}

/** Delete the group with its servers, or ungroup them and keep them as standalone servers. */
export function deleteGroup(id: string, servers: 'delete' | 'ungroup'): Promise<void> {
  return request(`/groups/${encodeURIComponent(id)}?servers=${servers}`, { method: 'DELETE' });
}

/** The lifecycle commands that can be sent to several servers at once (#238). */
export type BulkAction = 'start' | 'stop' | 'restart' | 'kill';

/** One server's answer inside a bulk request. `name` is absent for an id you cannot see. */
export interface BulkResult {
  id: string;
  name?: string;
  ok: boolean;
  status: number;
  error?: string;
}

export interface BulkOutcome {
  action: BulkAction;
  succeeded: number;
  failed: number;
  results: BulkResult[];
}

/**
 * Send one command to several servers (#238). Each is authorized on its own, so
 * a 200 can still carry failures — read `failed`, not the status code.
 */
export function bulkDeploymentAction(action: BulkAction, ids: string[]): Promise<BulkOutcome> {
  return request('/deployments/bulk', { method: 'POST', body: JSON.stringify({ action, ids }) });
}

/**
 * Whether the registry has a newer image than this server runs (#239).
 * `unknown` means the registry could not be asked — not that nothing is new.
 */
export type ImageUpdateStatus = 'current' | 'update-available' | 'pulled-not-applied' | 'unknown';

export interface ImageStatus {
  image: string;
  status: ImageUpdateStatus;
  remoteDigest: string | null;
  localDigest: string | null;
  checkedAt: string;
}

export function getImageStatus(id: string): Promise<ImageStatus> {
  return request(`/deployments/${id}/image`);
}

/** Pull the tag afresh; a running server is recreated from it, keeping its data (#239). */
export function updateImage(id: string): Promise<{ status: string; recreate: boolean }> {
  return request(`/deployments/${id}/update`, { method: 'POST' });
}

/**
 * Move a stopped server to another node, data and backups with it (#234).
 * Platform administrators only. Answers once the move is accepted; progress is
 * in the server's activity.
 */
export function migrateDeployment(id: string, nodeId: string, allowPortsOutsideRange = false): Promise<{ status: string; nodeId: string }> {
  return request(`/deployments/${id}/migrate`, { method: 'POST', body: JSON.stringify({ nodeId, ...(allowPortsOutsideRange ? { allowPortsOutsideRange } : {}) }) });
}

/** Make one of a server's host ports the one shown first (#233). */
export function setPrimaryPort(id: string, port: number): Promise<{ port: number }> {
  return request(`/deployments/${id}/ports/primary`, { method: 'PUT', body: JSON.stringify({ port }) });
}

export interface NodePortAllocation {
  port: number;
  deploymentId: string;
  name: string | null;
  primary: boolean;
}

/** Every host port held on a node, and by which server — administrators only (#233). */
export function listNodePorts(nodeId: string): Promise<NodePortAllocation[]> {
  return request(`/nodes/${nodeId}/ports`);
}

/** Set a node's host-port pool, or remove it with null (#233). */
export function setNodePortRange(nodeId: string, range: { start: number; end: number } | null): Promise<NodeView & { outsideRange: number }> {
  return request(`/nodes/${nodeId}/ports`, { method: 'PATCH', body: JSON.stringify({ range }) });
}

// ── The built-in reverse proxy (orchestrator proxyRoutes.ts) — administrators, community edition ──

/**
 * What a route speaks on its entry port. HTTP, HTTPS and Minecraft are routed
 * by the name a client used; TCP and UDP carry none, so their entry port goes
 * to one server whatever the domain.
 */
export type RouteProtocol = 'http' | 'https' | 'minecraft' | 'tcp' | 'udp';

export interface ProxyRoute {
  id: string;
  deploymentId: string;
  domain: string;
  containerPort: number;
  lanOnly: boolean;
  /** The entry node port it answers on: 80 is always HTTP, 443 HTTPS and 25565 Minecraft; any other port says in `protocol`. */
  entryPort: number;
  protocol: RouteProtocol;
  createdBy: string;
  createdAt: string;
}

/** How handing the proxies their routes went: every node that was told, and what it said. */
export interface ProxySyncOutcome {
  ok: boolean;
  nodes: Array<{ id: string; name: string } & ({ ok: true } | { ok: false; error: string })>;
}

export type ProxyRole = 'off' | 'entry' | 'internal';

export interface ProxyAgentStatus {
  running: boolean;
  role: ProxyRole;
  /** What it publishes: an internal node only its forwarding port. */
  ports: {
    forward: number;
    http?: number;
    https?: number;
    /** The extra web entry ports an entry node publishes. */
    extra?: number[];
    /** Its TCP and UDP routes' ports. */
    streams?: Array<{ port: number; protocol: 'tcp' | 'udp' }>;
  } | null;
  routes: number | null;
  configuredPorts: { http: number; https: number; forward: number } | null;
  problem: string | null;
}

export interface ProxyEntryNode {
  id: string;
  name: string;
  address: string | null;
}

export interface NodeProxy {
  role: ProxyRole;
  /** The address an administrator typed, which wins; null to use the detected one. */
  address: string | null;
  /** The address in use and where it came from: typed, the agent link, or the machine itself. Null when none was found. */
  effectiveAddress: { address: string; source: 'set' | 'agent-link' | 'machine' } | null;
  lanRanges: string[];
  lanRangesAreDefault: boolean;
  /** `outbound`: behind NAT, so the entry nodes cannot reach its proxy. */
  connection: 'direct' | 'outbound';
  routes: Array<ProxyRoute & { serverName: string | null }>;
  entryNodes: ProxyEntryNode[];
  agent: { reachable: true; status: ProxyAgentStatus } | { reachable: false; error: string };
}

export function getNodeProxy(nodeId: string): Promise<NodeProxy> {
  return request(`/nodes/${encodeURIComponent(nodeId)}/proxy`);
}

/** Set a node's role in the proxy, its address (null: clear) and/or its LAN ranges (null: back to the private ranges). */
export function setNodeProxy(
  nodeId: string,
  patch: { role?: ProxyRole; address?: string | null; lanRanges?: string[] | null },
): Promise<Pick<NodeProxy, 'role' | 'address' | 'lanRanges' | 'lanRangesAreDefault'> & { sync: ProxySyncOutcome }> {
  return request(`/nodes/${encodeURIComponent(nodeId)}/proxy`, { method: 'PATCH', body: JSON.stringify(patch) });
}

/** One node on the Proxy tab: its settings and what its agent says. */
export type ProxyOverviewNode = Omit<NodeProxy, 'routes' | 'entryNodes'> & { id: string; name: string; /** Why no Minecraft domain can work on this node. */ gameBlocked?: string | null };

/** One domain on the Proxy tab, with where it answers. */
export interface ProxyOverviewRoute extends ProxyRoute {
  serverName: string | null;
  node: { id: string; name: string } | null;
  /** The entry nodes that answer for it. */
  entryNodeIds: string[];
  /** Why not every entry node does; null when they all do. */
  problem: string | null;
}

/**
 * The whole cluster's reverse proxy at once — every node and every route,
 * sorted by domain, then entry port (administrators, community). `entryPorts`:
 * the ports beside 80, 443 and 25565 the routes use, which every entry node
 * opens — "9000", "7777/udp".
 */
export function getProxyOverview(): Promise<{ nodes: ProxyOverviewNode[]; routes: ProxyOverviewRoute[]; entryPorts?: string[] }> {
  return request('/proxy');
}

/** A server's domains, the node it is on, and which entry nodes answer for them. */
export interface ServerRoutes {
  /** `gamePortProblem`: why this route cannot work (a game's port over HTTP). `problem`: why not every entry node answers it. */
  routes: Array<ProxyRoute & { gamePortProblem?: string | null; problem?: string | null }>;
  /** The ports other servers hold on these same domains, and every other server's TCP and UDP ports (those hold the port for every name). */
  elsewhere?: Array<{ domain: string; entryPort: number; protocol: RouteProtocol; serverName: string | null }>;
  node: { id: string; name: string; role: ProxyRole } | null;
  entryNodes: Array<ProxyEntryNode & { serves: boolean }>;
  /** Why some or all entry nodes do not answer for them; null when every one does. */
  problem: string | null;
}

export function listServerRoutes(id: string): Promise<ServerRoutes> {
  return request(`/deployments/${id}/routes`);
}

/**
 * One route: a domain on an entry port and protocol, to one of this server's
 * container ports. `tcp+udp` makes two, on the same port.
 */
export function addServerRoute(
  id: string,
  route: { domain: string; containerPort: number; lanOnly: boolean; entryPort: number; protocol: RouteProtocol | 'tcp+udp' },
): Promise<{ route: ProxyRoute; routes?: ProxyRoute[]; sync: ProxySyncOutcome }> {
  return request(`/deployments/${id}/routes`, { method: 'POST', body: JSON.stringify(route) });
}

/** Change where a route goes, who may use it, and its entry port and protocol; the domain itself stays. */
export function updateServerRoute(
  id: string,
  routeId: string,
  change: { containerPort?: number; lanOnly?: boolean; entryPort?: number; protocol?: RouteProtocol },
): Promise<{ route: ProxyRoute; sync: ProxySyncOutcome }> {
  return request(`/deployments/${id}/routes/${encodeURIComponent(routeId)}`, { method: 'PATCH', body: JSON.stringify(change) });
}

export function removeServerRoute(id: string, routeId: string): Promise<{ sync: ProxySyncOutcome }> {
  return request(`/deployments/${id}/routes/${encodeURIComponent(routeId)}`, { method: 'DELETE' });
}

/** Permanently delete a deployment (stops it first if running). */
export function deleteDeployment(id: string): Promise<void> {
  return request(`/deployments/${id}`, { method: 'DELETE' });
}

/** Live per-container resource stats — the dashboard renders these live (#72). */
export interface ContainerStats {
  /** Percent of one core, as `docker stats` shows it: 150 = one and a half cores busy. */
  cpuPercent: number;
  /** The machine's CPUs (Docker reports the host). Absent from an agent older than this field. */
  onlineCpus?: number;
  /** The server's CPU cap in cores; null = uncapped. Absent from an older agent. */
  cpuLimitCores?: number | null;
  memUsedMb: number;
  /** The server's memory cap — or the node's RAM when `memLimited` is false. */
  memLimitMb: number;
  /** Whether `memLimitMb` is a cap on this server. Absent from an older agent. */
  memLimited?: boolean;
  memPercent: number;
  rxKb: number;
  txKb: number;
}

/**
 * Consume a deployment's SSE stream (over a streaming fetch, so the JWT stays in
 * the Authorization header), invoking `onData` with each event's `data` payload.
 * Resolves when the stream ends; rejects if it can't be opened. `signal` aborts.
 */
async function streamSse(path: string, onData: (data: string) => void, signal: AbortSignal): Promise<void> {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal,
  });
  if (!res.ok || !res.body) {
    await endIfSessionExpired(res, token);
    throw new ApiError(res.status, 'stream unavailable');
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const evt = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = evt
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6))
        .join('\n');
      if (data) onData(data);
    }
  }
}

// ── Container file management (#108) ──────────────────────────────────────────
export interface FileEntry {
  name: string;
  kind: 'file' | 'dir';
  size: number;
}

export function listFiles(id: string, path: string): Promise<FileEntry[]> {
  return request(`/deployments/${id}/files?path=${encodeURIComponent(path)}`);
}

export function readFile(id: string, path: string): Promise<{ path: string; content: string }> {
  return request(`/deployments/${id}/files/content?path=${encodeURIComponent(path)}`);
}

export function writeFile(id: string, path: string, content: string): Promise<void> {
  return request(`/deployments/${id}/files/content`, { method: 'PUT', body: JSON.stringify({ path, content }) });
}

/**
 * Upload a file's raw bytes (#263). Deliberately not `writeFile`: that sends a
 * JSON string, and decoding a binary file to text replaces every invalid byte,
 * so a JAR or zip arrived corrupt while the panel reported success.
 */
export async function uploadFile(id: string, path: string, file: Blob): Promise<void> {
  const token = getToken();
  const res = await fetch(`${BASE}/deployments/${id}/files/binary?path=${encodeURIComponent(path)}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/octet-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: file,
  });
  if (!res.ok) {
    let message = res.statusText;
    let body: { error?: string } | null = null;
    try {
      body = (await res.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // non-JSON error body; keep the status text
    }
    await endIfSessionExpired(res, token, body);
    throw new ApiError(res.status, message);
  }
}

/**
 * Upload a whole folder: a tar (built by `siteUpload.ts`) unpacked into `dir`,
 * emptied first when `clear`. The server sets owner and mode.
 */
export async function uploadArchive(id: string, dir: string, tar: Blob, clear: boolean): Promise<{ files: number; dirs: number; bytes: number }> {
  const token = getToken();
  const res = await fetch(`${BASE}/deployments/${id}/files/archive?path=${encodeURIComponent(dir)}&clear=${clear}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/x-tar',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: tar,
  });
  type Answer = { error?: string; files?: number; dirs?: number; bytes?: number };
  let body: Answer | null = null;
  try {
    body = (await res.json()) as Answer;
  } catch {
    // no JSON body
  }
  if (!res.ok) {
    await endIfSessionExpired(res, token, body);
    throw new ApiError(res.status, body?.error ?? res.statusText);
  }
  return { files: body?.files ?? 0, dirs: body?.dirs ?? 0, bytes: body?.bytes ?? 0 };
}

export function makeDir(id: string, path: string): Promise<void> {
  return request(`/deployments/${id}/files/dir`, { method: 'POST', body: JSON.stringify({ path }) });
}

export function renamePath(id: string, from: string, to: string): Promise<void> {
  return request(`/deployments/${id}/files/rename`, { method: 'POST', body: JSON.stringify({ from, to }) });
}

export function deletePath(id: string, path: string): Promise<void> {
  return request(`/deployments/${id}/files?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
}

// ── Managed databases (#109) ──────────────────────────────────────────────────
export type DatabaseEngine = 'mysql' | 'mariadb' | 'postgres';

export interface ServerDatabase {
  id: string;
  deploymentId: string;
  engine: string;
  name: string;
  username: string;
  password: string;
  /** How its server reaches it: its name on their private network, and the engine port (#490). */
  host: string;
  port: number;
  /** Set only when an administrator exposed it on the node's LAN. */
  lanHost: string | null;
  lanPort: number | null;
  status: string;
  createdAt: string;
}

export function listDatabases(id: string): Promise<ServerDatabase[]> {
  return request(`/deployments/${id}/databases`);
}

/** `expose` also publishes it on the node's LAN address — platform administrators only (#490). */
export function createDatabase(id: string, engine: DatabaseEngine, options: { expose?: boolean } = {}): Promise<ServerDatabase> {
  return request(`/deployments/${id}/databases`, { method: 'POST', body: JSON.stringify({ engine, ...(options.expose ? { expose: true } : {}) }) });
}

export function deleteDatabase(id: string, dbId: string): Promise<void> {
  return request(`/deployments/${id}/databases/${dbId}`, { method: 'DELETE' });
}

// ── Backups (#110) ────────────────────────────────────────────────────────────
export interface ServerBackup {
  id: string;
  deploymentId: string;
  name: string;
  path: string;
  sizeBytes: number;
  status: string;
  createdAt: string;
  /** Whether a copy left the node (#232): null when the node has no off-site target. */
  offsite?: 'stored' | 'failed' | null;
}

/** How many backups a server keeps, and for how long (#232). Both absent keeps all. */
export interface BackupRetention {
  keepLast?: number;
  keepDays?: number;
}

export function setBackupRetention(id: string, policy: { keepLast: number | null; keepDays: number | null }): Promise<{ backupRetention: BackupRetention; expired: number }> {
  return request(`/deployments/${id}/backups/retention`, { method: 'PUT', body: JSON.stringify(policy) });
}

/**
 * A backup's tar, fetched with the session's token (#232). A plain link cannot
 * carry the Authorization header, so the bytes come through here and are handed
 * to the browser as a file.
 */
export async function downloadBackup(id: string, backupId: string): Promise<{ blob: Blob; filename: string }> {
  const token = getToken();
  const res = await fetch(`${BASE}/deployments/${id}/backups/${backupId}/download`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    await endIfSessionExpired(res, token, body);
    throw new ApiError(res.status, body?.error ?? res.statusText, body);
  }
  const disposition = res.headers.get('content-disposition') ?? '';
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `backup-${backupId}.tar`;
  return { blob: await res.blob(), filename };
}

export function listBackups(id: string): Promise<ServerBackup[]> {
  return request(`/deployments/${id}/backups`);
}

/** Snapshot a server; `path` names the directory, or the server's own data directory is used. */
export function createBackup(id: string, path?: string): Promise<ServerBackup> {
  return request(`/deployments/${id}/backups`, { method: 'POST', body: JSON.stringify(path ? { path } : {}) });
}

export function restoreBackup(id: string, backupId: string): Promise<{ status: string }> {
  return request(`/deployments/${id}/backups/${backupId}/restore`, { method: 'POST' });
}

export function deleteBackup(id: string, backupId: string): Promise<void> {
  return request(`/deployments/${id}/backups/${backupId}`, { method: 'DELETE' });
}

// ── Schedules (#111) ──────────────────────────────────────────────────────────
export type ScheduleAction = 'restart' | 'backup' | 'update';

export interface ServerSchedule {
  id: string;
  deploymentId: string;
  name: string;
  cron: string;
  /** IANA time zone the cron is read in; `UTC` for a schedule made before time zones. */
  timezone?: string;
  action: string;
  enabled: boolean;
  lastRunAt: string | null;
  createdAt: string;
}

export function listSchedules(id: string): Promise<ServerSchedule[]> {
  return request(`/deployments/${id}/schedules`);
}

export function createSchedule(id: string, input: { name: string; cron: string; action: ScheduleAction; timezone?: string }): Promise<ServerSchedule> {
  return request(`/deployments/${id}/schedules`, { method: 'POST', body: JSON.stringify(input) });
}

export function updateSchedule(id: string, sid: string, patch: Partial<{ name: string; cron: string; action: ScheduleAction; enabled: boolean; timezone: string }>): Promise<ServerSchedule> {
  return request(`/deployments/${id}/schedules/${sid}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export function deleteSchedule(id: string, sid: string): Promise<void> {
  return request(`/deployments/${id}/schedules/${sid}`, { method: 'DELETE' });
}

export function runSchedule(id: string, sid: string): Promise<{ status: string }> {
  return request(`/deployments/${id}/schedules/${sid}/run`, { method: 'POST' });
}

// ── Subusers (#112) ───────────────────────────────────────────────────────────
/**
 * Roles that can be granted to someone else (#175). `operator` is the one this
 * feature exists for: run my server, but don't read its files or reshare it.
 * Ownership is never grantable.
 */
export type SubuserRole = 'admin' | 'operator' | 'viewer';

export const SUBUSER_ROLE_LABELS: Record<SubuserRole, string> = {
  viewer: 'Viewer — see status, logs and usage',
  operator: 'Operator — start, stop, restart and console',
  admin: 'Admin — everything except deleting the server',
};

/** `pending` = invited but not yet signed up; the grant is inert until they are (#176). */
export type SubuserStatus = 'pending' | 'active';

export interface ServerSubuser {
  id: string;
  deploymentId: string;
  email: string;
  userId: string | null;
  status: SubuserStatus;
  role: string;
  createdAt: string;
}

export function listSubusers(id: string): Promise<ServerSubuser[]> {
  return request(`/deployments/${id}/subusers`);
}

export function inviteSubuser(id: string, email: string, role: SubuserRole): Promise<ServerSubuser> {
  return request(`/deployments/${id}/subusers`, { method: 'POST', body: JSON.stringify({ email, role }) });
}

export function updateSubuserRole(id: string, sid: string, role: SubuserRole): Promise<ServerSubuser> {
  return request(`/deployments/${id}/subusers/${sid}`, { method: 'PATCH', body: JSON.stringify({ role }) });
}

export function removeSubuser(id: string, sid: string): Promise<void> {
  return request(`/deployments/${id}/subusers/${sid}`, { method: 'DELETE' });
}

// ── Ownership transfer (#230) ─────────────────────────────────────────────────
export interface TransferResult {
  deploymentId: string;
  ownerId: string;
  retainedRole: SubuserRole | null;
}

/**
 * Hand a server to another account. `retainRole` null means the current owner
 * keeps nothing — they are not asked twice, so the form makes that explicit.
 */
export function transferOwnership(id: string, email: string, retainRole: SubuserRole | null): Promise<TransferResult> {
  return request(`/deployments/${id}/transfer`, { method: 'POST', body: JSON.stringify({ email, retainRole }) });
}

// ── Console exec (#68) ────────────────────────────────────────────────────────
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Type a line into the server process's own console (its stdin) — `op someone`
 * on a game server. The answer arrives in the log stream, like on the server's
 * own terminal. Refused with `code: 'no-stdin'` for a server created before
 * console input existed; a stop and start fixes that.
 */
export function sendConsoleLine(id: string, line: string): Promise<{ sent: true }> {
  return request(`/deployments/${id}/console`, { method: 'POST', body: JSON.stringify({ line }) });
}

/** Run a one-shot command in the running container and return its output. */
export function execCommand(id: string, command: string): Promise<ExecResult> {
  return request(`/deployments/${id}/exec`, { method: 'POST', body: JSON.stringify({ command }) });
}

/**
 * WebSocket URL for a deployment's interactive terminal (#71). The JWT rides as a
 * query param (browsers can't set WS headers). `location` is injectable for tests.
 */
export function terminalWsUrl(
  id: string,
  cols: number,
  rows: number,
  location: { host: string; secure: boolean; token: string | null } = { host: window.location.host, secure: window.location.protocol === 'https:', token: getToken() }
): string {
  const query = `token=${encodeURIComponent(location.token ?? '')}&cols=${cols}&rows=${rows}`;
  const path = `/deployments/${id}/terminal?${query}`;
  // When BASE is an absolute http(s) URL, swap the scheme to ws(s); otherwise it's
  // a relative path (`/api`) served on the current origin.
  if (BASE.startsWith('http')) return `${BASE.replace(/^http/, 'ws')}${path}`;
  return `${location.secure ? 'wss' : 'ws'}://${location.host}${BASE}${path}`;
}

/** Streams a deployment's container logs (SSE). See {@link streamSse}. */
export function streamLogs(id: string, onLine: (line: string) => void, signal: AbortSignal): Promise<void> {
  return streamSse(`/deployments/${id}/logs`, onLine, signal);
}

/** Streams a deployment's live resource stats (SSE). See {@link streamSse}. */
export function streamStats(id: string, onStats: (stats: ContainerStats) => void, signal: AbortSignal): Promise<void> {
  return streamSse(`/deployments/${id}/stats`, (data) => {
    try {
      onStats(JSON.parse(data) as ContainerStats);
    } catch {
      // Ignore a malformed sample; the next one follows.
    }
  }, signal);
}

// ── Teams (#177) ──────────────────────────────────────────────────────────────
/** Longest team name the API accepts, in characters as a person sees them. */
export const TEAM_NAME_MAX = 64;

export interface Team {
  id: string;
  name: string;
  ownerId: string;
  createdAt: string;
  /** People in it besides the owner. Absent on a freshly created team. */
  memberCount?: number;
  serverCount?: number;
  /** `owner`, or the server role the caller's membership gives. */
  yourRole?: string;
}

/** A server a team holds. */
export interface TeamServer {
  /** The deployment id — what `/servers/:id` is addressed by. */
  id: string;
  name: string;
  status: DeploymentStatus;
  ownerId: string;
}

export interface TeamMember {
  id: string;
  teamId: string;
  userId: string;
  email: string;
  displayName: string;
  role: string;
  createdAt: string;
}

export interface TeamDetail extends Team {
  members: TeamMember[];
  servers: TeamServer[];
}

/** Teams the caller owns or belongs to. */
export function listTeams(): Promise<Team[]> {
  return request('/teams');
}

export function getTeam(id: string): Promise<TeamDetail> {
  return request(`/teams/${id}`);
}

export function createTeam(name: string): Promise<Team> {
  return request('/teams', { method: 'POST', body: JSON.stringify({ name }) });
}

/** Owner only. The API trims it and holds it to {@link TEAM_NAME_MAX}. */
export function renameTeam(id: string, name: string): Promise<Team> {
  return request(`/teams/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
}

export function deleteTeam(id: string): Promise<void> {
  return request(`/teams/${id}`, { method: 'DELETE' });
}

/** The invitee must already have an account — a team grants access to every server it holds. */
export function addTeamMember(id: string, email: string, role: SubuserRole): Promise<TeamMember> {
  return request(`/teams/${id}/members`, { method: 'POST', body: JSON.stringify({ email, role }) });
}

export function updateTeamMemberRole(id: string, userId: string, role: SubuserRole): Promise<TeamMember> {
  return request(`/teams/${id}/members/${userId}`, { method: 'PATCH', body: JSON.stringify({ role }) });
}

/** Removing yourself is how you leave a team. */
export function removeTeamMember(id: string, userId: string): Promise<void> {
  return request(`/teams/${id}/members/${userId}`, { method: 'DELETE' });
}

/** Share a server with a team, or detach it with null. Requires ownership. */
export function setServerTeam(deploymentId: string, teamId: string | null): Promise<{ deploymentId: string; teamId: string | null }> {
  return request(`/deployments/${deploymentId}/team`, { method: 'PATCH', body: JSON.stringify({ teamId }) });
}

// ── Notifications (#236) ──────────────────────────────────────────────────────
export type NotificationEventName = 'server.crashed' | 'server.suspended' | 'credit.low' | 'node.offline' | 'node.recovered';

export const NOTIFICATION_EVENT_LABELS: Record<NotificationEventName, string> = {
  'server.crashed': 'A server crashes',
  'server.suspended': 'A server is suspended for billing',
  // Offered by the server in the hosted edition only (#379).
  'credit.low': 'Your credit is about to run out',
  'node.offline': 'A node goes offline',
  'node.recovered': 'A node comes back',
};

export interface NotificationChannel {
  id: string;
  kind: 'webhook' | 'email';
  target: string;
  format: 'json' | 'discord' | 'slack';
  events: NotificationEventName[];
  enabled: boolean;
  signed: boolean;
  lastDeliveryAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface NotificationSettings {
  channels: NotificationChannel[];
  capabilities: { email: boolean; events: NotificationEventName[] };
}

export function getNotificationSettings(): Promise<NotificationSettings> {
  return request('/me/notifications');
}

export function createNotificationChannel(input: {
  kind: 'webhook' | 'email';
  target?: string;
  format?: 'json' | 'discord' | 'slack';
  events: NotificationEventName[];
}): Promise<NotificationChannel & { secret?: string }> {
  return request('/me/notifications', { method: 'POST', body: JSON.stringify(input) });
}

export function updateNotificationChannel(id: string, patch: { enabled?: boolean; events?: NotificationEventName[] }): Promise<NotificationChannel> {
  return request(`/me/notifications/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export function deleteNotificationChannel(id: string): Promise<void> {
  return request(`/me/notifications/${id}`, { method: 'DELETE' });
}

/** Send a test now. Resolves `{ ok: false, error }` rather than throwing when the endpoint refuses. */
export async function testNotificationChannel(id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    return await request(`/me/notifications/${id}/test`, { method: 'POST' });
  } catch (e) {
    if (e instanceof ApiError && e.status === 502) return { ok: false, error: e.message };
    throw e;
  }
}
