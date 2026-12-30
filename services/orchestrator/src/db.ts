import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { assertMigrated, isPostgresUrl, migrationsDirFor, parseRunOptions, shippedMigrations, type AppliedMigration, type HealthStatus, type RunOptions } from 'shared';
import { parseRetention, type BackupRetention } from './retention.js';
import { PortConflictError } from './portPool.js';
import { ProxyDomainTakenError, ROUTE_PROTOCOLS, ServiceNameTakenError, type ProxyRouteRecord, type RouteProtocol, type GroupBackupRecord, type GroupScheduleRecord, type ServerGroupRecord, type StartAfterEntry, type UpdateServerScheduleInput as ScheduleUpdate } from './types.js';
import type { NotificationChannelRecord, NotificationDeliveryRecord, PortAllocationRecord,
  CreateServerConfigInput,
  CreateCredentialInput,
  CredentialKind,
  CredentialRecord,
  CredentialTestResult,
  UpdateCredentialInput,
  DeploymentDetail,
  DeploymentRecord,
  DeploymentStatus,
  DeploymentStatusPatch,
  DeploymentView,
  CreateServerBackupInput,
  CreateServerDatabaseInput,
  CreateServerScheduleInput,
  CreateServerSubuserInput,
  CreateUserInput,
  NodeRecord,
  RegisterNodeInput,
  SessionRecord,
  ApiTokenRecord,
  CreateApiTokenInput,
  CreateRememberedDeviceInput,
  RememberedDeviceRecord,
  CreateSessionInput,
  TransferOwnershipInput,
  UpdateServerConfigInput,
  Repository,
  ResourceLimits,
  ServerBackupRecord,
  ServerConfigRecord,
  ServerDatabaseRecord,
  ServerScheduleRecord,
  ServerSubuserRecord,
  TeamMemberRecord,
  TeamMemberView,
  TeamRecord,
  TeamServerView,
  UpdateServerScheduleInput,
  UpsertNodeInput,
  UserRecord,
  NodeSampleRecord,
  ServerSampleRecord,
  UpdateUserInput,
  PlatformRoleRecord,
} from './types.js';

// Prisma-backed Repository (SQLite). The mapping helpers below convert between
// Prisma's row shape (Date objects, serialized JSON strings) and the plain domain
// records the rest of the Orchestrator works with.

let prisma: PrismaClient | null = null;

/**
 * The client for the database DATABASE_URL names (#241). Prisma fixes the
 * provider when a client is generated, so both are generated and one is picked
 * here. The models are the same (the PostgreSQL schema is derived from the
 * SQLite one and checked in CI), so either satisfies the same type.
 */
export function getPrisma(): PrismaClient {
  if (!prisma) {
    const Client = isPostgresUrl(process.env.DATABASE_URL)
      ? (createRequire(import.meta.url)('../generated/postgres/index.js') as { PrismaClient: new () => unknown }).PrismaClient
      : PrismaClient;
    prisma = new Client() as PrismaClient;
  }
  return prisma;
}

/**
 * Puts a SQLite database in write-ahead-log mode; does nothing for PostgreSQL.
 *
 * SQLite's default rollback journal writes every changed page twice — once to
 * the journal, once to the database — and creates and deletes the journal file
 * on every commit. WAL appends each change once to `<db>-wal` and folds it back
 * into the database at checkpoints: fewer writes and fsyncs, and reads no longer
 * wait on a write. The mode is stored in the database file, so this only has to
 * succeed once; it is asked at every start because asking is free. Two extra
 * files (`-wal`, `-shm`) live next to the database in the same volume — a file
 * copy of the database has to take all three, or stop the orchestrator first.
 * Returns the journal mode the database is now in, or null for PostgreSQL.
 */
export async function useWriteAheadLog(
  client: Pick<PrismaClient, '$queryRawUnsafe'> = getPrisma(),
  url: string | undefined = process.env.DATABASE_URL
): Promise<string | null> {
  if (isPostgresUrl(url)) return null;
  const rows = await client.$queryRawUnsafe<{ journal_mode: string }[]>('PRAGMA journal_mode = WAL');
  return rows[0]?.journal_mode ?? null;
}

/**
 * Exits unless the database has every migration this image ships (#192). The
 * runtime image no longer migrates; its `migrate` image does, and a stack put
 * together by hand can leave that step out. Reads `_prisma_migrations` only.
 */
export async function assertDatabaseMigrated(): Promise<void> {
  const serviceDir = fileURLToPath(new URL('..', import.meta.url));
  await assertMigrated({
    service: 'orchestrator',
    shipped: shippedMigrations(migrationsDirFor(serviceDir)),
    readApplied: () =>
      getPrisma().$queryRawUnsafe<AppliedMigration[]>('SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"'),
  });
}

type PrismaTeam = Awaited<ReturnType<PrismaClient['team']['findFirstOrThrow']>>;
type PrismaTeamMember = Awaited<ReturnType<PrismaClient['teamMember']['findFirstOrThrow']>>;
type PrismaUser = Awaited<ReturnType<PrismaClient['user']['findFirstOrThrow']>>;
type PrismaNode = Awaited<ReturnType<PrismaClient['node']['findFirstOrThrow']>>;
type PrismaConfig = Awaited<ReturnType<PrismaClient['serverConfig']['findFirstOrThrow']>>;
type PrismaDeployment = Awaited<ReturnType<PrismaClient['deployment']['findFirstOrThrow']>>;
type PrismaDatabase = Awaited<ReturnType<PrismaClient['serverDatabase']['findFirstOrThrow']>>;
type PrismaBackup = Awaited<ReturnType<PrismaClient['serverBackup']['findFirstOrThrow']>>;
type PrismaSchedule = Awaited<ReturnType<PrismaClient['serverSchedule']['findFirstOrThrow']>>;
type PrismaSubuser = Awaited<ReturnType<PrismaClient['serverSubuser']['findFirstOrThrow']>>;

function iso(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

function parseJson(value: string): Record<string, string> {
  try {
    return JSON.parse(value) as Record<string, string>;
  } catch {
    return {};
  }
}

function parseLimits(value: string): ResourceLimits {
  try {
    const parsed = JSON.parse(value) as ResourceLimits;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function toTeamRecord(t: PrismaTeam): TeamRecord {
  return { id: t.id, name: t.name, ownerId: t.ownerId, createdAt: t.createdAt.toISOString() };
}

function toTeamMemberRecord(m: PrismaTeamMember): TeamMemberRecord {
  return { id: m.id, teamId: m.teamId, userId: m.userId, role: m.role, createdAt: m.createdAt.toISOString() };
}

function toUserRecord(u: PrismaUser): UserRecord {
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    passwordHash: u.passwordHash,
    platformRole: u.platformRole,
    createdAt: u.createdAt.toISOString(),
    totpSecret: u.totpSecret,
    totpEnabledAt: iso(u.totpEnabledAt),
    emailVerifiedAt: iso(u.emailVerifiedAt),
    disabledAt: iso(u.disabledAt),
    groupOrder: parseGroupOrder(u.groupOrder),
  };
}

/** A stored box order; anything unreadable is no order rather than an error. */
function parseGroupOrder(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : null;
  } catch {
    return null;
  }
}

function toPlatformRoleRecord(r: { slug: string; name: string; permissions: string; createdAt: Date; defaultFor?: unknown[] }): PlatformRoleRecord {
  return {
    slug: r.slug,
    name: r.name,
    permissions: r.permissions.split(/\s+/).filter(Boolean),
    createdAt: r.createdAt.toISOString(),
    isDefault: (r.defaultFor?.length ?? 0) > 0,
  };
}

/** The one row that names the role new accounts get. */
const DEFAULT_ROLE_ROW = 1;

/** A foreign key refused the write: the role named is gone, or is still the default. */
const isForeignKeyError = (err: unknown) => (err as { code?: string }).code === 'P2003';

function toSessionRecord(s: {
  id: string;
  userId: string;
  createdAt: Date;
  lastSeenAt: Date;
  userAgent: string | null;
  ipAddress: string | null;
}): SessionRecord {
  return {
    id: s.id,
    userId: s.userId,
    createdAt: s.createdAt.toISOString(),
    lastSeenAt: s.lastSeenAt.toISOString(),
    userAgent: s.userAgent,
    ipAddress: s.ipAddress,
  };
}

function toRememberedDeviceRecord(d: {
  id: string;
  userId: string;
  secretHash: string;
  label: string | null;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
}): RememberedDeviceRecord {
  return {
    id: d.id,
    userId: d.userId,
    secretHash: d.secretHash,
    label: d.label,
    createdAt: d.createdAt.toISOString(),
    expiresAt: d.expiresAt.toISOString(),
    lastUsedAt: iso(d.lastUsedAt),
  };
}

const CREDENTIAL_KINDS_STORED: readonly CredentialKind[] = ['registry', 'git', 'dns'];
const TEST_RESULTS: readonly CredentialTestResult[] = ['ok', 'unauthorized', 'unreachable'];

function toCredentialRecord(c: {
  id: string; label: string; kinds: string; host: string; username: string; secret: string;
  createdBy: string; updatedBy: string | null; createdAt: Date; updatedAt: Date;
  lastTestedAt: Date | null; lastTestResult: string | null; lastTestMessage: string | null; lastUsedAt: Date | null;
}): CredentialRecord {
  return {
    ...c,
    kinds: c.kinds.split(',').filter((k): k is CredentialKind => (CREDENTIAL_KINDS_STORED as readonly string[]).includes(k)),
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    lastTestedAt: iso(c.lastTestedAt),
    lastTestResult: (TEST_RESULTS as readonly string[]).includes(c.lastTestResult ?? '') ? (c.lastTestResult as CredentialTestResult) : null,
    lastUsedAt: iso(c.lastUsedAt),
  };
}

function toApiTokenRecord(t: {
  id: string;
  userId: string;
  name: string;
  tokenHash: string;
  scopes: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
}): ApiTokenRecord {
  return {
    id: t.id,
    userId: t.userId,
    name: t.name,
    tokenHash: t.tokenHash,
    scopes: t.scopes,
    createdAt: t.createdAt.toISOString(),
    lastUsedAt: iso(t.lastUsedAt),
    expiresAt: iso(t.expiresAt),
  };
}

/** A node's stored LAN ranges; anything unreadable counts as unset, which is the private ranges. */
function parseLanRanges(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) && value.every((v) => typeof v === 'string') ? value : null;
  } catch {
    return null;
  }
}

