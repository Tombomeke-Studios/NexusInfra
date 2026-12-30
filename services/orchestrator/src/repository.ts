import { randomUUID } from 'crypto';
import { PortConflictError } from './portPool.js';
import { ProxyDomainTakenError, ServiceNameTakenError, type ProxyRouteRecord, type RouteProtocol, type GroupBackupRecord, type GroupScheduleRecord, type ServerGroupRecord } from './types.js';
import type { NotificationChannelRecord, NotificationDeliveryRecord, PortAllocationRecord,
  CreateServerBackupInput,
  CreateServerConfigInput,
  CreateServerDatabaseInput,
  CreateServerScheduleInput,
  CreateServerSubuserInput,
  CreateUserInput,
  DeploymentDetail,
  DeploymentEventRecord,
  DeploymentRecord,
  DeploymentStatusPatch,
  DeploymentView,
  NodeRecord,
  RegisterNodeInput,
  SessionRecord,
  ApiTokenRecord,
  CredentialRecord,
  CreateCredentialInput,
  UpdateCredentialInput,
  CreateApiTokenInput,
  CreateRememberedDeviceInput,
  RememberedDeviceRecord,
  CreateSessionInput,
  TransferOwnershipInput,
  UpdateServerConfigInput,
  Repository,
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
import { PLATFORM_ROLE_PERMISSIONS } from './platform.js';

/**
 * In-memory Repository implementation.
 *
 * Used by unit tests (no database needed) and as a DB-less fallback for local
 * development. Behaviour must match PrismaRepository (db.ts) — the shared
 * contract test exercises this implementation.
 */
export class InMemoryRepository implements Repository {
  private users = new Map<string, UserRecord>();
  private teams = new Map<string, TeamRecord>();
  private teamMembers = new Map<string, TeamMemberRecord>();
  private nodes = new Map<string, NodeRecord>();
  private nodeSamples = new Map<string, NodeSampleRecord>();
  private serverSamples = new Map<string, ServerSampleRecord>();
  private portAllocations = new Map<string, PortAllocationRecord>();
  private channels = new Map<string, NotificationChannelRecord>();
  private deliveries = new Map<string, NotificationDeliveryRecord>();
  private configs = new Map<string, ServerConfigRecord>();
  private groups = new Map<string, ServerGroupRecord>();
  private groupBackups = new Map<string, GroupBackupRecord>();
  private groupSchedules = new Map<string, GroupScheduleRecord>();
  private deployments = new Map<string, DeploymentRecord>();
  private events: DeploymentEventRecord[] = [];
  private databases = new Map<string, ServerDatabaseRecord>();
  private proxyRoutes = new Map<string, ProxyRouteRecord>();
  private backups = new Map<string, ServerBackupRecord>();
  private schedules = new Map<string, ServerScheduleRecord>();
  private subusers = new Map<string, ServerSubuserRecord>();
  // The built-ins, as their migration seeds them.
  private platformRoles = new Map<string, PlatformRoleRecord>(
    (['owner', 'admin', 'observer', 'user'] as const).map((slug) => [
      slug,
      { slug, name: slug[0].toUpperCase() + slug.slice(1), permissions: [...PLATFORM_ROLE_PERMISSIONS[slug]], createdAt: new Date(0).toISOString(), isDefault: false },
    ])
  );
  // The role new accounts get, seeded as its migration does.
  private defaultPlatformRole = 'user';

  // ── Accounts (#174) ─────────────────────────────────────────────────────────
  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const user: UserRecord = { ...input, emailVerifiedAt: input.emailVerifiedAt ?? null, createdAt: new Date().toISOString() };
    this.users.set(user.id, user);
    return user;
  }

  async getUser(id: string): Promise<UserRecord | null> {
    return this.users.get(id) ?? null;
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    return [...this.users.values()].find((u) => u.email === email) ?? null;
  }

  async listUsers(): Promise<UserRecord[]> {
    return [...this.users.values()];
  }

  async countUsers(): Promise<number> {
    return this.users.size;
  }

  async setUserPassword(id: string, passwordHash: string): Promise<UserRecord | null> {
    const user = this.users.get(id);
    if (!user) return null;
    const updated = { ...user, passwordHash };
    this.users.set(id, updated);
    return updated;
  }

  async updateUser(id: string, patch: UpdateUserInput): Promise<UserRecord | null> {
    const user = this.users.get(id);
    if (!user) return null;
    const updated = { ...user };
    if (patch.platformRole !== undefined) updated.platformRole = patch.platformRole;
    if (patch.displayName !== undefined) updated.displayName = patch.displayName;
    if (patch.email !== undefined) updated.email = patch.email;
    if (patch.disabledAt !== undefined) updated.disabledAt = patch.disabledAt;
    if (patch.groupOrder !== undefined) updated.groupOrder = patch.groupOrder ? [...patch.groupOrder] : null;
    this.users.set(id, updated);
    return updated;
  }

  async changeUserEmail(id: string, email: string): Promise<UserRecord | null> {
    const user = this.users.get(id);
    if (!user) return null;
    const updated = { ...user, email, emailVerifiedAt: new Date().toISOString() };
    this.users.set(id, updated);
    const shared = new Set([...this.subusers.values()].filter((s) => s.userId === id).map((s) => s.deploymentId));
    for (const [sid, s] of this.subusers) {
      if (s.email === email && s.userId !== id && shared.has(s.deploymentId)) this.subusers.delete(sid);
    }
    for (const [sid, s] of this.subusers) {
      if (s.userId === id) this.subusers.set(sid, { ...s, email });
    }
    await this.claimSubuserInvites(id, email);
    for (const [cid, c] of this.channels) {
      if (c.userId === id && c.kind === 'email') this.channels.set(cid, { ...c, target: email });
    }
    return updated;
  }

  async accountHoldings(userId: string): Promise<{ serverIds: string[]; teamIds: string[] }> {
    const configs = new Set([...this.configs.values()].filter((c) => c.userId === userId).map((c) => c.id));
    return {
      serverIds: [...this.deployments.values()].filter((d) => configs.has(d.serverConfigId)).map((d) => d.id),
      teamIds: [...this.teams.values()].filter((t) => t.ownerId === userId).map((t) => t.id),
    };
  }

  async deleteUser(id: string, heirId: string | null): Promise<{ serverIds: string[]; teamIds: string[] } | null> {
    if (!this.users.has(id)) return null;
    const held = await this.accountHoldings(id);
    if ((held.serverIds.length || held.teamIds.length) && !heirId) throw new Error('an account that owns servers or teams needs an heir');
    if (heirId) {
      for (const [cid, c] of this.configs) if (c.userId === id) this.configs.set(cid, { ...c, userId: heirId });
      const moved = new Set(held.serverIds);
      for (const [sid, s] of this.subusers) if (s.userId === heirId && moved.has(s.deploymentId)) this.subusers.delete(sid);
      const teams = new Set(held.teamIds);
      for (const [tid, t] of this.teams) if (teams.has(tid)) this.teams.set(tid, { ...t, ownerId: heirId });
      for (const [mid, m] of this.teamMembers) if (m.userId === heirId && teams.has(m.teamId)) this.teamMembers.delete(mid);
    }
    for (const [sid, s] of this.subusers) if (s.userId === id) this.subusers.delete(sid);
    for (const [mid, m] of this.teamMembers) if (m.userId === id) this.teamMembers.delete(mid);
    for (const [k, v] of this.sessions) if (v.userId === id) this.sessions.delete(k);
    for (const [k, v] of this.apiTokens) if (v.userId === id) this.apiTokens.delete(k);
    for (const [k, v] of this.recoveryCodes) if (v.userId === id) this.recoveryCodes.delete(k);
    for (const [k, v] of this.rememberedDevices) if (v.userId === id) this.rememberedDevices.delete(k);
    for (const [k, v] of this.passwordResets) if (v.userId === id) this.passwordResets.delete(k);
    for (const [k, v] of this.emailVerifications) if (v.userId === id) this.emailVerifications.delete(k);
    const channels = new Set([...this.channels.values()].filter((c) => c.userId === id).map((c) => c.id));
    for (const [k, d] of this.deliveries) if (channels.has(d.channelId)) this.deliveries.delete(k);
    for (const c of channels) this.channels.delete(c);
    this.users.delete(id);
    return held;
  }

  async restrictUserWebhooks(userId: string): Promise<void> {
    for (const [cid, c] of this.channels) {
      if (c.userId === userId) this.channels.set(cid, { ...c, allowPrivate: false });
    }
  }

  // ── Platform roles ──────────────────────────────────────────────────────────
  private copyRole(r: PlatformRoleRecord): PlatformRoleRecord {
    return { ...r, permissions: [...r.permissions], isDefault: r.slug === this.defaultPlatformRole };
  }

  async listPlatformRoles(): Promise<PlatformRoleRecord[]> {
    return [...this.platformRoles.values()].map((r) => this.copyRole(r));
  }

  async createPlatformRole(input: { slug: string; name: string; permissions: string[] }): Promise<PlatformRoleRecord> {
    if (this.platformRoles.has(input.slug)) throw new Error(`a role ${input.slug} exists`);
    const role: PlatformRoleRecord = { ...input, permissions: [...input.permissions], createdAt: new Date().toISOString(), isDefault: false };
    this.platformRoles.set(role.slug, role);
    return this.copyRole(role);
  }

  async setDefaultPlatformRole(slug: string): Promise<boolean> {
    if (!this.platformRoles.has(slug)) return false;
    this.defaultPlatformRole = slug;
    return true;
  }

  async updatePlatformRole(slug: string, patch: { name?: string; permissions?: string[] }): Promise<PlatformRoleRecord | null> {
    const role = this.platformRoles.get(slug);
    if (!role) return null;
    const updated = { ...role, ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.permissions ? { permissions: [...patch.permissions] } : {}) };
    this.platformRoles.set(slug, updated);
    return this.copyRole(updated);
  }

  async deletePlatformRole(slug: string, replacement: string): Promise<{ accountIds: string[] } | null | 'is-default'> {
    if (!this.platformRoles.has(slug)) return null;
    if (slug === this.defaultPlatformRole) return 'is-default';
    const accountIds: string[] = [];
    for (const [id, u] of this.users) {
      if (u.platformRole !== slug) continue;
      this.users.set(id, { ...u, platformRole: replacement });
      accountIds.push(id);
    }
    this.platformRoles.delete(slug);
    return { accountIds };
  }

  // ── Teams (#177) ────────────────────────────────────────────────────────────
  async createTeam(input: { id: string; name: string; ownerId: string }): Promise<TeamRecord> {
    const team: TeamRecord = { ...input, createdAt: new Date().toISOString() };
    this.teams.set(team.id, team);
    return team;
  }

  async getTeam(id: string): Promise<TeamRecord | null> {
    return this.teams.get(id) ?? null;
  }

  async listTeamsForUser(userId: string): Promise<TeamRecord[]> {
    const memberOf = new Set([...this.teamMembers.values()].filter((m) => m.userId === userId).map((m) => m.teamId));
    return [...this.teams.values()].filter((t) => t.ownerId === userId || memberOf.has(t.id));
  }

  async renameTeam(id: string, name: string): Promise<TeamRecord | null> {
    const team = this.teams.get(id);
    if (!team) return null;
    const renamed = { ...team, name };
    this.teams.set(id, renamed);
    return renamed;
  }

  async listTeamServers(teamId: string): Promise<TeamServerView[]> {
    return (await this.listDeployments())
      .filter((d) => d.teamId === teamId)
      .map((d) => ({ id: d.id, name: d.name, status: d.status, ownerId: d.userId }));
  }

  async deleteTeam(id: string): Promise<void> {
    for (const [key, m] of this.teamMembers) if (m.teamId === id) this.teamMembers.delete(key);
    // Detach the team's servers so they stay reachable by their owner.
    for (const [key, c] of this.configs) if (c.teamId === id) this.configs.set(key, { ...c, teamId: null });
    this.teams.delete(id);
  }

  async addTeamMember(input: { teamId: string; userId: string; role: string }): Promise<TeamMemberRecord> {
    const existing = [...this.teamMembers.values()].find((m) => m.teamId === input.teamId && m.userId === input.userId);
    const member: TeamMemberRecord = {
      id: existing?.id ?? randomUUID(),
      ...input,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.teamMembers.set(member.id, member);
    return member;
  }

  async listTeamMembers(teamId: string): Promise<TeamMemberView[]> {
    return [...this.teamMembers.values()]
      .filter((m) => m.teamId === teamId)
      .map((m) => {
        const user = this.users.get(m.userId);
        return { ...m, email: user?.email ?? '', displayName: user?.displayName ?? m.userId };
      });
  }

  async getTeamMember(teamId: string, userId: string): Promise<TeamMemberRecord | null> {
    return [...this.teamMembers.values()].find((m) => m.teamId === teamId && m.userId === userId) ?? null;
  }

  async removeTeamMember(teamId: string, userId: string): Promise<void> {
    for (const [key, m] of this.teamMembers) if (m.teamId === teamId && m.userId === userId) this.teamMembers.delete(key);
  }

  async setServerTeam(serverConfigId: string, teamId: string | null): Promise<void> {
    const config = this.configs.get(serverConfigId);
    if (config) this.configs.set(serverConfigId, { ...config, teamId });
  }

  async upsertNode(input: UpsertNodeInput): Promise<NodeRecord> {
    const existing = this.nodes.get(input.id);
    const node: NodeRecord = {
      id: input.id,
      name: input.name ?? existing?.name ?? input.id,
      location: input.location !== undefined ? input.location : (existing?.location ?? null),
      ipAddress: input.ipAddress ?? existing?.ipAddress ?? null,
      agentUrl: input.agentUrl ?? existing?.agentUrl ?? null,
      lastHeartbeat: input.lastHeartbeat,
      cpuPercent: input.cpuPercent ?? existing?.cpuPercent ?? null,
      cpuCores: input.cpuCores ?? existing?.cpuCores ?? null,
      ramUsedMb: input.ramUsedMb ?? existing?.ramUsedMb ?? null,
      ramTotalMb: input.ramTotalMb ?? existing?.ramTotalMb ?? null,
      diskUsedGb: input.diskUsedGb ?? existing?.diskUsedGb ?? null,
      diskTotalGb: input.diskTotalGb ?? existing?.diskTotalGb ?? null,
      // Maintenance is an administrator's decision; a liveness beat never touches
      // it, or the node would silently re-enter the pool a second later (#258).
      maintenance: existing?.maintenance ?? false,
      // An administrator's setting, like maintenance: a heartbeat never touches it.
      portRangeStart: existing?.portRangeStart ?? null,
      portRangeEnd: existing?.portRangeEnd ?? null,
      connection: input.connection ?? existing?.connection ?? 'direct',
      proxyRole: existing?.proxyRole ?? 'off',
      proxyAddress: existing?.proxyAddress ?? null,
      proxyLanRanges: existing?.proxyLanRanges ?? null,
    };
    this.nodes.set(node.id, node);
    return node;
  }

  async listNodes(): Promise<NodeRecord[]> {
    return Array.from(this.nodes.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  // ── Sessions (#227) ────────────────────────────────────────────────────────
  private sessions = new Map<string, SessionRecord>();
  private passwordResets = new Map<string, { userId: string; expiresAt: string; usedAt: string | null }>();

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const at = new Date().toISOString();
    const session: SessionRecord = {
      id: randomUUID(),
      userId: input.userId,
      createdAt: at,
      lastSeenAt: at,
      userAgent: input.userAgent ?? null,
      ipAddress: input.ipAddress ?? null,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  async getSession(id: string): Promise<SessionRecord | null> {
    return this.sessions.get(id) ?? null;
  }

  async listSessions(userId: string): Promise<SessionRecord[]> {
    return Array.from(this.sessions.values())
      .filter((s) => s.userId === userId)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  async deleteSession(id: string): Promise<void> {
    this.sessions.delete(id);
  }

  async deleteSessionsForUser(userId: string, exceptId?: string): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (session.userId === userId && id !== exceptId) this.sessions.delete(id);
    }
  }

  async createPasswordReset(input: { userId: string; tokenHash: string; expiresAt: string }): Promise<void> {
    for (const [hash, reset] of this.passwordResets) {
      if (reset.userId === input.userId && !reset.usedAt) this.passwordResets.delete(hash);
    }
    this.passwordResets.set(input.tokenHash, { userId: input.userId, expiresAt: input.expiresAt, usedAt: null });
  }

  async consumePasswordReset(tokenHash: string, now: string): Promise<string | null> {
    const reset = this.passwordResets.get(tokenHash);
    if (!reset || reset.usedAt || reset.expiresAt <= now) return null;
    reset.usedAt = now;
    return reset.userId;
  }

  private emailVerifications = new Map<string, { userId: string; expiresAt: string; usedAt: string | null }>();

  async createEmailVerification(input: { userId: string; tokenHash: string; expiresAt: string }): Promise<void> {
    for (const [hash, link] of this.emailVerifications) {
      if (link.userId === input.userId && !link.usedAt) this.emailVerifications.delete(hash);
    }
    this.emailVerifications.set(input.tokenHash, { userId: input.userId, expiresAt: input.expiresAt, usedAt: null });
  }

  async consumeEmailVerification(tokenHash: string, now: string): Promise<string | null> {
    const link = this.emailVerifications.get(tokenHash);
    if (!link || link.usedAt || link.expiresAt <= now) return null;
    link.usedAt = now;
    return link.userId;
  }

  async setUserEmailVerified(id: string, at: string): Promise<void> {
    const user = this.users.get(id);
    if (user && !user.emailVerifiedAt) this.users.set(id, { ...user, emailVerifiedAt: at });
  }

  async touchSession(id: string, at: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) this.sessions.set(id, { ...session, lastSeenAt: at });
  }

  // ── Remembered devices ─────────────────────────────────────────────────────
  private rememberedDevices = new Map<string, RememberedDeviceRecord>();

  async createRememberedDevice(input: CreateRememberedDeviceInput): Promise<RememberedDeviceRecord> {
    const device: RememberedDeviceRecord = {
      id: randomUUID(),
      userId: input.userId,
      secretHash: input.secretHash,
      label: input.label ?? null,
      createdAt: new Date().toISOString(),
      expiresAt: input.expiresAt,
      lastUsedAt: null,
    };
    this.rememberedDevices.set(device.id, device);
    return device;
  }

  async getRememberedDeviceByHash(secretHash: string): Promise<RememberedDeviceRecord | null> {
    return [...this.rememberedDevices.values()].find((d) => d.secretHash === secretHash) ?? null;
  }

  async listRememberedDevices(userId: string): Promise<RememberedDeviceRecord[]> {
    return [...this.rememberedDevices.values()]
      .filter((d) => d.userId === userId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async getRememberedDevice(id: string): Promise<RememberedDeviceRecord | null> {
    return this.rememberedDevices.get(id) ?? null;
  }

  async deleteRememberedDevice(id: string): Promise<void> {
    this.rememberedDevices.delete(id);
  }

  async deleteRememberedDevicesForUser(userId: string): Promise<void> {
    for (const [id, d] of this.rememberedDevices) if (d.userId === userId) this.rememberedDevices.delete(id);
  }

  async touchRememberedDevice(id: string, at: string): Promise<void> {
    const device = this.rememberedDevices.get(id);
    if (device) this.rememberedDevices.set(id, { ...device, lastUsedAt: at });
  }

  // ── API tokens (#228) ──────────────────────────────────────────────────────
  private apiTokens = new Map<string, ApiTokenRecord>();

  async createApiToken(input: CreateApiTokenInput): Promise<ApiTokenRecord> {
    const token: ApiTokenRecord = {
      id: randomUUID(),
      userId: input.userId,
      name: input.name,
      tokenHash: input.tokenHash,
      scopes: input.scopes,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      expiresAt: input.expiresAt ?? null,
    };
    this.apiTokens.set(token.id, token);
    return token;
  }

  async getApiTokenByHash(tokenHash: string): Promise<ApiTokenRecord | null> {
    return [...this.apiTokens.values()].find((t) => t.tokenHash === tokenHash) ?? null;
  }

  async listApiTokens(userId: string): Promise<ApiTokenRecord[]> {
    return [...this.apiTokens.values()]
      .filter((t) => t.userId === userId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async getApiToken(id: string): Promise<ApiTokenRecord | null> {
    return this.apiTokens.get(id) ?? null;
  }

  async deleteApiToken(id: string): Promise<void> {
    this.apiTokens.delete(id);
  }

  async touchApiToken(id: string, at: string): Promise<void> {
    const token = this.apiTokens.get(id);
    if (token) this.apiTokens.set(id, { ...token, lastUsedAt: at });
  }

  // ── Stored logins (credentials.ts) ────────────────────────────────────────
  private credentials = new Map<string, CredentialRecord>();

  async createCredential(input: CreateCredentialInput): Promise<CredentialRecord> {
    const now = new Date().toISOString();
    const row: CredentialRecord = {
      ...input,
      kinds: [...input.kinds],
      updatedBy: null,
      createdAt: now,
      updatedAt: now,
      lastTestedAt: null,
      lastTestResult: null,
      lastTestMessage: null,
      lastUsedAt: null,
    };
    this.credentials.set(row.id, row);
    return { ...row };
  }

  async listCredentials(): Promise<CredentialRecord[]> {
    return [...this.credentials.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((c) => ({ ...c }));
  }

  async getCredential(id: string): Promise<CredentialRecord | null> {
    const row = this.credentials.get(id);
    return row ? { ...row } : null;
  }

  async updateCredential(id: string, patch: UpdateCredentialInput): Promise<CredentialRecord | null> {
    const row = this.credentials.get(id);
    if (!row) return null;
    const { lastTest, ...fields } = patch;
    const changed = Object.values(fields).some((v) => v !== undefined);
    const next: CredentialRecord = {
      ...row,
      ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)),
      ...(changed ? { updatedAt: new Date().toISOString() } : {}),
      ...(lastTest ? { lastTestedAt: lastTest.at, lastTestResult: lastTest.result, lastTestMessage: lastTest.message } : {}),
    };
    this.credentials.set(id, next);
    return { ...next };
  }

  async deleteCredential(id: string): Promise<string[]> {
    const detached = await this.listServersUsingCredential(id);
    for (const config of this.configs.values()) if (config.registryCredentialId === id) this.configs.set(config.id, { ...config, registryCredentialId: null });
    this.credentials.delete(id);
    return detached.map((s) => s.deploymentId);
  }

  async listServersUsingCredential(id: string): Promise<{ deploymentId: string; name: string }[]> {
    return [...this.deployments.values()]
      .map((d) => ({ d, config: this.configs.get(d.serverConfigId) }))
      .filter(({ config }) => config?.registryCredentialId === id)
      .map(({ d, config }) => ({ deploymentId: d.id, name: config!.name }));
  }

  async touchCredential(id: string, at: string): Promise<void> {
    const row = this.credentials.get(id);
    if (row) this.credentials.set(id, { ...row, lastUsedAt: at });
  }

  // ── Two-factor (#229) ──────────────────────────────────────────────────────
  private recoveryCodes = new Map<string, { userId: string; codeHash: string }>();

  async setUserTotp(id: string, totp: { secret: string | null; enabledAt: string | null }): Promise<UserRecord | null> {
    const user = this.users.get(id);
    if (!user) return null;
    const updated = { ...user, totpSecret: totp.secret, totpEnabledAt: totp.enabledAt };
    this.users.set(id, updated);
    return updated;
  }

  async replaceRecoveryCodes(userId: string, codeHashes: string[]): Promise<void> {
    for (const [key, code] of this.recoveryCodes) if (code.userId === userId) this.recoveryCodes.delete(key);
    for (const codeHash of codeHashes) this.recoveryCodes.set(randomUUID(), { userId, codeHash });
  }

  async consumeRecoveryCode(userId: string, codeHash: string): Promise<boolean> {
    for (const [key, code] of this.recoveryCodes) {
      if (code.userId === userId && code.codeHash === codeHash) {
        this.recoveryCodes.delete(key);
        return true;
      }
    }
    return false;
  }

  async countRecoveryCodes(userId: string): Promise<number> {
    return [...this.recoveryCodes.values()].filter((c) => c.userId === userId).length;
  }

  async registerNode(input: RegisterNodeInput): Promise<NodeRecord> {
    const existing = this.nodes.get(input.id);
    const node: NodeRecord = existing
      ? {
          ...existing,
          name: input.name ?? existing.name,
          location: input.location !== undefined ? input.location : existing.location,
          agentUrl: input.agentUrl !== undefined ? input.agentUrl : existing.agentUrl,
          maintenance: input.maintenance !== undefined ? input.maintenance : existing.maintenance,
          connection: input.connection ?? existing.connection,
          proxyRole: input.proxyRole ?? existing.proxyRole,
          proxyAddress: input.proxyAddress !== undefined ? input.proxyAddress : existing.proxyAddress,
          proxyLanRanges: input.proxyLanRanges !== undefined ? input.proxyLanRanges : existing.proxyLanRanges,
          ...(input.portRange !== undefined
            ? { portRangeStart: input.portRange?.start ?? null, portRangeEnd: input.portRange?.end ?? null }
            : {}),
        }
      : {
          id: input.id,
          name: input.name ?? input.id,
          location: input.location ?? null,
          ipAddress: null,
          agentUrl: input.agentUrl ?? null,
          // Registered-but-unseen → epoch so it reads offline until its agent beats.
          lastHeartbeat: new Date(0).toISOString(),
          cpuPercent: null,
          cpuCores: null,
          ramUsedMb: null,
          ramTotalMb: null,
          diskUsedGb: null,
          diskTotalGb: null,
          maintenance: input.maintenance ?? false,
          portRangeStart: input.portRange?.start ?? null,
          portRangeEnd: input.portRange?.end ?? null,
          connection: input.connection ?? 'direct',
          proxyRole: input.proxyRole ?? 'off',
          proxyAddress: input.proxyAddress ?? null,
          proxyLanRanges: input.proxyLanRanges ?? null,
        };
    this.nodes.set(node.id, node);
    return node;
  }

  async addNodeSamples(rows: NodeSampleRecord[]): Promise<void> {
    for (const r of rows) this.nodeSamples.set(`${r.nodeId}|${r.at}`, { ...r });
  }

  async addServerSamples(rows: ServerSampleRecord[]): Promise<void> {
    for (const r of rows) this.serverSamples.set(`${r.deploymentId}|${r.at}`, { ...r });
  }

  async listNodeSamples(nodeId: string, since: string): Promise<NodeSampleRecord[]> {
    const from = Date.parse(since);
    return [...this.nodeSamples.values()].filter((r) => r.nodeId === nodeId && Date.parse(r.at) >= from).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  async listServerSamples(deploymentId: string, since: string): Promise<ServerSampleRecord[]> {
    const from = Date.parse(since);
    return [...this.serverSamples.values()].filter((r) => r.deploymentId === deploymentId && Date.parse(r.at) >= from).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  async deleteSamplesBefore(cutoff: string): Promise<number> {
    const before = Date.parse(cutoff);
    let gone = 0;
    for (const map of [this.nodeSamples, this.serverSamples] as Map<string, { at: string }>[]) {
      for (const [key, r] of map) if (Date.parse(r.at) < before) {
        map.delete(key);
        gone += 1;
      }
    }
    return gone;
  }

  async deleteNode(id: string): Promise<void> {
    for (const [key, r] of this.nodeSamples) if (r.nodeId === id) this.nodeSamples.delete(key);
    // Detach the node from any deployments so the record can be removed cleanly.
    for (const [depId, d] of this.deployments) {
      if (d.nodeId === id) this.deployments.set(depId, { ...d, nodeId: null });
    }
    // Ports on a machine that is gone are held by nothing (#233).
    for (const [key, a] of this.portAllocations) if (a.nodeId === id) this.portAllocations.delete(key);
    this.nodes.delete(id);
    this.linkTokenHashes.delete(id);
    this.agentTokensSealed.delete(id);
    this.agentCas.delete(id);
  }

  private linkTokenHashes = new Map<string, string>();

  async setNodeLinkTokenHash(id: string, hash: string): Promise<void> {
    if (this.nodes.has(id)) this.linkTokenHashes.set(id, hash);
  }

  async getNodeLinkTokenHash(id: string): Promise<string | null> {
    return this.linkTokenHashes.get(id) ?? null;
  }

  private agentTokensSealed = new Map<string, string>();

  async setNodeAgentToken(id: string, sealed: string | null): Promise<void> {
    if (sealed === null) this.agentTokensSealed.delete(id);
    else if (this.nodes.has(id)) this.agentTokensSealed.set(id, sealed);
  }

  async listNodeAgentTokens(): Promise<{ id: string; sealed: string }[]> {
    return [...this.agentTokensSealed].map(([id, sealed]) => ({ id, sealed }));
  }

  private agentCas = new Map<string, string>();

  async setNodeAgentCa(id: string, pem: string | null): Promise<void> {
    if (pem === null) this.agentCas.delete(id);
    else if (this.nodes.has(id)) this.agentCas.set(id, pem);
  }

  async listNodeAgentCas(): Promise<{ id: string; pem: string }[]> {
    return [...this.agentCas].map(([id, pem]) => ({ id, pem }));
  }

  async createServerConfig(input: CreateServerConfigInput): Promise<ServerConfigRecord> {
    const config: ServerConfigRecord = {
      id: randomUUID(),
      userId: input.userId,
      teamId: input.teamId ?? null,
      name: input.name,
      dockerImage: input.dockerImage,
      ports: input.ports ?? {},
      env: input.env ?? {},
      resourceLimits: input.resourceLimits ?? {},
      autoRestart: input.autoRestart ?? false,
      dataPath: input.dataPath ?? null,
      persistPaths: input.persistPaths ?? [],
      secretEnvKeys: input.secretEnvKeys ?? [],
      stopTimeoutSec: input.stopTimeoutSec ?? null,
      backupRetention: {},
      registryCredentialId: input.registryCredentialId ?? null,
      type: input.type ?? 'generic',
      createdAt: new Date().toISOString(),
      run: input.run ?? {},
      groupId: input.groupId ?? null,
      serviceName: input.groupId ? input.serviceName ?? null : null,
      startAfter: input.groupId ? input.startAfter ?? [] : [],
    };
    this.assertServiceNameFree(config.groupId, config.serviceName, config.id);
    this.configs.set(config.id, config);
    return config;
  }

  async createDeployment(serverConfigId: string, nodeId: string | null): Promise<DeploymentRecord> {
    const deployment: DeploymentRecord = {
      id: randomUUID(),
      serverConfigId,
      nodeId,
      containerId: null,
      status: 'pending',
      startedAt: null,
      stoppedAt: null,
      createdAt: new Date().toISOString(),
      suspendedAt: null,
      suspendedReason: null,
      health: null,
    };
    this.deployments.set(deployment.id, deployment);
    return deployment;
  }

  async updateDeploymentStatus(id: string, patch: DeploymentStatusPatch): Promise<DeploymentRecord | null> {
    const current = this.deployments.get(id);
    if (!current) return null;
    const updated: DeploymentRecord = {
      ...current,
      status: patch.status ?? current.status,
      nodeId: patch.nodeId !== undefined ? patch.nodeId : current.nodeId,
      containerId: patch.containerId !== undefined ? patch.containerId : current.containerId,
      startedAt: patch.startedAt !== undefined ? patch.startedAt : current.startedAt,
      stoppedAt: patch.stoppedAt !== undefined ? patch.stoppedAt : current.stoppedAt,
      suspendedAt: patch.suspendedAt !== undefined ? patch.suspendedAt : current.suspendedAt,
      suspendedReason: patch.suspendedReason !== undefined ? patch.suspendedReason : current.suspendedReason,
      health: patch.health !== undefined ? patch.health : current.health,
    };
    this.deployments.set(id, updated);
    return updated;
  }

  async appendDeploymentEvent(deploymentId: string, event: string, message: string): Promise<void> {
    this.events.push({
      id: randomUUID(),
      deploymentId,
      event,
      message,
      timestamp: new Date().toISOString(),
    });
  }

  async listDeployments(): Promise<DeploymentView[]> {
    return Array.from(this.deployments.values())
      .map((d) => this.toView(d))
      .filter((v): v is DeploymentView => v !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listDeploymentsForUser(user: { id: string; email: string }): Promise<DeploymentView[]> {
    // Only active shares — a pending invitation grants nothing yet (#176).
    const sharedWith = new Set(
      [...this.subusers.values()].filter((s) => s.userId === user.id && s.status === 'active').map((s) => s.deploymentId)
    );
    // Plus everything shared with a team they belong to (#177).
    const myTeams = new Set([...this.teamMembers.values()].filter((m) => m.userId === user.id).map((m) => m.teamId));
    // …and of teams they own, which holds no membership row for them.
    for (const t of this.teams.values()) if (t.ownerId === user.id) myTeams.add(t.id);
    return (await this.listDeployments()).filter(
      (d) => d.userId === user.id || sharedWith.has(d.id) || (d.teamId !== null && myTeams.has(d.teamId))
    );
  }

  async getDeployment(id: string): Promise<DeploymentDetail | null> {
    const deployment = this.deployments.get(id);
    if (!deployment) return null;
    const view = this.toView(deployment);
    const config = this.configs.get(deployment.serverConfigId);
    if (!view || !config) return null;
    const events = this.events
      .filter((e) => e.deploymentId === id)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return {
      ...view,
      events,
      ports: config.ports,
      env: config.env,
      resourceLimits: config.resourceLimits,
      autoRestart: config.autoRestart,
      persistPaths: config.persistPaths ?? [],
      secretEnvKeys: config.secretEnvKeys ?? [],
      stopTimeoutSec: config.stopTimeoutSec ?? null,
      backupRetention: config.backupRetention ?? {},
      registryCredentialId: config.registryCredentialId ?? null,
      run: config.run ?? {},
      startAfter: config.startAfter ?? [],
    };
  }

  async deleteDeployment(id: string): Promise<void> {
    const deployment = this.deployments.get(id);
    if (!deployment) return;
    // Drop child records first, then the deployment and its (now-orphan) config.
    for (const [key, r] of this.serverSamples) if (r.deploymentId === id) this.serverSamples.delete(key);
    this.events = this.events.filter((e) => e.deploymentId !== id);
    for (const [key, d] of this.databases) if (d.deploymentId === id) this.databases.delete(key);
    for (const [key, b] of this.backups) if (b.deploymentId === id) this.backups.delete(key);
    for (const [key, s] of this.schedules) if (s.deploymentId === id) this.schedules.delete(key);
    for (const [key, su] of this.subusers) if (su.deploymentId === id) this.subusers.delete(key);
    for (const [key, a] of this.portAllocations) if (a.deploymentId === id) this.portAllocations.delete(key);
    for (const [key, r] of this.proxyRoutes) if (r.deploymentId === id) this.proxyRoutes.delete(key);
    this.deployments.delete(id);
    this.configs.delete(deployment.serverConfigId);
  }

  async updateDeploymentConfig(deploymentId: string, patch: UpdateServerConfigInput): Promise<ServerConfigRecord | null> {
    const deployment = this.deployments.get(deploymentId);
    if (!deployment) return null;
    const config = this.configs.get(deployment.serverConfigId);
    if (!config) return null;
    // Undefined means "leave it": a partial edit must not blank the rest.
    const next: ServerConfigRecord = {
      ...config,
      name: patch.name ?? config.name,
      dockerImage: patch.dockerImage ?? config.dockerImage,
      ports: patch.ports ?? config.ports,
      env: patch.env ?? config.env,
      resourceLimits: patch.resourceLimits ?? config.resourceLimits,
      autoRestart: patch.autoRestart ?? config.autoRestart,
      persistPaths: patch.persistPaths ?? config.persistPaths,
      secretEnvKeys: patch.secretEnvKeys ?? config.secretEnvKeys,
      stopTimeoutSec: patch.stopTimeoutSec === undefined ? config.stopTimeoutSec : patch.stopTimeoutSec,
      backupRetention: patch.backupRetention ?? config.backupRetention,
      registryCredentialId: patch.registryCredentialId === undefined ? (config.registryCredentialId ?? null) : patch.registryCredentialId,
      run: patch.run ?? config.run,
      serviceName: patch.serviceName !== undefined ? patch.serviceName : config.serviceName,
      startAfter: patch.startAfter ?? config.startAfter,
    };
    if (patch.groupId !== undefined) next.groupId = patch.groupId;
    // Outside a group there is no hostname and no start order.
    if (!next.groupId) Object.assign(next, { groupId: null, serviceName: null, startAfter: [] });
    this.assertServiceNameFree(next.groupId, next.serviceName, config.id);
    this.configs.set(config.id, next);
    return next;
  }

  async transferDeploymentOwner(input: TransferOwnershipInput): Promise<ServerConfigRecord | null> {
    const deployment = this.deployments.get(input.deploymentId);
    if (!deployment) return null;
    const config = this.configs.get(deployment.serverConfigId);
    if (!config) return null;

    const next: ServerConfigRecord = { ...config, userId: input.newOwnerId };
    this.configs.set(config.id, next);

    if (input.dropShareId) this.subusers.delete(input.dropShareId);
    if (input.retainedShare) {
      await this.createSubuser({
        deploymentId: input.deploymentId,
        email: input.retainedShare.email,
        userId: input.retainedShare.userId,
        role: input.retainedShare.role,
        status: 'active',
      });
    }
    return next;
  }

  async getDeploymentConfig(deploymentId: string): Promise<ServerConfigRecord | null> {
    const deployment = this.deployments.get(deploymentId);
    if (!deployment) return null;
    const config = this.configs.get(deployment.serverConfigId);
    if (!config) return null;
    const group = config.groupId ? this.groups.get(config.groupId) : undefined;
    return group ? { ...config, groupEnv: { ...group.env } } : config;
  }

  async createDatabase(input: CreateServerDatabaseInput): Promise<ServerDatabaseRecord> {
    const db: ServerDatabaseRecord = {
      id: randomUUID(),
      deploymentId: input.deploymentId,
      engine: input.engine,
      name: input.name,
      username: input.username,
      password: input.password,
      host: input.host,
      port: input.port,
      lanHost: input.lanHost,
      lanPort: input.lanPort,
      containerId: input.containerId,
      status: 'running',
      createdAt: new Date().toISOString(),
    };
    this.databases.set(db.id, db);
    return db;
  }

  async listDatabases(deploymentId: string): Promise<ServerDatabaseRecord[]> {
    return Array.from(this.databases.values())
      .filter((d) => d.deploymentId === deploymentId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async getDatabase(id: string): Promise<ServerDatabaseRecord | null> {
    return this.databases.get(id) ?? null;
  }

  async deleteDatabase(id: string): Promise<void> {
    this.databases.delete(id);
  }

  /** The unique (domain, port, protocol) index's job in the real database. */
  private checkRouteFree(domain: string, entryPort: number, protocol: RouteProtocol, except?: string): void {
    for (const r of this.proxyRoutes.values()) {
      if (r.id !== except && r.domain === domain && r.entryPort === entryPort && r.protocol === protocol) throw new ProxyDomainTakenError(domain, entryPort);
    }
  }

  async createProxyRoute(input: Omit<ProxyRouteRecord, 'id' | 'createdAt'>): Promise<ProxyRouteRecord> {
    this.checkRouteFree(input.domain, input.entryPort, input.protocol);
    const route: ProxyRouteRecord = { ...input, id: randomUUID(), createdAt: new Date().toISOString() };
    this.proxyRoutes.set(route.id, route);
    return { ...route };
  }

  async listProxyRoutes(deploymentId?: string): Promise<ProxyRouteRecord[]> {
    return [...this.proxyRoutes.values()]
      .filter((r) => deploymentId === undefined || r.deploymentId === deploymentId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((r) => ({ ...r }));
  }

  async updateProxyRoute(id: string, patch: { containerPort?: number; lanOnly?: boolean; entryPort?: number; protocol?: RouteProtocol }): Promise<ProxyRouteRecord | null> {
    const route = this.proxyRoutes.get(id);
    if (!route) return null;
    if (patch.entryPort !== undefined || patch.protocol !== undefined) this.checkRouteFree(route.domain, patch.entryPort ?? route.entryPort, patch.protocol ?? route.protocol, id);
    const next = { ...route, ...patch };
    this.proxyRoutes.set(id, next);
    return { ...next };
  }

  async deleteProxyRoute(id: string): Promise<void> {
    this.proxyRoutes.delete(id);
  }

  async createNotificationChannel(input: Omit<NotificationChannelRecord, 'id' | 'lastDeliveryAt' | 'lastError' | 'createdAt'>): Promise<NotificationChannelRecord> {
    const c: NotificationChannelRecord = { ...input, id: randomUUID(), lastDeliveryAt: null, lastError: null, createdAt: new Date().toISOString() };
    this.channels.set(c.id, c);
    return c;
  }

  async listNotificationChannels(userIds: string[]): Promise<NotificationChannelRecord[]> {
    return [...this.channels.values()].filter((c) => userIds.includes(c.userId));
  }

  async getNotificationChannel(id: string): Promise<NotificationChannelRecord | null> {
    return this.channels.get(id) ?? null;
  }

  async updateNotificationChannel(
    id: string,
    patch: Partial<Pick<NotificationChannelRecord, 'events' | 'enabled' | 'lastDeliveryAt' | 'lastError'>>,
  ): Promise<NotificationChannelRecord | null> {
    const c = this.channels.get(id);
    if (!c) return null;
    const next = { ...c, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
    this.channels.set(id, next);
    return next;
  }

  async deleteNotificationChannel(id: string): Promise<void> {
    this.channels.delete(id);
    for (const [key, d] of this.deliveries) if (d.channelId === id) this.deliveries.delete(key);
  }

  async enqueueDeliveries(rows: Array<{ channelId: string; event: string; payload: string }>): Promise<NotificationDeliveryRecord[]> {
    const now = new Date().toISOString();
    return rows.map((r) => {
      const d: NotificationDeliveryRecord = { ...r, id: randomUUID(), status: 'pending', attempts: 0, nextAttemptAt: now, lastError: null, createdAt: now, sentAt: null };
      this.deliveries.set(d.id, d);
      return d;
    });
  }

  async listDueDeliveries(now: string, limit: number): Promise<NotificationDeliveryRecord[]> {
    return [...this.deliveries.values()]
      .filter((d) => d.status === 'pending' && d.nextAttemptAt <= now)
      .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt))
      .slice(0, limit);
  }

  async claimDelivery(id: string, attempts: number): Promise<boolean> {
    const d = this.deliveries.get(id);
    if (!d || d.status !== 'pending' || d.attempts !== attempts) return false;
    // In memory the claim is the attempt counter moving; sending follows at once.
    this.deliveries.set(id, { ...d, attempts: attempts + 1 });
    return true;
  }

  async updateDelivery(id: string, patch: Partial<Pick<NotificationDeliveryRecord, 'status' | 'attempts' | 'nextAttemptAt' | 'lastError' | 'sentAt'>>): Promise<void> {
    const d = this.deliveries.get(id);
    if (d) this.deliveries.set(id, { ...d, ...patch });
  }

  async listDeliveries(channelId: string, limit: number): Promise<NotificationDeliveryRecord[]> {
    // Reversed first so the stable sort keeps the newer of two rows written in
    // the same millisecond ahead of the older one.
    return [...this.deliveries.values()]
      .reverse()
      .filter((d) => d.channelId === channelId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  async listPortAllocations(filter: { nodeId?: string; deploymentId?: string }): Promise<PortAllocationRecord[]> {
    return [...this.portAllocations.values()]
      .filter((a) => (!filter.nodeId || a.nodeId === filter.nodeId) && (!filter.deploymentId || a.deploymentId === filter.deploymentId))
      .sort((a, b) => a.port - b.port);
  }

  async replacePortAllocations(deploymentId: string, nodeId: string | null, ports: number[]): Promise<PortAllocationRecord[]> {
    const mine = [...this.portAllocations.values()].filter((a) => a.deploymentId === deploymentId);
    // The unique (node, port) check, as the database would make it — before any write.
    if (nodeId) {
      for (const port of ports) {
        const clash = [...this.portAllocations.values()].find((a) => a.nodeId === nodeId && a.port === port && a.deploymentId !== deploymentId);
        if (clash) throw new PortConflictError(port, nodeId);
      }
    }
    const primary = mine.find((a) => a.primary)?.port;
    for (const a of mine) this.portAllocations.delete(a.id);
    if (!nodeId) return [];
    const keepPrimary = primary !== undefined && ports.includes(primary) ? primary : ports[0];
    return ports.map((port) => {
      const record: PortAllocationRecord = { id: randomUUID(), nodeId, port, deploymentId, primary: port === keepPrimary, createdAt: new Date().toISOString() };
      this.portAllocations.set(record.id, record);
      return record;
    });
  }

  async setPrimaryPort(deploymentId: string, port: number): Promise<boolean> {
    const mine = [...this.portAllocations.values()].filter((a) => a.deploymentId === deploymentId);
    if (!mine.some((a) => a.port === port)) return false;
    for (const a of mine) this.portAllocations.set(a.id, { ...a, primary: a.port === port });
    return true;
  }

  async createBackup(input: CreateServerBackupInput): Promise<ServerBackupRecord> {
    const backup: ServerBackupRecord = {
      id: randomUUID(),
      deploymentId: input.deploymentId,
      name: input.name,
      path: input.path,
      ref: input.ref,
      sizeBytes: input.sizeBytes,
      status: 'ready',
      createdAt: new Date().toISOString(),
      offsite: input.offsite ?? null,
      groupBackupId: input.groupBackupId ?? null,
    };
    this.backups.set(backup.id, backup);
    return backup;
  }

  async listBackups(deploymentId: string): Promise<ServerBackupRecord[]> {
    return Array.from(this.backups.values())
      .filter((b) => b.deploymentId === deploymentId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getBackup(id: string): Promise<ServerBackupRecord | null> {
    return this.backups.get(id) ?? null;
  }

  async deleteBackup(id: string): Promise<void> {
    this.backups.delete(id);
  }

  async createSchedule(input: CreateServerScheduleInput): Promise<ServerScheduleRecord> {
    const schedule: ServerScheduleRecord = {
      id: randomUUID(),
      deploymentId: input.deploymentId,
      name: input.name,
      cron: input.cron,
      timezone: input.timezone ?? 'UTC',
      action: input.action,
      enabled: input.enabled ?? true,
      lastRunAt: null,
      createdAt: new Date().toISOString(),
    };
    this.schedules.set(schedule.id, schedule);
    return schedule;
  }

  async listSchedules(deploymentId: string): Promise<ServerScheduleRecord[]> {
    return Array.from(this.schedules.values())
      .filter((s) => s.deploymentId === deploymentId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listAllSchedules(): Promise<ServerScheduleRecord[]> {
    return Array.from(this.schedules.values());
  }

  async getSchedule(id: string): Promise<ServerScheduleRecord | null> {
    return this.schedules.get(id) ?? null;
  }

  async updateSchedule(id: string, patch: UpdateServerScheduleInput): Promise<ServerScheduleRecord | null> {
    const current = this.schedules.get(id);
    if (!current) return null;
    const updated: ServerScheduleRecord = {
      ...current,
      name: patch.name ?? current.name,
      cron: patch.cron ?? current.cron,
      timezone: patch.timezone ?? current.timezone,
      action: patch.action ?? current.action,
      enabled: patch.enabled ?? current.enabled,
      lastRunAt: patch.lastRunAt !== undefined ? patch.lastRunAt : current.lastRunAt,
    };
    this.schedules.set(id, updated);
    return updated;
  }

  async deleteSchedule(id: string): Promise<void> {
    this.schedules.delete(id);
  }

  async createSubuser(input: CreateServerSubuserInput): Promise<ServerSubuserRecord> {
    // One row per (deployment, email): re-inviting updates the role.
    const existing = Array.from(this.subusers.values()).find((s) => s.deploymentId === input.deploymentId && s.email === input.email);
    const su: ServerSubuserRecord = {
      id: existing?.id ?? randomUUID(),
      deploymentId: input.deploymentId,
      email: input.email,
      // Re-inviting must not un-bind an already-accepted share.
      userId: input.userId ?? existing?.userId ?? null,
      status: input.status ?? existing?.status ?? 'pending',
      role: input.role,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.subusers.set(su.id, su);
    return su;
  }

  async listSubusers(deploymentId: string): Promise<ServerSubuserRecord[]> {
    return Array.from(this.subusers.values())
      .filter((s) => s.deploymentId === deploymentId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async getSubuser(id: string): Promise<ServerSubuserRecord | null> {
    return this.subusers.get(id) ?? null;
  }

  async getSubuserFor(deploymentId: string, email: string): Promise<ServerSubuserRecord | null> {
    return [...this.subusers.values()].find((s) => s.deploymentId === deploymentId && s.email === email) ?? null;
  }

  async claimSubuserInvites(userId: string, email: string): Promise<number> {
    let claimed = 0;
    for (const [id, s] of this.subusers) {
      if (s.email !== email || s.status === 'active') continue;
      this.subusers.set(id, { ...s, userId, status: 'active' });
      claimed += 1;
    }
    return claimed;
  }

  async updateSubuserRole(id: string, role: string): Promise<ServerSubuserRecord | null> {
    const current = this.subusers.get(id);
    if (!current) return null;
    const updated = { ...current, role };
    this.subusers.set(id, updated);
    return updated;
  }

  async deleteSubuser(id: string): Promise<void> {
    this.subusers.delete(id);
  }

  private toView(d: DeploymentRecord): DeploymentView | null {
    const config = this.configs.get(d.serverConfigId);
    if (!config) return null;
    return { ...d, name: config.name, dockerImage: config.dockerImage, userId: config.userId, teamId: config.teamId, type: config.type, resourceLimits: config.resourceLimits, autoRestart: config.autoRestart, groupId: config.groupId ?? null, serviceName: config.serviceName ?? null };
  }

  /** The unique (group, service name) index the database has. */
  private assertServiceNameFree(groupId: string | null, serviceName: string | null, configId: string): void {
    if (!groupId || !serviceName) return;
    for (const c of this.configs.values()) {
      if (c.id !== configId && c.groupId === groupId && c.serviceName === serviceName) throw new ServiceNameTakenError(serviceName);
    }
  }

  // ── Container groups ─────────────────────────────────────────────────────────

  async createGroup(input: { name: string; userId: string; nodeId: string }): Promise<ServerGroupRecord> {
    const group: ServerGroupRecord = { id: randomUUID(), ...input, createdAt: new Date().toISOString(), env: {}, secretEnvKeys: [] };
    this.groups.set(group.id, group);
    return group;
  }

  async getGroup(id: string): Promise<ServerGroupRecord | null> {
    return this.groups.get(id) ?? null;
  }

  async listGroups(): Promise<ServerGroupRecord[]> {
    return [...this.groups.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  async renameGroup(id: string, name: string): Promise<ServerGroupRecord | null> {
    const group = this.groups.get(id);
    if (!group) return null;
    const next = { ...group, name };
    this.groups.set(id, next);
    return next;
  }

  async setGroupEnv(id: string, env: Record<string, string>, secretEnvKeys: string[]): Promise<ServerGroupRecord | null> {
    const group = this.groups.get(id);
    if (!group) return null;
    const next = { ...group, env: { ...env }, secretEnvKeys: [...secretEnvKeys] };
    this.groups.set(id, next);
    return next;
  }

  async createGroupBackup(input: { groupId: string; createdBy: string }): Promise<GroupBackupRecord> {
    const backup: GroupBackupRecord = { id: randomUUID(), ...input, status: 'running', note: null, createdAt: new Date().toISOString() };
    this.groupBackups.set(backup.id, backup);
    return backup;
  }

  async updateGroupBackup(id: string, patch: { status: GroupBackupRecord['status']; note?: string | null }): Promise<GroupBackupRecord | null> {
    const current = this.groupBackups.get(id);
    if (!current) return null;
    const next = { ...current, status: patch.status, note: patch.note !== undefined ? patch.note : current.note };
    this.groupBackups.set(id, next);
    return next;
  }

  async listGroupBackups(groupId: string): Promise<GroupBackupRecord[]> {
    return [...this.groupBackups.values()].filter((b) => b.groupId === groupId).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  async getGroupBackup(id: string): Promise<GroupBackupRecord | null> {
    return this.groupBackups.get(id) ?? null;
  }

  async listGroupBackupParts(groupBackupId: string): Promise<ServerBackupRecord[]> {
    return [...this.backups.values()].filter((b) => b.groupBackupId === groupBackupId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async deleteGroupBackup(id: string): Promise<void> {
    for (const [key, b] of this.backups) if (b.groupBackupId === id) this.backups.set(key, { ...b, groupBackupId: null });
    this.groupBackups.delete(id);
  }

  async createGroupSchedule(input: { groupId: string; name: string; cron: string; action: string; timezone?: string; enabled?: boolean }): Promise<GroupScheduleRecord> {
    const schedule: GroupScheduleRecord = {
      id: randomUUID(),
      groupId: input.groupId,
      name: input.name,
      cron: input.cron,
      timezone: input.timezone ?? 'UTC',
      action: input.action,
      enabled: input.enabled ?? true,
      lastRunAt: null,
      createdAt: new Date().toISOString(),
    };
    this.groupSchedules.set(schedule.id, schedule);
    return schedule;
  }

  async listGroupSchedules(groupId: string): Promise<GroupScheduleRecord[]> {
    return [...this.groupSchedules.values()].filter((s) => s.groupId === groupId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listAllGroupSchedules(): Promise<GroupScheduleRecord[]> {
    return [...this.groupSchedules.values()];
  }

  async getGroupSchedule(id: string): Promise<GroupScheduleRecord | null> {
    return this.groupSchedules.get(id) ?? null;
  }

  async updateGroupSchedule(id: string, patch: UpdateServerScheduleInput): Promise<GroupScheduleRecord | null> {
    const current = this.groupSchedules.get(id);
    if (!current) return null;
    const next: GroupScheduleRecord = {
      ...current,
      name: patch.name ?? current.name,
      cron: patch.cron ?? current.cron,
      timezone: patch.timezone ?? current.timezone,
      action: patch.action ?? current.action,
      enabled: patch.enabled ?? current.enabled,
      lastRunAt: patch.lastRunAt !== undefined ? patch.lastRunAt : current.lastRunAt,
    };
    this.groupSchedules.set(id, next);
    return next;
  }

  async deleteGroupSchedule(id: string): Promise<void> {
    this.groupSchedules.delete(id);
  }

  async deleteGroup(id: string): Promise<void> {
    for (const [key, c] of this.configs) {
      if (c.groupId === id) this.configs.set(key, { ...c, groupId: null, serviceName: null, startAfter: [] });
    }
    for (const b of [...this.groupBackups.values()]) if (b.groupId === id) await this.deleteGroupBackup(b.id);
    for (const [key, s] of this.groupSchedules) if (s.groupId === id) this.groupSchedules.delete(key);
    this.groups.delete(id);
  }
}