function toProxyRouteRecord(r: { id: string; deploymentId: string; domain: string; entryPort: number; protocol: string; containerPort: number; lanOnly: boolean; createdBy: string; createdAt: Date }): ProxyRouteRecord {
  return {
    id: r.id,
    deploymentId: r.deploymentId,
    domain: r.domain,
    entryPort: r.entryPort,
    protocol: (ROUTE_PROTOCOLS as string[]).includes(r.protocol) ? (r.protocol as RouteProtocol) : 'http',
    containerPort: r.containerPort,
    lanOnly: r.lanOnly,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
  };
}

function toNodeRecord(n: PrismaNode): NodeRecord {
  return {
    maintenance: n.maintenance,
    portRangeStart: n.portRangeStart ?? null,
    portRangeEnd: n.portRangeEnd ?? null,
    connection: n.connection === 'outbound' ? 'outbound' : 'direct',
    proxyRole: n.proxyRole === 'entry' || n.proxyRole === 'internal' ? n.proxyRole : 'off',
    proxyAddress: n.proxyAddress ?? null,
    proxyLanRanges: parseLanRanges(n.proxyLanRanges),
    cpuCores: n.cpuCores,
    id: n.id,
    name: n.name,
    location: n.location,
    ipAddress: n.ipAddress,
    agentUrl: n.agentUrl,
    lastHeartbeat: n.lastHeartbeat.toISOString(),
    cpuPercent: n.cpuPercent,
    ramUsedMb: n.ramUsedMb,
    ramTotalMb: n.ramTotalMb,
    diskUsedGb: n.diskUsedGb,
    diskTotalGb: n.diskTotalGb,
  };
}

/** A stored JSON list of strings; anything else reads as empty rather than throwing. */
function parseStringList(raw: string | null | undefined): string[] {
  try {
    const value = JSON.parse(raw ?? '[]');
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Stored run options, checked as a request is; anything unreadable runs the image as it is. */
function parseRunColumn(raw: string | null | undefined): RunOptions {
  try {
    const parsed = parseRunOptions(JSON.parse(raw ?? '{}'));
    return parsed.ok ? parsed.value : {};
  } catch {
    return {};
  }
}

/** A stored start order; entries that are not one are dropped. */
function parseStartAfter(raw: string | null | undefined): StartAfterEntry[] {
  try {
    const value = JSON.parse(raw ?? '[]');
    if (!Array.isArray(value)) return [];
    return value.filter(
      (e): e is StartAfterEntry => e && typeof e.service === 'string' && (e.condition === 'started' || e.condition === 'healthy')
    ).map((e) => ({ service: e.service, condition: e.condition }));
  } catch {
    return [];
  }
}

const HEALTH: HealthStatus[] = ['starting', 'healthy', 'unhealthy'];
const asHealth = (value: string | null): HealthStatus | null => (HEALTH.includes(value as HealthStatus) ? (value as HealthStatus) : null);

function toGroupRecord(g: { id: string; name: string; userId: string; nodeId: string; createdAt: Date; env: string; secretEnvKeys: string }): ServerGroupRecord {
  return { id: g.id, name: g.name, userId: g.userId, nodeId: g.nodeId, createdAt: g.createdAt.toISOString(), env: parseJson(g.env), secretEnvKeys: parseStringList(g.secretEnvKeys) };
}

const GROUP_BACKUP_STATUS: GroupBackupRecord['status'][] = ['running', 'ready', 'failed'];

function toGroupBackupRecord(b: { id: string; groupId: string; status: string; createdBy: string; note: string | null; createdAt: Date }): GroupBackupRecord {
  const status = GROUP_BACKUP_STATUS.includes(b.status as GroupBackupRecord['status']) ? (b.status as GroupBackupRecord['status']) : 'failed';
  return { id: b.id, groupId: b.groupId, status, createdBy: b.createdBy, note: b.note, createdAt: b.createdAt.toISOString() };
}

function toGroupScheduleRecord(s: { id: string; groupId: string; name: string; cron: string; timezone: string; action: string; enabled: boolean; lastRunAt: Date | null; createdAt: Date }): GroupScheduleRecord {
  return { id: s.id, groupId: s.groupId, name: s.name, cron: s.cron, timezone: s.timezone, action: s.action, enabled: s.enabled, lastRunAt: iso(s.lastRunAt), createdAt: s.createdAt.toISOString() };
}

/** A schedule patch as Prisma data: only the fields given. */
function scheduleData(patch: ScheduleUpdate) {
  return {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.cron !== undefined ? { cron: patch.cron } : {}),
    ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
    ...(patch.action !== undefined ? { action: patch.action } : {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.lastRunAt !== undefined ? { lastRunAt: patch.lastRunAt ? new Date(patch.lastRunAt) : null } : {}),
  };
}

/** The unique (group, service name) index refusing a write. */
function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string }).code === 'P2002';
}

/** A stored retention policy; anything unreadable keeps every backup rather than deleting any. */
function parseRetentionColumn(raw: string | null | undefined): BackupRetention {
  try {
    const parsed = parseRetention(JSON.parse(raw ?? '{}'));
    return parsed.ok ? parsed.policy : {};
  } catch {
    return {};
  }
}

function toChannelRecord(c: {
  id: string; userId: string; kind: string; target: string; format: string; events: string; secret: string | null;
  allowPrivate: boolean; enabled: boolean; lastDeliveryAt: Date | null; lastError: string | null; createdAt: Date;
}): NotificationChannelRecord {
  return {
    ...c,
    events: parseStringList(c.events),
    lastDeliveryAt: c.lastDeliveryAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
  };
}

function toDeliveryRecord(d: {
  id: string; channelId: string; event: string; payload: string; status: string; attempts: number;
  nextAttemptAt: Date; lastError: string | null; createdAt: Date; sentAt: Date | null;
}): NotificationDeliveryRecord {
  return {
    ...d,
    status: d.status as NotificationDeliveryRecord['status'],
    nextAttemptAt: d.nextAttemptAt.toISOString(),
    createdAt: d.createdAt.toISOString(),
    sentAt: d.sentAt?.toISOString() ?? null,
  };
}

function toConfigRecord(c: PrismaConfig): ServerConfigRecord {
  return {
    id: c.id,
    userId: c.userId,
    teamId: c.teamId,
    name: c.name,
    dockerImage: c.dockerImage,
    ports: parseJson(c.ports),
    env: parseJson(c.environmentVars),
    resourceLimits: parseLimits(c.resourceLimits),
    autoRestart: c.autoRestart,
    dataPath: c.dataPath,
    persistPaths: parseStringList(c.persistPaths),
    secretEnvKeys: parseStringList(c.secretEnvKeys),
    stopTimeoutSec: c.stopTimeoutSec ?? null,
    backupRetention: parseRetentionColumn(c.backupRetention),
    registryCredentialId: c.registryCredentialId ?? null,
    type: c.type,
    createdAt: c.createdAt.toISOString(),
    run: parseRunColumn(c.runOptions),
    groupId: c.groupId,
    serviceName: c.groupId ? c.serviceName : null,
    startAfter: c.groupId ? parseStartAfter(c.startAfter) : [],
  };
}

function toDatabaseRecord(d: PrismaDatabase): ServerDatabaseRecord {
  return {
    id: d.id,
    deploymentId: d.deploymentId,
    engine: d.engine,
    name: d.name,
    username: d.username,
    password: d.password,
    host: d.host,
    port: d.port,
    lanHost: d.lanHost,
    lanPort: d.lanPort,
    containerId: d.containerId,
    status: d.status,
    createdAt: d.createdAt.toISOString(),
  };
}

function toBackupRecord(b: PrismaBackup): ServerBackupRecord {
  return {
    id: b.id,
    deploymentId: b.deploymentId,
    name: b.name,
    path: b.path,
    ref: b.ref,
    sizeBytes: b.sizeBytes,
    status: b.status,
    createdAt: b.createdAt.toISOString(),
    offsite: b.offsite ?? null,
    groupBackupId: b.groupBackupId ?? null,
  };
}

function toScheduleRecord(s: PrismaSchedule): ServerScheduleRecord {
  return {
    id: s.id,
    deploymentId: s.deploymentId,
    name: s.name,
    cron: s.cron,
    timezone: s.timezone,
    action: s.action,
    enabled: s.enabled,
    lastRunAt: iso(s.lastRunAt),
    createdAt: s.createdAt.toISOString(),
  };
}

function toSubuserRecord(s: PrismaSubuser): ServerSubuserRecord {
  return {
    id: s.id,
    deploymentId: s.deploymentId,
    email: s.email,
    userId: s.userId,
    status: s.status,
    role: s.role,
    createdAt: s.createdAt.toISOString(),
  };
}

function toDeploymentRecord(d: PrismaDeployment): DeploymentRecord {
  return {
    id: d.id,
    serverConfigId: d.serverConfigId,
    nodeId: d.nodeId,
    containerId: d.containerId,
    status: d.status as DeploymentStatus,
    startedAt: iso(d.startedAt),
    stoppedAt: iso(d.stoppedAt),
    createdAt: d.createdAt.toISOString(),
    suspendedAt: iso(d.suspendedAt),
    suspendedReason: d.suspendedReason,
    health: asHealth(d.health),
  };
}

export class PrismaRepository implements Repository {
  constructor(private readonly client: PrismaClient = getPrisma()) {}

  // ── Accounts (#174) ─────────────────────────────────────────────────────────
  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const { emailVerifiedAt, ...fields } = input;
    return toUserRecord(await this.client.user.create({ data: { ...fields, emailVerifiedAt: emailVerifiedAt ? new Date(emailVerifiedAt) : null } }));
  }

  async getUser(id: string): Promise<UserRecord | null> {
    const user = await this.client.user.findUnique({ where: { id } });
    return user ? toUserRecord(user) : null;
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const user = await this.client.user.findUnique({ where: { email } });
    return user ? toUserRecord(user) : null;
  }

  async listUsers(): Promise<UserRecord[]> {
    return (await this.client.user.findMany({ orderBy: { createdAt: 'asc' } })).map(toUserRecord);
  }

  async countUsers(): Promise<number> {
    return this.client.user.count();
  }

  async setUserPassword(id: string, passwordHash: string): Promise<UserRecord | null> {
    try {
      return toUserRecord(await this.client.user.update({ where: { id }, data: { passwordHash } }));
    } catch {
      return null; // no such user
    }
  }

  async updateUser(id: string, patch: UpdateUserInput): Promise<UserRecord | null> {
    const data: { platformRole?: string; displayName?: string; email?: string; disabledAt?: Date | null; groupOrder?: string | null } = {};
    if (patch.platformRole !== undefined) data.platformRole = patch.platformRole;
    if (patch.displayName !== undefined) data.displayName = patch.displayName;
    if (patch.email !== undefined) data.email = patch.email;
    if (patch.disabledAt !== undefined) data.disabledAt = patch.disabledAt ? new Date(patch.disabledAt) : null;
    if (patch.groupOrder !== undefined) data.groupOrder = patch.groupOrder ? JSON.stringify(patch.groupOrder) : null;
    try {
      return toUserRecord(await this.client.user.update({ where: { id }, data }));
    } catch {
      return null; // no such user
    }
  }

  async changeUserEmail(id: string, email: string): Promise<UserRecord | null> {
    const user = await this.client.user.findUnique({ where: { id } });
    if (!user) return null;
    const shared = (await this.client.serverSubuser.findMany({ where: { userId: id }, select: { deploymentId: true } })).map((s) => s.deploymentId);
    const [updated] = await this.client.$transaction([
      this.client.user.update({ where: { id }, data: { email, emailVerifiedAt: new Date() } }),
      // An invitation to the new address on a server the account already shares
      // would collide with its share there, and grants nothing it does not have.
      // (`OR`, not `NOT`: a pending invitation has no user, and `NOT userId = x`
      // is never true of a NULL in SQL.)
      this.client.serverSubuser.deleteMany({ where: { email, deploymentId: { in: shared }, OR: [{ userId: null }, { userId: { not: id } }] } }),
      this.client.serverSubuser.updateMany({ where: { userId: id }, data: { email } }),
      this.client.serverSubuser.updateMany({ where: { email, status: { not: 'active' } }, data: { userId: id, status: 'active' } }),
      this.client.notificationChannel.updateMany({ where: { userId: id, kind: 'email' }, data: { target: email } }),
    ]);
    return toUserRecord(updated);
  }

  async accountHoldings(userId: string): Promise<{ serverIds: string[]; teamIds: string[] }> {
    const [deployments, teams] = await Promise.all([
      this.client.deployment.findMany({ where: { serverConfig: { userId } }, select: { id: true } }),
      this.client.team.findMany({ where: { ownerId: userId }, select: { id: true } }),
    ]);
    return { serverIds: deployments.map((d) => d.id), teamIds: teams.map((t) => t.id) };
  }

  async deleteUser(id: string, heirId: string | null): Promise<{ serverIds: string[]; teamIds: string[] } | null> {
    return this.client.$transaction(async (tx) => {
      if (!(await tx.user.findUnique({ where: { id } }))) return null;
      const [deployments, teams] = await Promise.all([
        tx.deployment.findMany({ where: { serverConfig: { userId: id } }, select: { id: true } }),
        tx.team.findMany({ where: { ownerId: id }, select: { id: true } }),
      ]);
      const serverIds = deployments.map((d) => d.id);
      const teamIds = teams.map((t) => t.id);
      if ((serverIds.length || teamIds.length) && !heirId) throw new Error('an account that owns servers or teams needs an heir');
      if (heirId) {
        await tx.serverConfig.updateMany({ where: { userId: id }, data: { userId: heirId } });
        await tx.serverSubuser.deleteMany({ where: { userId: heirId, deploymentId: { in: serverIds } } });
        await tx.team.updateMany({ where: { ownerId: id }, data: { ownerId: heirId } });
        await tx.teamMember.deleteMany({ where: { userId: heirId, teamId: { in: teamIds } } });
      }
      const channels = (await tx.notificationChannel.findMany({ where: { userId: id }, select: { id: true } })).map((c) => c.id);
      await tx.notificationDelivery.deleteMany({ where: { channelId: { in: channels } } });
      await tx.notificationChannel.deleteMany({ where: { userId: id } });
      await tx.serverSubuser.deleteMany({ where: { userId: id } });
      await tx.teamMember.deleteMany({ where: { userId: id } });
      await tx.session.deleteMany({ where: { userId: id } });
      await tx.apiToken.deleteMany({ where: { userId: id } });
      await tx.recoveryCode.deleteMany({ where: { userId: id } });
      await tx.rememberedDevice.deleteMany({ where: { userId: id } });
      await tx.passwordReset.deleteMany({ where: { userId: id } });
      await tx.emailVerification.deleteMany({ where: { userId: id } });
      await tx.user.delete({ where: { id } });
      return { serverIds, teamIds };
    });
  }

  async restrictUserWebhooks(userId: string): Promise<void> {
    await this.client.notificationChannel.updateMany({ where: { userId }, data: { allowPrivate: false } });
  }

  // ── Platform roles ──────────────────────────────────────────────────────────
  async listPlatformRoles(): Promise<PlatformRoleRecord[]> {
    return (
      await this.client.platformRole.findMany({ orderBy: [{ createdAt: 'asc' }, { slug: 'asc' }], include: { defaultFor: { select: { id: true } } } })
    ).map(toPlatformRoleRecord);
  }

  async setDefaultPlatformRole(slug: string): Promise<boolean> {
    // One row: a second change at once replaces the first, never adds a default.
    try {
      await this.client.platformRoleDefault.upsert({ where: { id: DEFAULT_ROLE_ROW }, create: { id: DEFAULT_ROLE_ROW, slug }, update: { slug } });
      return true;
    } catch (err) {
      if (isForeignKeyError(err)) return false; // no such role
      throw err;
    }
  }

  async createPlatformRole(input: { slug: string; name: string; permissions: string[] }): Promise<PlatformRoleRecord> {
    return toPlatformRoleRecord(await this.client.platformRole.create({ data: { ...input, permissions: input.permissions.join(' ') } }));
  }

  async updatePlatformRole(slug: string, patch: { name?: string; permissions?: string[] }): Promise<PlatformRoleRecord | null> {
    const data: { name?: string; permissions?: string } = {};
    if (patch.name !== undefined) data.name = patch.name;
    if (patch.permissions !== undefined) data.permissions = patch.permissions.join(' ');
    try {
      return toPlatformRoleRecord(await this.client.platformRole.update({ where: { slug }, data, include: { defaultFor: { select: { id: true } } } }));
    } catch {
      return null; // no such role
    }
  }

  async deletePlatformRole(slug: string, replacement: string): Promise<{ accountIds: string[] } | null | 'is-default'> {
    try {
      return await this.client.$transaction(async (tx) => {
        if (!(await tx.platformRole.findUnique({ where: { slug } }))) return null;
        if ((await tx.platformRoleDefault.findUnique({ where: { id: DEFAULT_ROLE_ROW } }))?.slug === slug) return 'is-default' as const;
        const accountIds = (await tx.user.findMany({ where: { platformRole: slug }, select: { id: true } })).map((u) => u.id);
        await tx.user.updateMany({ where: { platformRole: slug }, data: { platformRole: replacement } });
        await tx.platformRole.delete({ where: { slug } });
        return { accountIds };
      });
    } catch (err) {
      // Made the default by another request in between: the foreign key refused, and the transaction undid the move.
      if (isForeignKeyError(err)) return 'is-default';
      throw err;
    }
  }

  // ── Teams (#177) ────────────────────────────────────────────────────────────
  async createTeam(input: { id: string; name: string; ownerId: string }): Promise<TeamRecord> {
    return toTeamRecord(await this.client.team.create({ data: input }));
  }

  async getTeam(id: string): Promise<TeamRecord | null> {
    const t = await this.client.team.findUnique({ where: { id } });
    return t ? toTeamRecord(t) : null;
  }

  async listTeamsForUser(userId: string): Promise<TeamRecord[]> {
    const rows = await this.client.team.findMany({
      where: { OR: [{ ownerId: userId }, { members: { some: { userId } } }] },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(toTeamRecord);
  }

  async renameTeam(id: string, name: string): Promise<TeamRecord | null> {
    // updateMany, not update: a missing row is an answer here, not an exception.
    const { count } = await this.client.team.updateMany({ where: { id }, data: { name } });
    return count ? this.getTeam(id) : null;
  }

  async listTeamServers(teamId: string): Promise<TeamServerView[]> {
    const rows = await this.client.deployment.findMany({
      where: { serverConfig: { teamId } },
      include: { serverConfig: true },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((d) => ({ id: d.id, name: d.serverConfig.name, status: d.status, ownerId: d.serverConfig.userId }));
  }

  async deleteTeam(id: string): Promise<void> {
    // Detach the team's servers first so they stay reachable by their owner.
    await this.client.serverConfig.updateMany({ where: { teamId: id }, data: { teamId: null } });
    await this.client.team.delete({ where: { id } });
  }

  async addTeamMember(input: { teamId: string; userId: string; role: string }): Promise<TeamMemberRecord> {
    const m = await this.client.teamMember.upsert({
      where: { teamId_userId: { teamId: input.teamId, userId: input.userId } },
      create: { id: randomUUID(), ...input },
      update: { role: input.role },
    });
    return toTeamMemberRecord(m);
  }

  async listTeamMembers(teamId: string): Promise<TeamMemberView[]> {
    const rows = await this.client.teamMember.findMany({ where: { teamId }, orderBy: { createdAt: 'asc' } });
    // TeamMember has no relation to User (ids are free-form, see the User model),
    // so the accounts are resolved in one extra query rather than a join.
    const users = await this.client.user.findMany({ where: { id: { in: rows.map((m) => m.userId) } } });
    const byId = new Map(users.map((u) => [u.id, u]));
    return rows.map((m) => ({
      ...toTeamMemberRecord(m),
      email: byId.get(m.userId)?.email ?? '',
      displayName: byId.get(m.userId)?.displayName ?? m.userId,
    }));
  }

  async getTeamMember(teamId: string, userId: string): Promise<TeamMemberRecord | null> {
    const m = await this.client.teamMember.findUnique({ where: { teamId_userId: { teamId, userId } } });
    return m ? toTeamMemberRecord(m) : null;
  }

  async removeTeamMember(teamId: string, userId: string): Promise<void> {
    await this.client.teamMember.deleteMany({ where: { teamId, userId } });
  }

  async setServerTeam(serverConfigId: string, teamId: string | null): Promise<void> {
    await this.client.serverConfig.update({ where: { id: serverConfigId }, data: { teamId } });
  }

  async upsertNode(input: UpsertNodeInput): Promise<NodeRecord> {
    // Undefined fields mean "preserve": liveness-only heartbeats (every 1s) omit
    // resources, which arrive only every 5s — so we must not null them out on the
    // in-between beats. Only keys explicitly provided are written on update.
    const provided = <T>(v: T | undefined): v is T => v !== undefined;
    const update = {
      lastHeartbeat: new Date(input.lastHeartbeat),
      ...(provided(input.name) ? { name: input.name } : {}),
      ...(provided(input.location) ? { location: input.location } : {}),
      ...(provided(input.ipAddress) ? { ipAddress: input.ipAddress } : {}),
      ...(provided(input.agentUrl) ? { agentUrl: input.agentUrl } : {}),
      ...(provided(input.cpuPercent) ? { cpuPercent: input.cpuPercent } : {}),
      ...(provided(input.cpuCores) ? { cpuCores: input.cpuCores } : {}),
      ...(provided(input.ramUsedMb) ? { ramUsedMb: input.ramUsedMb } : {}),
      ...(provided(input.ramTotalMb) ? { ramTotalMb: input.ramTotalMb } : {}),
      ...(provided(input.diskUsedGb) ? { diskUsedGb: input.diskUsedGb } : {}),
      ...(provided(input.diskTotalGb) ? { diskTotalGb: input.diskTotalGb } : {}),
      ...(provided(input.connection) ? { connection: input.connection } : {}),
    };
    const node = await this.client.node.upsert({
      where: { id: input.id },
      create: {
        id: input.id,
        name: input.name ?? input.id,
        location: input.location ?? null,
        ipAddress: input.ipAddress ?? null,
        agentUrl: input.agentUrl ?? null,
        lastHeartbeat: new Date(input.lastHeartbeat),
        cpuPercent: input.cpuPercent ?? null,
        ramUsedMb: input.ramUsedMb ?? null,
        ramTotalMb: input.ramTotalMb ?? null,
        diskUsedGb: input.diskUsedGb ?? null,
        diskTotalGb: input.diskTotalGb ?? null,
        connection: input.connection ?? 'direct',
      },
      update,
    });
    return toNodeRecord(node);
  }

  async listNodes(): Promise<NodeRecord[]> {
    const nodes = await this.client.node.findMany({ orderBy: { id: 'asc' } });
    return nodes.map(toNodeRecord);
  }

  // ── Sessions (#227) ────────────────────────────────────────────────────────
  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const row = await this.client.session.create({
      data: { id: randomUUID(), userId: input.userId, userAgent: input.userAgent ?? null, ipAddress: input.ipAddress ?? null },
    });
    return toSessionRecord(row);
  }

  async getSession(id: string): Promise<SessionRecord | null> {
    const row = await this.client.session.findUnique({ where: { id } });
    return row ? toSessionRecord(row) : null;
  }

  async listSessions(userId: string): Promise<SessionRecord[]> {
    const rows = await this.client.session.findMany({ where: { userId }, orderBy: { lastSeenAt: 'desc' } });
    return rows.map(toSessionRecord);
  }

  async deleteSession(id: string): Promise<void> {
    await this.client.session.deleteMany({ where: { id } });
  }

  async deleteSessionsForUser(userId: string, exceptId?: string): Promise<void> {
    await this.client.session.deleteMany({
      where: { userId, ...(exceptId ? { id: { not: exceptId } } : {}) },
    });
  }

  async touchSession(id: string, at: string): Promise<void> {
    await this.client.session.updateMany({ where: { id }, data: { lastSeenAt: new Date(at) } });
  }

  // ── Password resets (#344) ─────────────────────────────────────────────────

  async createPasswordReset(input: { userId: string; tokenHash: string; expiresAt: string }): Promise<void> {
    // A new link supersedes the old ones: only the most recent mail works.
    await this.client.$transaction([
      this.client.passwordReset.deleteMany({ where: { userId: input.userId, usedAt: null } }),
      this.client.passwordReset.create({
        data: { id: randomUUID(), userId: input.userId, tokenHash: input.tokenHash, expiresAt: new Date(input.expiresAt) },
      }),
    ]);
  }

  async consumePasswordReset(tokenHash: string, now: string): Promise<string | null> {
    const at = new Date(now);
    // The claim is the update: only one caller can move usedAt off null.
    const claimed = await this.client.passwordReset.updateMany({
      where: { tokenHash, usedAt: null, expiresAt: { gt: at } },
      data: { usedAt: at },
    });
    if (claimed.count !== 1) return null;
    return (await this.client.passwordReset.findUnique({ where: { tokenHash } }))?.userId ?? null;
  }

  // ── Email confirmation (#367) ──────────────────────────────────────────────
  async createEmailVerification(input: { userId: string; tokenHash: string; expiresAt: string }): Promise<void> {
    // A new link supersedes the old ones: only the most recent mail works.
    await this.client.$transaction([
      this.client.emailVerification.deleteMany({ where: { userId: input.userId, usedAt: null } }),
      this.client.emailVerification.create({
        data: { id: randomUUID(), userId: input.userId, tokenHash: input.tokenHash, expiresAt: new Date(input.expiresAt) },
      }),
    ]);
  }

  async consumeEmailVerification(tokenHash: string, now: string): Promise<string | null> {
    const at = new Date(now);
    // The claim is the update: only one caller can move usedAt off null.
    const claimed = await this.client.emailVerification.updateMany({
      where: { tokenHash, usedAt: null, expiresAt: { gt: at } },
      data: { usedAt: at },
    });
    if (claimed.count !== 1) return null;
    return (await this.client.emailVerification.findUnique({ where: { tokenHash } }))?.userId ?? null;
  }

  async setUserEmailVerified(id: string, at: string): Promise<void> {
    await this.client.user.updateMany({ where: { id, emailVerifiedAt: null }, data: { emailVerifiedAt: new Date(at) } });
  }

  // ── API tokens (#228) ──────────────────────────────────────────────────────
  async createRememberedDevice(input: CreateRememberedDeviceInput): Promise<RememberedDeviceRecord> {
    const device = await this.client.rememberedDevice.create({
      data: {
        id: randomUUID(),
        userId: input.userId,
        secretHash: input.secretHash,
        label: input.label ?? null,
        expiresAt: new Date(input.expiresAt),
      },
    });
    return toRememberedDeviceRecord(device);
  }

  async getRememberedDeviceByHash(secretHash: string): Promise<RememberedDeviceRecord | null> {
    const device = await this.client.rememberedDevice.findUnique({ where: { secretHash } });
    return device ? toRememberedDeviceRecord(device) : null;
  }

  async listRememberedDevices(userId: string): Promise<RememberedDeviceRecord[]> {
    const rows = await this.client.rememberedDevice.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    return rows.map(toRememberedDeviceRecord);
  }

  async getRememberedDevice(id: string): Promise<RememberedDeviceRecord | null> {
    const device = await this.client.rememberedDevice.findUnique({ where: { id } });
    return device ? toRememberedDeviceRecord(device) : null;
  }

  async deleteRememberedDevice(id: string): Promise<void> {
    await this.client.rememberedDevice.deleteMany({ where: { id } });
  }

  async deleteRememberedDevicesForUser(userId: string): Promise<void> {
    await this.client.rememberedDevice.deleteMany({ where: { userId } });
  }

  async touchRememberedDevice(id: string, at: string): Promise<void> {
    await this.client.rememberedDevice.updateMany({ where: { id }, data: { lastUsedAt: new Date(at) } });
  }

  async createApiToken(input: CreateApiTokenInput): Promise<ApiTokenRecord> {
    const token = await this.client.apiToken.create({
      data: {
        id: randomUUID(),
        userId: input.userId,
        name: input.name,
        tokenHash: input.tokenHash,
        scopes: input.scopes,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      },
    });
    return toApiTokenRecord(token);
  }

  async getApiTokenByHash(tokenHash: string): Promise<ApiTokenRecord | null> {
    const token = await this.client.apiToken.findUnique({ where: { tokenHash } });
    return token ? toApiTokenRecord(token) : null;
  }

  async listApiTokens(userId: string): Promise<ApiTokenRecord[]> {
    const rows = await this.client.apiToken.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    return rows.map(toApiTokenRecord);
  }

  async getApiToken(id: string): Promise<ApiTokenRecord | null> {
    const token = await this.client.apiToken.findUnique({ where: { id } });
    return token ? toApiTokenRecord(token) : null;
  }

  async deleteApiToken(id: string): Promise<void> {
    await this.client.apiToken.deleteMany({ where: { id } });
  }

  async touchApiToken(id: string, at: string): Promise<void> {
    await this.client.apiToken.updateMany({ where: { id }, data: { lastUsedAt: new Date(at) } });
  }

  // ── Stored logins (credentials.ts) ────────────────────────────────────────
  async createCredential(input: CreateCredentialInput): Promise<CredentialRecord> {
    const row = await this.client.credential.create({
      data: { ...input, kinds: input.kinds.join(',') },
    });
    return toCredentialRecord(row);
  }

  async listCredentials(): Promise<CredentialRecord[]> {
    const rows = await this.client.credential.findMany({ orderBy: { createdAt: 'asc' } });
    return rows.map(toCredentialRecord);
  }

  async getCredential(id: string): Promise<CredentialRecord | null> {
    const row = await this.client.credential.findUnique({ where: { id } });
    return row ? toCredentialRecord(row) : null;
  }

  async updateCredential(id: string, patch: UpdateCredentialInput): Promise<CredentialRecord | null> {
    const { lastTest, kinds, ...fields } = patch;
    const data: Record<string, unknown> = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (kinds !== undefined) data.kinds = kinds.join(',');
    if (Object.keys(data).length) data.updatedAt = new Date();
    if (lastTest) Object.assign(data, { lastTestedAt: new Date(lastTest.at), lastTestResult: lastTest.result, lastTestMessage: lastTest.message });
    const { count } = await this.client.credential.updateMany({ where: { id }, data });
    return count ? this.getCredential(id) : null;
  }

  async deleteCredential(id: string): Promise<string[]> {
    const detached = await this.listServersUsingCredential(id);
    // One transaction: a login gone while a server still names it would be a pull that fails without saying why.
    await this.client.$transaction([
      this.client.serverConfig.updateMany({ where: { registryCredentialId: id }, data: { registryCredentialId: null } }),
      this.client.credential.deleteMany({ where: { id } }),
    ]);
    return detached.map((s) => s.deploymentId);
  }

  async listServersUsingCredential(id: string): Promise<{ deploymentId: string; name: string }[]> {
    const rows = await this.client.deployment.findMany({
      where: { serverConfig: { registryCredentialId: id } },
      select: { id: true, serverConfig: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => ({ deploymentId: r.id, name: r.serverConfig.name }));
  }

  async touchCredential(id: string, at: string): Promise<void> {
    await this.client.credential.updateMany({ where: { id }, data: { lastUsedAt: new Date(at) } });
  }

  // ── Two-factor (#229) ──────────────────────────────────────────────────────
  async setUserTotp(id: string, totp: { secret: string | null; enabledAt: string | null }): Promise<UserRecord | null> {
    try {
      const user = await this.client.user.update({
        where: { id },
        data: { totpSecret: totp.secret, totpEnabledAt: totp.enabledAt ? new Date(totp.enabledAt) : null },
      });
      return toUserRecord(user);
    } catch {
      return null; // no such user
    }
  }

  async replaceRecoveryCodes(userId: string, codeHashes: string[]): Promise<void> {
    // One transaction: a person left with the old codes deleted and the new ones
    // unwritten has no way back into their own account.
    await this.client.$transaction([
      this.client.recoveryCode.deleteMany({ where: { userId } }),
      ...codeHashes.map((codeHash) => this.client.recoveryCode.create({ data: { id: randomUUID(), userId, codeHash } })),
    ]);
  }

  async consumeRecoveryCode(userId: string, codeHash: string): Promise<boolean> {
    // deleteMany rather than find-then-delete: the delete is the check, so two
    // simultaneous logins cannot both spend the same code.
    const { count } = await this.client.recoveryCode.deleteMany({ where: { userId, codeHash } });
    return count > 0;
  }

  async countRecoveryCodes(userId: string): Promise<number> {
    return this.client.recoveryCode.count({ where: { userId } });
  }

  async registerNode(input: RegisterNodeInput): Promise<NodeRecord> {
    const node = await this.client.node.upsert({
      where: { id: input.id },
      create: {
        id: input.id,
        name: input.name ?? input.id,
        location: input.location ?? null,
        agentUrl: input.agentUrl ?? null,
        maintenance: input.maintenance ?? false,
        portRangeStart: input.portRange?.start ?? null,
        portRangeEnd: input.portRange?.end ?? null,
        connection: input.connection ?? 'direct',
        proxyRole: input.proxyRole ?? 'off',
        proxyAddress: input.proxyAddress ?? null,
        proxyLanRanges: input.proxyLanRanges ? JSON.stringify(input.proxyLanRanges) : null,
        // Registered-but-unseen → epoch so it reads offline until its agent beats.
        lastHeartbeat: new Date(0),
      },
      update: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.location !== undefined ? { location: input.location } : {}),
        ...(input.agentUrl !== undefined ? { agentUrl: input.agentUrl } : {}),
        ...(input.maintenance !== undefined ? { maintenance: input.maintenance } : {}),
        ...(input.connection !== undefined ? { connection: input.connection } : {}),
        ...(input.proxyRole !== undefined ? { proxyRole: input.proxyRole } : {}),
        ...(input.proxyAddress !== undefined ? { proxyAddress: input.proxyAddress } : {}),
        ...(input.proxyLanRanges !== undefined ? { proxyLanRanges: input.proxyLanRanges ? JSON.stringify(input.proxyLanRanges) : null } : {}),
        ...(input.portRange !== undefined
          ? { portRangeStart: input.portRange?.start ?? null, portRangeEnd: input.portRange?.end ?? null }
          : {}),
      },
    });
    return toNodeRecord(node);
  }

  async deleteNode(id: string): Promise<void> {
    // Detach deployments first so the FK doesn't block the delete.
    await this.client.deployment.updateMany({ where: { nodeId: id }, data: { nodeId: null } });
    // Ports on a machine that is gone are held by nothing (#233).
    await this.client.portAllocation.deleteMany({ where: { nodeId: id } });
    await this.client.nodeSample.deleteMany({ where: { nodeId: id } });
    await this.client.node.delete({ where: { id } });
  }

  // One minute's rows for a whole fleet are a few dozen at most: upserts in one
  // transaction (SQLite has no createMany skipDuplicates), so a minute reported
  // twice replaces itself instead of failing the batch.
  async addNodeSamples(rows: NodeSampleRecord[]): Promise<void> {
    if (rows.length === 0) return;
    await this.client.$transaction(
      rows.map((r) => {
        const data = { ...r, at: new Date(r.at) };
        return this.client.nodeSample.upsert({ where: { nodeId_at: { nodeId: r.nodeId, at: data.at } }, create: data, update: data });
      })
    );
  }

  async addServerSamples(rows: ServerSampleRecord[]): Promise<void> {
    if (rows.length === 0) return;
    await this.client.$transaction(
      rows.map((r) => {
        const data = { ...r, at: new Date(r.at) };
        return this.client.serverSample.upsert({ where: { deploymentId_at: { deploymentId: r.deploymentId, at: data.at } }, create: data, update: data });
      })
    );
  }

  async listNodeSamples(nodeId: string, since: string): Promise<NodeSampleRecord[]> {
    const rows = await this.client.nodeSample.findMany({ where: { nodeId, at: { gte: new Date(since) } }, orderBy: { at: 'asc' } });
    return rows.map((r) => ({ ...r, at: r.at.toISOString() }));
  }

  async listServerSamples(deploymentId: string, since: string): Promise<ServerSampleRecord[]> {
    const rows = await this.client.serverSample.findMany({ where: { deploymentId, at: { gte: new Date(since) } }, orderBy: { at: 'asc' } });
    return rows.map((r) => ({ ...r, at: r.at.toISOString() }));
  }

  async deleteSamplesBefore(cutoff: string): Promise<number> {
    const at = { lt: new Date(cutoff) };
    const [nodes, servers] = await this.client.$transaction([
      this.client.nodeSample.deleteMany({ where: { at } }),
      this.client.serverSample.deleteMany({ where: { at } }),
    ]);
    return nodes.count + servers.count;
  }

  async setNodeLinkTokenHash(id: string, hash: string): Promise<void> {
    await this.client.node.updateMany({ where: { id }, data: { linkTokenHash: hash } });
  }

  async getNodeLinkTokenHash(id: string): Promise<string | null> {
    const node = await this.client.node.findUnique({ where: { id }, select: { linkTokenHash: true } });
    return node?.linkTokenHash ?? null;
  }

  async setNodeAgentToken(id: string, sealed: string | null): Promise<void> {
    await this.client.node.updateMany({ where: { id }, data: { agentTokenSealed: sealed } });
  }

  async listNodeAgentTokens(): Promise<{ id: string; sealed: string }[]> {
    const rows = await this.client.node.findMany({ where: { agentTokenSealed: { not: null } }, select: { id: true, agentTokenSealed: true } });
    return rows.map((r) => ({ id: r.id, sealed: r.agentTokenSealed as string }));
  }

  async setNodeAgentCa(id: string, pem: string | null): Promise<void> {
    await this.client.node.updateMany({ where: { id }, data: { agentCa: pem } });
  }

  async listNodeAgentCas(): Promise<{ id: string; pem: string }[]> {
    const rows = await this.client.node.findMany({ where: { agentCa: { not: null } }, select: { id: true, agentCa: true } });
    return rows.map((r) => ({ id: r.id, pem: r.agentCa as string }));
  }

  async createServerConfig(input: CreateServerConfigInput): Promise<ServerConfigRecord> {
    const config = await this.client.serverConfig.create({
      data: {
        id: randomUUID(),
        userId: input.userId,
        teamId: input.teamId ?? null,
        name: input.name,
        dockerImage: input.dockerImage,
        ports: JSON.stringify(input.ports ?? {}),
        environmentVars: JSON.stringify(input.env ?? {}),
        resourceLimits: JSON.stringify(input.resourceLimits ?? {}),
        autoRestart: input.autoRestart ?? false,
        dataPath: input.dataPath ?? null,
        persistPaths: JSON.stringify(input.persistPaths ?? []),
        secretEnvKeys: JSON.stringify(input.secretEnvKeys ?? []),
        stopTimeoutSec: input.stopTimeoutSec ?? null,
        registryCredentialId: input.registryCredentialId ?? null,
        type: input.type ?? 'generic',
        runOptions: JSON.stringify(input.run ?? {}),
        groupId: input.groupId ?? null,
        serviceName: input.groupId ? input.serviceName ?? null : null,
        startAfter: JSON.stringify(input.groupId ? input.startAfter ?? [] : []),
      },
    }).catch((err) => {
      if (isUniqueViolation(err)) throw new ServiceNameTakenError(input.serviceName ?? '');
      throw err;
    });
    return toConfigRecord(config);
  }

  async createDeployment(serverConfigId: string, nodeId: string | null): Promise<DeploymentRecord> {
    const deployment = await this.client.deployment.create({
      data: { id: randomUUID(), serverConfigId, nodeId, status: 'pending' },
    });
    return toDeploymentRecord(deployment);
  }

  async updateDeploymentStatus(id: string, patch: DeploymentStatusPatch): Promise<DeploymentRecord | null> {
    const exists = await this.client.deployment.findUnique({ where: { id } });
    if (!exists) return null;
    const deployment = await this.client.deployment.update({
      where: { id },
      data: {
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.nodeId !== undefined ? { nodeId: patch.nodeId } : {}),
        ...(patch.containerId !== undefined ? { containerId: patch.containerId } : {}),
        ...(patch.startedAt !== undefined ? { startedAt: patch.startedAt ? new Date(patch.startedAt) : null } : {}),
        ...(patch.stoppedAt !== undefined ? { stoppedAt: patch.stoppedAt ? new Date(patch.stoppedAt) : null } : {}),
        ...(patch.suspendedAt !== undefined ? { suspendedAt: patch.suspendedAt ? new Date(patch.suspendedAt) : null } : {}),
        ...(patch.suspendedReason !== undefined ? { suspendedReason: patch.suspendedReason } : {}),
        ...(patch.health !== undefined ? { health: patch.health } : {}),
      },
    });
    return toDeploymentRecord(deployment);
  }

  async appendDeploymentEvent(deploymentId: string, event: string, message: string): Promise<void> {
    await this.client.deploymentEvent.create({
      data: { id: randomUUID(), deploymentId, event, message },
    });
  }

  async listDeployments(): Promise<DeploymentView[]> {
    const rows = await this.client.deployment.findMany({
      include: { serverConfig: true },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((d) => ({
      ...toDeploymentRecord(d),
      name: d.serverConfig.name,
      dockerImage: d.serverConfig.dockerImage,
      userId: d.serverConfig.userId,
      teamId: d.serverConfig.teamId,
      type: d.serverConfig.type,
      resourceLimits: parseLimits(d.serverConfig.resourceLimits),
      autoRestart: d.serverConfig.autoRestart,
      groupId: d.serverConfig.groupId,
      serviceName: d.serverConfig.groupId ? d.serverConfig.serviceName : null,
    }));
  }

  async listDeploymentsForUser(user: { id: string; email: string }): Promise<DeploymentView[]> {
    const rows = await this.client.deployment.findMany({
      where: {
        OR: [
          { serverConfig: { userId: user.id } },
          // Only active shares — a pending invitation grants nothing yet (#176).
          { subusers: { some: { userId: user.id, status: 'active' } } },
          // Plus everything shared with a team they belong to (#177).
          { serverConfig: { team: { members: { some: { userId: user.id } } } } },
          // …and of teams they own, which holds no membership row for them.
          { serverConfig: { team: { ownerId: user.id } } },
        ],
      },
      include: { serverConfig: true },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((d) => ({
      ...toDeploymentRecord(d),
      name: d.serverConfig.name,
      dockerImage: d.serverConfig.dockerImage,
      userId: d.serverConfig.userId,
      teamId: d.serverConfig.teamId,
      type: d.serverConfig.type,
      resourceLimits: parseLimits(d.serverConfig.resourceLimits),
      autoRestart: d.serverConfig.autoRestart,
      groupId: d.serverConfig.groupId,
      serviceName: d.serverConfig.groupId ? d.serverConfig.serviceName : null,
    }));
  }

  async updateDeploymentConfig(deploymentId: string, patch: UpdateServerConfigInput): Promise<ServerConfigRecord | null> {
    const d = await this.client.deployment.findUnique({ where: { id: deploymentId } });
    if (!d) return null;
    // Undefined means "leave it": only keys explicitly provided are written, so a
    // partial edit cannot blank the rest of the config.
    const provided = <T>(v: T | undefined): v is T => v !== undefined;
    const updated = await this.client.serverConfig.update({
      where: { id: d.serverConfigId },
      data: {
        ...(provided(patch.name) ? { name: patch.name } : {}),
        ...(provided(patch.dockerImage) ? { dockerImage: patch.dockerImage } : {}),
        ...(provided(patch.ports) ? { ports: JSON.stringify(patch.ports) } : {}),
        ...(provided(patch.env) ? { environmentVars: JSON.stringify(patch.env) } : {}),
        ...(provided(patch.resourceLimits) ? { resourceLimits: JSON.stringify(patch.resourceLimits) } : {}),
        ...(provided(patch.autoRestart) ? { autoRestart: patch.autoRestart } : {}),
        ...(provided(patch.persistPaths) ? { persistPaths: JSON.stringify(patch.persistPaths) } : {}),
        ...(provided(patch.secretEnvKeys) ? { secretEnvKeys: JSON.stringify(patch.secretEnvKeys) } : {}),
        ...(provided(patch.stopTimeoutSec) ? { stopTimeoutSec: patch.stopTimeoutSec } : {}),
        ...(provided(patch.backupRetention) ? { backupRetention: JSON.stringify(patch.backupRetention) } : {}),
        ...(provided(patch.registryCredentialId) ? { registryCredentialId: patch.registryCredentialId } : {}),
        ...(provided(patch.run) ? { runOptions: JSON.stringify(patch.run) } : {}),
        ...(provided(patch.serviceName) ? { serviceName: patch.serviceName } : {}),
        ...(provided(patch.startAfter) ? { startAfter: JSON.stringify(patch.startAfter) } : {}),
        // Outside a group there is no hostname and no start order.
        ...(patch.groupId === null ? { groupId: null, serviceName: null, startAfter: '[]' } : provided(patch.groupId) ? { groupId: patch.groupId } : {}),
      },
    }).catch((err) => {
      if (isUniqueViolation(err)) throw new ServiceNameTakenError(patch.serviceName ?? '');
      throw err;
    });
    return toConfigRecord(updated);
  }

  async transferDeploymentOwner(input: TransferOwnershipInput): Promise<ServerConfigRecord | null> {
    const d = await this.client.deployment.findUnique({ where: { id: input.deploymentId } });
    if (!d) return null;

    // One transaction (#230). A server whose owner moved but whose outgoing owner
    // never received their retained share is a server that person has silently
    // lost — and nothing outside can tell that is what happened.
    const [updated] = await this.client.$transaction([
      this.client.serverConfig.update({
        where: { id: d.serverConfigId },
        data: { userId: input.newOwnerId },
      }),
      ...(input.dropShareId ? [this.client.serverSubuser.delete({ where: { id: input.dropShareId } })] : []),
      ...(input.retainedShare
        ? [
            this.client.serverSubuser.upsert({
              where: { deploymentId_email: { deploymentId: input.deploymentId, email: input.retainedShare.email } },
              create: {
                id: randomUUID(),
                deploymentId: input.deploymentId,
                email: input.retainedShare.email,
                userId: input.retainedShare.userId,
                role: input.retainedShare.role,
                status: 'active',
              },
              update: { userId: input.retainedShare.userId, role: input.retainedShare.role, status: 'active' },
            }),
          ]
        : []),
    ]);
    return toConfigRecord(updated);
  }

  async getDeploymentConfig(deploymentId: string): Promise<ServerConfigRecord | null> {
    const d = await this.client.deployment.findUnique({
      where: { id: deploymentId },
      include: { serverConfig: { include: { group: true } } },
    });
    if (!d) return null;
    const group = d.serverConfig.group;
    return { ...toConfigRecord(d.serverConfig), ...(group ? { groupEnv: parseJson(group.env) } : {}) };
  }

  async deleteDeployment(id: string): Promise<void> {
    const deployment = await this.client.deployment.findUnique({ where: { id } });
    if (!deployment) return;
    // Remove child rows first (FKs have no cascade), then the deployment and its
    // now-orphan server config.
    //
    // All of it in ONE transaction (#293). Deleting a *running* server also emits
    // server.stop, and the agent's server.stopped/crashed comes back while this
    // is still executing — the lifecycle consumer then appends a DeploymentEvent
    // for the deployment being deleted, reopening a reference the deleteMany just
    // closed, and the final delete fails on the foreign key. As separate
    // statements there is a window for that; as a transaction the write either
    // lands before this (and is deleted with the rest) or after it (and finds no
    // deployment to attach to, which `lifecycle.ts` already handles).
    await this.client.$transaction([
      this.client.deploymentEvent.deleteMany({ where: { deploymentId: id } }),
      this.client.serverDatabase.deleteMany({ where: { deploymentId: id } }),
      this.client.serverBackup.deleteMany({ where: { deploymentId: id } }),
      this.client.serverSchedule.deleteMany({ where: { deploymentId: id } }),
      this.client.serverSubuser.deleteMany({ where: { deploymentId: id } }),
      this.client.portAllocation.deleteMany({ where: { deploymentId: id } }),
      this.client.serverSample.deleteMany({ where: { deploymentId: id } }),
      this.client.proxyRoute.deleteMany({ where: { deploymentId: id } }),
      this.client.deployment.delete({ where: { id } }),
    ]);
    await this.client.serverConfig.delete({ where: { id: deployment.serverConfigId } }).catch(() => {
      // Config may be shared/already gone; ignore.
    });
  }

  async createDatabase(input: CreateServerDatabaseInput): Promise<ServerDatabaseRecord> {
    const db = await this.client.serverDatabase.create({ data: { id: randomUUID(), ...input } });
    return toDatabaseRecord(db);
  }

  async listDatabases(deploymentId: string): Promise<ServerDatabaseRecord[]> {
    const rows = await this.client.serverDatabase.findMany({ where: { deploymentId }, orderBy: { createdAt: 'asc' } });
    return rows.map(toDatabaseRecord);
  }

  async getDatabase(id: string): Promise<ServerDatabaseRecord | null> {
    const db = await this.client.serverDatabase.findUnique({ where: { id } });
    return db ? toDatabaseRecord(db) : null;
  }

  async deleteDatabase(id: string): Promise<void> {
    await this.client.serverDatabase.delete({ where: { id } });
  }

  async createProxyRoute(input: Omit<ProxyRouteRecord, 'id' | 'createdAt'>): Promise<ProxyRouteRecord> {
    try {
      return toProxyRouteRecord(await this.client.proxyRoute.create({ data: { id: randomUUID(), ...input } }));
    } catch (err) {
      // The unique (domain, entry port, protocol) index is the guard: two administrators
      // adding the same domain at once both pass any check made before this.
      if ((err as { code?: string }).code === 'P2002') throw new ProxyDomainTakenError(input.domain, input.entryPort);
      throw err;
    }
  }

  async listProxyRoutes(deploymentId?: string): Promise<ProxyRouteRecord[]> {
    const rows = await this.client.proxyRoute.findMany({
      where: deploymentId === undefined ? {} : { deploymentId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toProxyRouteRecord);
  }

  async updateProxyRoute(id: string, patch: { containerPort?: number; lanOnly?: boolean; entryPort?: number; protocol?: RouteProtocol }): Promise<ProxyRouteRecord | null> {
    let count: number;
    try {
      ({ count } = await this.client.proxyRoute.updateMany({ where: { id }, data: patch }));
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        const row = await this.client.proxyRoute.findUnique({ where: { id } });
        throw new ProxyDomainTakenError(row?.domain ?? 'that domain', patch.entryPort ?? row?.entryPort);
      }
      throw err;
    }
    if (!count) return null;
    const row = await this.client.proxyRoute.findUnique({ where: { id } });
    return row ? toProxyRouteRecord(row) : null;
  }

  async deleteProxyRoute(id: string): Promise<void> {
    await this.client.proxyRoute.deleteMany({ where: { id } });
  }

  async createNotificationChannel(input: Omit<NotificationChannelRecord, 'id' | 'lastDeliveryAt' | 'lastError' | 'createdAt'>): Promise<NotificationChannelRecord> {
    const row = await this.client.notificationChannel.create({ data: { ...input, id: randomUUID(), events: JSON.stringify(input.events) } });
    return toChannelRecord(row);
  }

  async listNotificationChannels(userIds: string[]): Promise<NotificationChannelRecord[]> {
    const rows = await this.client.notificationChannel.findMany({ where: { userId: { in: userIds } }, orderBy: { createdAt: 'asc' } });
    return rows.map(toChannelRecord);
  }

  async getNotificationChannel(id: string): Promise<NotificationChannelRecord | null> {
    const row = await this.client.notificationChannel.findUnique({ where: { id } });
    return row ? toChannelRecord(row) : null;
  }

  async updateNotificationChannel(
    id: string,
    patch: Partial<Pick<NotificationChannelRecord, 'events' | 'enabled' | 'lastDeliveryAt' | 'lastError'>>,
  ): Promise<NotificationChannelRecord | null> {
    const existing = await this.client.notificationChannel.findUnique({ where: { id } });
    if (!existing) return null;
    const row = await this.client.notificationChannel.update({
      where: { id },
      data: {
        ...(patch.events !== undefined ? { events: JSON.stringify(patch.events) } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.lastDeliveryAt !== undefined ? { lastDeliveryAt: patch.lastDeliveryAt ? new Date(patch.lastDeliveryAt) : null } : {}),
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      },
    });
    return toChannelRecord(row);
  }

  async deleteNotificationChannel(id: string): Promise<void> {
    await this.client.$transaction([
      this.client.notificationDelivery.deleteMany({ where: { channelId: id } }),
      this.client.notificationChannel.deleteMany({ where: { id } }),
    ]);
  }

  async enqueueDeliveries(rows: Array<{ channelId: string; event: string; payload: string }>): Promise<NotificationDeliveryRecord[]> {
    const created = await this.client.$transaction(rows.map((r) => this.client.notificationDelivery.create({ data: { ...r, id: randomUUID() } })));
    return created.map(toDeliveryRecord);
  }

  async listDueDeliveries(now: string, limit: number): Promise<NotificationDeliveryRecord[]> {
    const rows = await this.client.notificationDelivery.findMany({
      where: { status: 'pending', nextAttemptAt: { lte: new Date(now) } },
      orderBy: { nextAttemptAt: 'asc' },
      take: limit,
    });
    return rows.map(toDeliveryRecord);
  }

  async claimDelivery(id: string, attempts: number): Promise<boolean> {
    // A conditional update is atomic in the database: of two drains that read the
    // same row, exactly one changes it.
    const { count } = await this.client.notificationDelivery.updateMany({ where: { id, status: 'pending', attempts }, data: { attempts: attempts + 1 } });
    return count === 1;
  }

  async updateDelivery(id: string, patch: Partial<Pick<NotificationDeliveryRecord, 'status' | 'attempts' | 'nextAttemptAt' | 'lastError' | 'sentAt'>>): Promise<void> {
    await this.client.notificationDelivery.updateMany({
      where: { id },
      data: {
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
        ...(patch.nextAttemptAt !== undefined ? { nextAttemptAt: new Date(patch.nextAttemptAt) } : {}),
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
        ...(patch.sentAt !== undefined ? { sentAt: patch.sentAt ? new Date(patch.sentAt) : null } : {}),
      },
    });
  }

  async listDeliveries(channelId: string, limit: number): Promise<NotificationDeliveryRecord[]> {
    const rows = await this.client.notificationDelivery.findMany({ where: { channelId }, orderBy: { createdAt: 'desc' }, take: limit });
    return rows.map(toDeliveryRecord);
  }

  async listPortAllocations(filter: { nodeId?: string; deploymentId?: string }): Promise<PortAllocationRecord[]> {
    const rows = await this.client.portAllocation.findMany({
      where: { ...(filter.nodeId ? { nodeId: filter.nodeId } : {}), ...(filter.deploymentId ? { deploymentId: filter.deploymentId } : {}) },
      orderBy: { port: 'asc' },
    });
    return rows.map((a) => ({ ...a, createdAt: a.createdAt.toISOString() }));
  }

  async replacePortAllocations(deploymentId: string, nodeId: string | null, ports: number[]): Promise<PortAllocationRecord[]> {
    const current = await this.client.portAllocation.findMany({ where: { deploymentId } });
    const primary = current.find((a) => a.primary)?.port;
    const keepPrimary = primary !== undefined && ports.includes(primary) ? primary : ports[0];
    const rows = nodeId
      ? ports.map((port) => ({ id: randomUUID(), nodeId, port, deploymentId, primary: port === keepPrimary }))
      : [];
    try {
      // One transaction: the old set goes and the new set lands together, and the
      // unique (node, port) index refuses a port someone else holds.
      await this.client.$transaction([
        this.client.portAllocation.deleteMany({ where: { deploymentId } }),
        ...rows.map((data) => this.client.portAllocation.create({ data })),
      ]);
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002' && nodeId) {
        const held = await this.client.portAllocation.findMany({ where: { nodeId, port: { in: ports }, NOT: { deploymentId } } });
        throw new PortConflictError(held[0]?.port ?? ports[0], nodeId);
      }
      throw err;
    }
    return this.listPortAllocations({ deploymentId });
  }

  async setPrimaryPort(deploymentId: string, port: number): Promise<boolean> {
    const mine = await this.client.portAllocation.findMany({ where: { deploymentId } });
    if (!mine.some((a) => a.port === port)) return false;
    await this.client.$transaction([
      this.client.portAllocation.updateMany({ where: { deploymentId }, data: { primary: false } }),
      this.client.portAllocation.updateMany({ where: { deploymentId, port }, data: { primary: true } }),
    ]);
    return true;
  }

  async createBackup(input: CreateServerBackupInput): Promise<ServerBackupRecord> {
    const backup = await this.client.serverBackup.create({ data: { id: randomUUID(), ...input } });
    return toBackupRecord(backup);
  }

  async listBackups(deploymentId: string): Promise<ServerBackupRecord[]> {
    const rows = await this.client.serverBackup.findMany({ where: { deploymentId }, orderBy: { createdAt: 'desc' } });
    return rows.map(toBackupRecord);
  }

  async getBackup(id: string): Promise<ServerBackupRecord | null> {
    const b = await this.client.serverBackup.findUnique({ where: { id } });
    return b ? toBackupRecord(b) : null;
  }

  async deleteBackup(id: string): Promise<void> {
    await this.client.serverBackup.delete({ where: { id } });
  }

  async createSchedule(input: CreateServerScheduleInput): Promise<ServerScheduleRecord> {
    const s = await this.client.serverSchedule.create({ data: { id: randomUUID(), ...input } });
    return toScheduleRecord(s);
  }

  async listSchedules(deploymentId: string): Promise<ServerScheduleRecord[]> {
    const rows = await this.client.serverSchedule.findMany({ where: { deploymentId }, orderBy: { createdAt: 'asc' } });
    return rows.map(toScheduleRecord);
  }

  async listAllSchedules(): Promise<ServerScheduleRecord[]> {
    const rows = await this.client.serverSchedule.findMany();
    return rows.map(toScheduleRecord);
  }

  async getSchedule(id: string): Promise<ServerScheduleRecord | null> {
    const s = await this.client.serverSchedule.findUnique({ where: { id } });
    return s ? toScheduleRecord(s) : null;
  }

  async updateSchedule(id: string, patch: UpdateServerScheduleInput): Promise<ServerScheduleRecord | null> {
    const exists = await this.client.serverSchedule.findUnique({ where: { id } });
    if (!exists) return null;
    const s = await this.client.serverSchedule.update({
      where: { id },
      data: scheduleData(patch),
    });
    return toScheduleRecord(s);
  }

  async deleteSchedule(id: string): Promise<void> {
    await this.client.serverSchedule.delete({ where: { id } });
  }

  async createSubuser(input: CreateServerSubuserInput): Promise<ServerSubuserRecord> {
    // Upsert on the (deployment, email) unique key: re-inviting updates the role.
    const s = await this.client.serverSubuser.upsert({
      where: { deploymentId_email: { deploymentId: input.deploymentId, email: input.email } },
      create: {
        id: randomUUID(),
        deploymentId: input.deploymentId,
        email: input.email,
        role: input.role,
        userId: input.userId ?? null,
        status: input.status ?? 'pending',
      },
      // Re-inviting changes the role; it must not un-bind an accepted share, so
      // userId/status are only written when the caller supplies them.
      update: {
        role: input.role,
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      },
    });
    return toSubuserRecord(s);
  }

  async listSubusers(deploymentId: string): Promise<ServerSubuserRecord[]> {
    const rows = await this.client.serverSubuser.findMany({ where: { deploymentId }, orderBy: { createdAt: 'asc' } });
    return rows.map(toSubuserRecord);
  }

  async getSubuser(id: string): Promise<ServerSubuserRecord | null> {
    const s = await this.client.serverSubuser.findUnique({ where: { id } });
    return s ? toSubuserRecord(s) : null;
  }

  async getSubuserFor(deploymentId: string, email: string): Promise<ServerSubuserRecord | null> {
    const s = await this.client.serverSubuser.findUnique({ where: { deploymentId_email: { deploymentId, email } } });
    return s ? toSubuserRecord(s) : null;
  }

  async claimSubuserInvites(userId: string, email: string): Promise<number> {
    const { count } = await this.client.serverSubuser.updateMany({
      where: { email, status: { not: 'active' } },
      data: { userId, status: 'active' },
    });
    return count;
  }

  async updateSubuserRole(id: string, role: string): Promise<ServerSubuserRecord | null> {
    const exists = await this.client.serverSubuser.findUnique({ where: { id } });
    if (!exists) return null;
    const s = await this.client.serverSubuser.update({ where: { id }, data: { role } });
    return toSubuserRecord(s);
  }

  async deleteSubuser(id: string): Promise<void> {
    await this.client.serverSubuser.delete({ where: { id } });
  }

  async getDeployment(id: string): Promise<DeploymentDetail | null> {
    const d = await this.client.deployment.findUnique({
      where: { id },
      include: { serverConfig: true, events: { orderBy: { timestamp: 'asc' } } },
    });
    if (!d) return null;
    const config = toConfigRecord(d.serverConfig);
    return {
      ...toDeploymentRecord(d),
      name: config.name,
      dockerImage: config.dockerImage,
      userId: config.userId,
      teamId: config.teamId,
      type: config.type,
      ports: config.ports,
      env: config.env,
      resourceLimits: config.resourceLimits,
      autoRestart: config.autoRestart,
      persistPaths: config.persistPaths,
      secretEnvKeys: config.secretEnvKeys,
      stopTimeoutSec: config.stopTimeoutSec,
      backupRetention: config.backupRetention,
      registryCredentialId: config.registryCredentialId,
      run: config.run,
      groupId: config.groupId,
      serviceName: config.serviceName,
      startAfter: config.startAfter,
      events: d.events.map((e) => ({
        id: e.id,
        deploymentId: e.deploymentId,
        event: e.event,
        message: e.message,
        timestamp: e.timestamp.toISOString(),
      })),
    };
  }

  // ── Container groups ─────────────────────────────────────────────────────────

  async createGroup(input: { name: string; userId: string; nodeId: string }): Promise<ServerGroupRecord> {
    return toGroupRecord(await this.client.serverGroup.create({ data: { id: randomUUID(), ...input } }));
  }

  async getGroup(id: string): Promise<ServerGroupRecord | null> {
    const g = await this.client.serverGroup.findUnique({ where: { id } });
    return g ? toGroupRecord(g) : null;
  }

  async listGroups(): Promise<ServerGroupRecord[]> {
    return (await this.client.serverGroup.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).map(toGroupRecord);
  }

  async renameGroup(id: string, name: string): Promise<ServerGroupRecord | null> {
    if (!(await this.client.serverGroup.findUnique({ where: { id } }))) return null;
    return toGroupRecord(await this.client.serverGroup.update({ where: { id }, data: { name } }));
  }

  async setGroupEnv(id: string, env: Record<string, string>, secretEnvKeys: string[]): Promise<ServerGroupRecord | null> {
    if (!(await this.client.serverGroup.findUnique({ where: { id } }))) return null;
    return toGroupRecord(await this.client.serverGroup.update({ where: { id }, data: { env: JSON.stringify(env), secretEnvKeys: JSON.stringify(secretEnvKeys) } }));
  }

  async createGroupBackup(input: { groupId: string; createdBy: string }): Promise<GroupBackupRecord> {
    return toGroupBackupRecord(await this.client.groupBackup.create({ data: { id: randomUUID(), ...input } }));
  }

  async updateGroupBackup(id: string, patch: { status: GroupBackupRecord['status']; note?: string | null }): Promise<GroupBackupRecord | null> {
    if (!(await this.client.groupBackup.findUnique({ where: { id } }))) return null;
    return toGroupBackupRecord(await this.client.groupBackup.update({ where: { id }, data: { status: patch.status, ...(patch.note !== undefined ? { note: patch.note } : {}) } }));
  }

  async listGroupBackups(groupId: string): Promise<GroupBackupRecord[]> {
    return (await this.client.groupBackup.findMany({ where: { groupId }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] })).map(toGroupBackupRecord);
  }

  async getGroupBackup(id: string): Promise<GroupBackupRecord | null> {
    const b = await this.client.groupBackup.findUnique({ where: { id } });
    return b ? toGroupBackupRecord(b) : null;
  }

  async listGroupBackupParts(groupBackupId: string): Promise<ServerBackupRecord[]> {
    return (await this.client.serverBackup.findMany({ where: { groupBackupId }, orderBy: { createdAt: 'asc' } })).map(toBackupRecord);
  }

  async deleteGroupBackup(id: string): Promise<void> {
    await this.client.$transaction([
      this.client.serverBackup.updateMany({ where: { groupBackupId: id }, data: { groupBackupId: null } }),
      this.client.groupBackup.deleteMany({ where: { id } }),
    ]);
  }

  async createGroupSchedule(input: { groupId: string; name: string; cron: string; action: string; timezone?: string; enabled?: boolean }): Promise<GroupScheduleRecord> {
    return toGroupScheduleRecord(await this.client.groupSchedule.create({ data: { id: randomUUID(), ...input } }));
  }

  async listGroupSchedules(groupId: string): Promise<GroupScheduleRecord[]> {
    return (await this.client.groupSchedule.findMany({ where: { groupId }, orderBy: { createdAt: 'asc' } })).map(toGroupScheduleRecord);
  }

  async listAllGroupSchedules(): Promise<GroupScheduleRecord[]> {
    return (await this.client.groupSchedule.findMany()).map(toGroupScheduleRecord);
  }

  async getGroupSchedule(id: string): Promise<GroupScheduleRecord | null> {
    const s = await this.client.groupSchedule.findUnique({ where: { id } });
    return s ? toGroupScheduleRecord(s) : null;
  }

  async updateGroupSchedule(id: string, patch: ScheduleUpdate): Promise<GroupScheduleRecord | null> {
    if (!(await this.client.groupSchedule.findUnique({ where: { id } }))) return null;
    return toGroupScheduleRecord(await this.client.groupSchedule.update({ where: { id }, data: scheduleData(patch) }));
  }

  async deleteGroupSchedule(id: string): Promise<void> {
    await this.client.groupSchedule.deleteMany({ where: { id } });
  }

  async deleteGroup(id: string): Promise<void> {
    // One transaction: a member left with a group id but no group would read as
    // ungrouped while still holding the hostname in its row. What is left of its
    // backups becomes the servers' own; its schedules go with it.
    const backups = (await this.client.groupBackup.findMany({ where: { groupId: id }, select: { id: true } })).map((b) => b.id);
    await this.client.$transaction([
      this.client.serverConfig.updateMany({ where: { groupId: id }, data: { groupId: null, serviceName: null, startAfter: '[]' } }),
      this.client.serverBackup.updateMany({ where: { groupBackupId: { in: backups } }, data: { groupBackupId: null } }),
      this.client.groupBackup.deleteMany({ where: { groupId: id } }),
      this.client.groupSchedule.deleteMany({ where: { groupId: id } }),
      this.client.serverGroup.deleteMany({ where: { id } }),
    ]);
  }
}
