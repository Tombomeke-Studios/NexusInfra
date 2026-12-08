// Container groups over HTTP: `/groups`.
//
// A group has no permissions of its own (Liam, G2): acting on it needs that
// permission on every member, resolved per member by the same `resolveAccess`
// the per-server guard and the bulk route use. Seeing it needs `server.view`
// on every member; an empty group only its owner and administrators see.
// Creating one needs `servers.create`. Every member has the group's owner as
// its owner, and runs on the group's node.

import { Router, type Request, type Response } from 'express';
import { hasHealthcheck } from 'shared';
import { principalOf, requirePlatformPermission, type Principal } from './auth.js';
import { resolveAccess } from './accessGuard.js';
import { can, type Permission } from './access.js';
import { canOnPlatform } from './platform.js';
import { isMigrating } from './migrate.js';
import { envChanges, envChangeSummary, envFor, parseEnv, parseSecretKeys } from './envVars.js';
import { groupStatus, parseGroupName, parseServiceName, parseStartAfter, startAfterProblem } from './groups.js';
import { deleteGroupBackup, groupBackupView, takeGroupBackup } from './groupBackups.js';
import type { BackupDeps } from './backups.js';
import { isValidCron, isValidTimeZone } from './cron.js';
import { HISTORY_RANGES, groupHistory, parseRange, type History, type HistoryRange, type ServerHistoryPoint } from './resourceHistory.js';
import { GROUP_ACTIONS, type ControlOutcome, type GroupAction, type GroupRunner } from './groupRun.js';
import { ServiceNameTakenError, type DeploymentDetail, type Repository, type ServerGroupRecord, type StartAfterEntry } from './types.js';

/** The agent's group network routes (node-agent groups.ts), injected so tests reach no agent. */
export interface GroupNetwork {
  join(agentUrl: string, groupId: string, containerId: string, alias: string): Promise<void>;
  leave(agentUrl: string, groupId: string, containerId: string): Promise<void>;
  remove(agentUrl: string, groupId: string): Promise<void>;
}

export interface GroupRouterDeps {
  repo: Repository;
  runner: GroupRunner;
  network: GroupNetwork;
  agentUrlFor(nodeId: string | null): Promise<string>;
  /** A member's own delete (api.ts), every step of it. */
  deleteServer(detail: DeploymentDetail): Promise<ControlOutcome>;
  /** How backups are taken and removed (backups.ts), as the servers' own routes do it. */
  backups: () => BackupDeps;
  /** Runs a planned start or stop; tests await it, production lets it run in the background. */
  runInBackground?: (run: () => Promise<void>) => void;
  /** One member's stored history and the clock it was read at (api.ts, as `GET /deployments/:id/history`). */
  serverHistory?: (deploymentId: string, range: HistoryRange) => Promise<{ history: History<ServerHistoryPoint>; now: number }>;
  /** A group schedule's action (`createGroupScheduleAction`), for *Run now*. */
  runSchedule?: (groupId: string, action: string) => Promise<void>;
}

/** What a group schedule may do. */
export const GROUP_SCHEDULE_ACTIONS = ['start', 'stop', 'restart', 'backup'] as const;

/**
 * A group schedule's action (group extras), for the scheduler and *Run now*:
 * start/stop/restart as a group run in the background, backup as a group backup.
 * Throws what refused it — a run already going, a group with no servers.
 */
export function createGroupScheduleAction(deps: {
  repo: Repository;
  runner: GroupRunner;
  backups: () => BackupDeps;
  runInBackground: (run: () => Promise<void>) => void;
}) {
  return async (groupId: string, action: string): Promise<void> => {
    if (!(await deps.repo.getGroup(groupId))) return;
    if (action === 'backup') {
      if (deps.runner.isRunning(groupId)) throw new Error('this group is starting or stopping');
      const members = await membersOf(deps.repo, groupId);
      if (!members.length) throw new Error('this group has no servers');
      const backup = await takeGroupBackup(deps.backups(), groupId, members, 'schedule');
      if (backup.status === 'failed') throw new Error(`scheduled group backup failed: ${backup.note}`);
      return;
    }
    if (action !== 'start' && action !== 'stop' && action !== 'restart') return;
    const plan = await deps.runner.plan(groupId, action);
    if (!plan.ok) throw new Error(plan.error);
    deps.runInBackground(plan.run);
  };
}

const GROUP_PERMISSION: Record<GroupAction, Permission> = { start: 'control.start', stop: 'control.stop', restart: 'control.restart' };

/** The members of one group, as the list shows them. */
async function membersOf(repo: Repository, groupId: string): Promise<DeploymentDetail[]> {
  const ids = (await repo.listDeployments()).filter((d) => d.groupId === groupId).map((d) => d.id);
  return (await Promise.all(ids.map((id) => repo.getDeployment(id)))).filter((d): d is DeploymentDetail => d !== null);
}

/** Whether the caller holds `permission` on every member — or, with none, owns the group or administers servers. */
export async function mayOnGroup(repo: Repository, principal: Principal, group: ServerGroupRecord, members: Array<{ id: string }>, permission: Permission): Promise<boolean> {
  if (!members.length) {
    return group.userId === principal.id || canOnPlatform(principal.platformRole, permission === 'server.view' ? 'servers.all.view' : 'servers.all.manage');
  }
  for (const m of members) {
    const access = await resolveAccess(repo, principal, m.id);
    if (!access || !can(access.role, permission)) return false;
  }
  return true;
}

export function createGroupRouter(deps: GroupRouterDeps): Router {
  const { repo, runner, network, agentUrlFor } = deps;
  const runInBackground =
    deps.runInBackground ??
    ((run: () => Promise<void>) => {
      void run().catch((err) => console.error('[orchestrator] a group run crashed:', err));
    });
  const router = Router();

  /** What the caller may do to the group, so the panel offers only what will succeed. */
  const allowedOn = async (principal: Principal, group: ServerGroupRecord, members: DeploymentDetail[]) => {
    const roles = await Promise.all(members.map(async (m) => (await resolveAccess(repo, principal, m.id))?.role ?? null));
    const all = (permission: Permission) =>
      members.length ? roles.every((role) => can(role, permission)) : group.userId === principal.id || canOnPlatform(principal.platformRole, 'servers.all.manage');
    return {
      start: all('control.start'),
      stop: all('control.stop'),
      restart: all('control.restart'),
      edit: all('server.edit'),
      delete: all('server.delete'),
      backups: all('backup.manage'),
      schedules: all('schedule.manage'),
      stats: all('server.stats'),
      logs: all('server.logs'),
    };
  };

  const view = async (req: Request, group: ServerGroupRecord, members: DeploymentDetail[]) => {
    const { env, secretEnvKeys, ...rest } = group;
    const allowed = await allowedOn(principalOf(req), group, members);
    return {
    ...rest,
    // Values only to who may change them, as a server's own (envVars.ts).
    ...envFor(env, secretEnvKeys, allowed.edit),
    allowed,
    status: groupStatus(members),
    run: runner.stateOf(group.id),
    members: members
      .map((m) => ({
        id: m.id,
        name: m.name,
        serviceName: m.serviceName,
        startAfter: m.startAfter,
        status: m.status,
        health: m.health,
        hasHealthcheck: hasHealthcheck(m.run),
        ports: m.ports,
        nodeId: m.nodeId,
      }))
      .sort((a, b) => (a.serviceName ?? '').localeCompare(b.serviceName ?? '')),
    };
  };

  /** The group, its members and whether the caller may see it; null answers 404 like a missing one. */
  const load = async (req: Request): Promise<{ group: ServerGroupRecord; members: DeploymentDetail[] } | null> => {
    const group = await repo.getGroup(req.params.id);
    if (!group) return null;
    const members = await membersOf(repo, group.id);
    if (!(await mayOnGroup(repo, principalOf(req), group, members, 'server.view'))) return null;
    return { group, members };
  };
  const refuse = (res: Response, permission: Permission) =>
    res.status(403).json({ error: `acting on a group needs ${permission} on every server in it` });

  /** Join a running member to the group's network under its name now; it joins on its next start anyway. */
  const joinLive = async (member: DeploymentDetail, groupId: string, alias: string): Promise<string | null> => {
    if (member.status !== 'running' || !member.containerId) return null;
    try {
      await network.join(await agentUrlFor(member.nodeId), groupId, member.containerId, alias);
      return null;
    } catch (err) {
      return `${member.name} joins the group's network on its next start (${err instanceof Error ? err.message : 'its node did not answer'})`;
    }
  };

  router.get('/groups', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    const out = [];
    for (const group of await repo.listGroups()) {
      const members = await membersOf(repo, group.id);
      if (await mayOnGroup(repo, principal, group, members, 'server.view')) out.push(await view(req, group, members));
    }
    return res.json(out);
  });

  router.post('/groups', requirePlatformPermission('servers.create'), async (req: Request, res: Response) => {
    const name = parseGroupName(req.body?.name);
    if ('error' in name) return res.status(400).json({ error: name.error });
    const nodeId = req.body?.nodeId;
    if (typeof nodeId !== 'string' || !(await repo.listNodes()).some((n) => n.id === nodeId)) return res.status(400).json({ error: 'nodeId must name a node' });
    const group = await repo.createGroup({ name: name.name, userId: principalOf(req).id, nodeId });
    return res.status(201).json(await view(req, group, []));
  });

  router.get('/groups/:id', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    return res.json(await view(req, found.group, found.members));
  });

  router.patch('/groups/:id', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    if (!(await mayOnGroup(repo, principalOf(req), found.group, found.members, 'server.edit'))) return refuse(res, 'server.edit');
    const name = parseGroupName(req.body?.name);
    if ('error' in name) return res.status(400).json({ error: name.error });
    const group = await repo.renameGroup(found.group.id, name.name);
    return res.json(await view(req, group ?? found.group, found.members));
  });

  // Variables every member starts with (group extras): a member's own of the
  // same name wins. Used from each member's next start.
  router.put('/groups/:id/env', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    if (!(await mayOnGroup(repo, principalOf(req), found.group, found.members, 'server.edit'))) return refuse(res, 'server.edit');
    const env = parseEnv(req.body?.env);
    if (!env.ok) return res.status(400).json({ error: env.error });
    const secrets = parseSecretKeys(req.body?.secretEnvKeys ?? found.group.secretEnvKeys, env.env);
    if (!secrets.ok) return res.status(400).json({ error: secrets.error });
    const group = (await repo.setGroupEnv(found.group.id, env.env, secrets.keys)) ?? found.group;
    const summary = envChangeSummary(envChanges(found.group.env, env.env));
    if (summary) {
      for (const m of found.members) await repo.appendDeploymentEvent(m.id, 'env-updated', `group ${found.group.name}: ${summary}`);
    }
    return res.json(await view(req, group, found.members));
  });

  // An existing server joins (Liam, G7): same node and same owner, and it joins
  // live when it runs.
  router.post('/groups/:id/members', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    const principal = principalOf(req);
    if (!(await mayOnGroup(repo, principal, found.group, found.members, 'server.edit'))) return refuse(res, 'server.edit');
    const access = typeof req.body?.deploymentId === 'string' ? await resolveAccess(repo, principal, req.body.deploymentId) : null;
    if (!access) return res.status(404).json({ error: 'deployment not found' });
    if (!can(access.role, 'server.edit')) return res.status(403).json({ error: `your role on this server (${access.role}) cannot change it` });
    const server = access.deployment;
    if (server.groupId) return res.status(409).json({ error: server.groupId === found.group.id ? 'this server is already in this group' : 'this server is in another group — take it out of that one first' });
    if (server.userId !== found.group.userId) return res.status(409).json({ error: "a group's servers all belong to its owner — transfer this server first" });
    if (server.nodeId !== found.group.nodeId) return res.status(409).json({ error: "a group's servers all run on its node — move this server there first" });
    if (isMigrating(server.id)) return res.status(409).json({ error: 'this server is being moved to another node' });

    const service = parseServiceName(req.body?.serviceName);
    if ('error' in service) return res.status(400).json({ error: service.error });
    const order = parseStartAfter(req.body?.startAfter);
    if ('error' in order) return res.status(400).json({ error: order.error });
    const problem = startAfterProblem({ id: server.id, serviceName: service.serviceName }, order.startAfter, found.members);
    if (problem) return res.status(400).json({ error: problem });

    try {
      await repo.updateDeploymentConfig(server.id, { groupId: found.group.id, serviceName: service.serviceName, startAfter: order.startAfter });
    } catch (err) {
      if (err instanceof ServiceNameTakenError) return res.status(409).json({ error: err.message });
      throw err;
    }
    await repo.appendDeploymentEvent(server.id, 'group', `joined group ${found.group.name} as ${service.serviceName}`);
    const note = await joinLive(server, found.group.id, service.serviceName);
    return res.status(201).json({ ...(await view(req, found.group, await membersOf(repo, found.group.id))), ...(note ? { note } : {}) });
  });

  // A member's own hostname and start order: that member's configuration.
  router.patch('/groups/:id/members/:deploymentId', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    const member = found.members.find((m) => m.id === req.params.deploymentId);
    if (!member) return res.status(404).json({ error: 'not a member of this group' });
    const access = await resolveAccess(repo, principalOf(req), member.id);
    if (!access || !can(access.role, 'server.edit')) return res.status(403).json({ error: 'changing a member needs server.edit on it' });

    let serviceName = member.serviceName as string;
    if (req.body?.serviceName !== undefined) {
      const parsed = parseServiceName(req.body.serviceName);
      if ('error' in parsed) return res.status(400).json({ error: parsed.error });
      // Renamed while others wait for it by its old name: their wait would silently end.
      const waiting = found.members.filter((m) => m.id !== member.id && m.startAfter.some((e) => e.service === member.serviceName));
      if (parsed.serviceName !== member.serviceName && waiting.length) {
        return res.status(409).json({ error: `${waiting.map((m) => m.serviceName).join(', ')} wait for ${member.serviceName} — change their start order first` });
      }
      serviceName = parsed.serviceName;
    }
    let startAfter: StartAfterEntry[] = member.startAfter;
    if (req.body?.startAfter !== undefined) {
      const parsed = parseStartAfter(req.body.startAfter);
      if ('error' in parsed) return res.status(400).json({ error: parsed.error });
      startAfter = parsed.startAfter;
    }
    const problem = startAfterProblem({ id: member.id, serviceName }, startAfter, found.members);
    if (problem) return res.status(400).json({ error: problem });

    try {
      await repo.updateDeploymentConfig(member.id, { serviceName, startAfter });
    } catch (err) {
      if (err instanceof ServiceNameTakenError) return res.status(409).json({ error: err.message });
      throw err;
    }
    const note = serviceName !== member.serviceName ? await joinLive(member, found.group.id, serviceName) : null;
    if (serviceName !== member.serviceName) await repo.appendDeploymentEvent(member.id, 'group', `now ${serviceName} in group ${found.group.name}`);
    return res.json({ ...(await view(req, found.group, await membersOf(repo, found.group.id))), ...(note ? { note } : {}) });
  });

  // One member leaves and becomes a standalone server; its group hostname stops working.
  router.delete('/groups/:id/members/:deploymentId', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    const member = found.members.find((m) => m.id === req.params.deploymentId);
    if (!member) return res.status(404).json({ error: 'not a member of this group' });
    const access = await resolveAccess(repo, principalOf(req), member.id);
    if (!access || !can(access.role, 'server.edit')) return res.status(403).json({ error: 'taking a member out needs server.edit on it' });
    if (runner.isRunning(found.group.id)) return res.status(409).json({ error: 'this group is starting or stopping — wait for it to finish' });
    await repo.updateDeploymentConfig(member.id, { groupId: null });
    await repo.appendDeploymentEvent(member.id, 'group', `left group ${found.group.name}`);
    if (member.status === 'running' && member.containerId) {
      await network.leave(await agentUrlFor(member.nodeId), found.group.id, member.containerId).catch(() => undefined);
    }
    return res.json(await view(req, found.group, await membersOf(repo, found.group.id)));
  });

  for (const action of GROUP_ACTIONS) {
    router.post(`/groups/:id/${action}`, async (req: Request, res: Response) => {
      const found = await load(req);
      if (!found) return res.status(404).json({ error: 'group not found' });
      const permission = GROUP_PERMISSION[action];
      if (!(await mayOnGroup(repo, principalOf(req), found.group, found.members, permission))) return refuse(res, permission);
      const plan = await runner.plan(found.group.id, action);
      if (!plan.ok) return res.status(plan.status).json({ error: plan.error });
      runInBackground(plan.run);
      return res.status(202).json({ status: action === 'stop' ? 'stopping' : action === 'start' ? 'starting' : 'restarting', groupId: found.group.id });
    });
  }

  // Backups of the whole group (group extras): one per member, kept by the group.
  router.get('/groups/:id/backups', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    if (!(await mayOnGroup(repo, principalOf(req), found.group, found.members, 'backup.manage'))) return refuse(res, 'backup.manage');
    const backups = deps.backups();
    return res.json(await Promise.all((await repo.listGroupBackups(found.group.id)).map((b) => groupBackupView(backups, b))));
  });

  router.post('/groups/:id/backups', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    if (!(await mayOnGroup(repo, principalOf(req), found.group, found.members, 'backup.manage'))) return refuse(res, 'backup.manage');
    if (!found.members.length) return res.status(409).json({ error: 'this group has no servers' });
    if (runner.isRunning(found.group.id)) return res.status(409).json({ error: 'this group is starting or stopping — wait for it to finish' });
    const backups = deps.backups();
    const backup = await takeGroupBackup(backups, found.group.id, found.members, { userId: principalOf(req).id });
    return res.status(201).json(await groupBackupView(backups, backup));
  });

  // Restoring stops and starts the group, so it needs those too.
  router.post('/groups/:id/backups/:backupId/restore', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    for (const permission of ['backup.manage', 'control.start', 'control.stop'] as Permission[]) {
      if (!(await mayOnGroup(repo, principalOf(req), found.group, found.members, permission))) return refuse(res, permission);
    }
    const backup = await repo.getGroupBackup(req.params.backupId);
    if (!backup || backup.groupId !== found.group.id) return res.status(404).json({ error: 'backup not found' });
    if (backup.status === 'running') return res.status(409).json({ error: 'this backup is still being taken' });
    const plan = await runner.plan(found.group.id, 'restore', { groupBackupId: backup.id });
    if (!plan.ok) return res.status(plan.status).json({ error: plan.error });
    runInBackground(plan.run);
    return res.status(202).json({ status: 'restoring', groupId: found.group.id });
  });

  router.delete('/groups/:id/backups/:backupId', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    if (!(await mayOnGroup(repo, principalOf(req), found.group, found.members, 'backup.manage'))) return refuse(res, 'backup.manage');
    const backup = await repo.getGroupBackup(req.params.backupId);
    if (!backup || backup.groupId !== found.group.id) return res.status(404).json({ error: 'backup not found' });
    if (runner.isRunning(found.group.id) && runner.stateOf(found.group.id)?.action === 'restore') return res.status(409).json({ error: 'this group is being restored' });
    await deleteGroupBackup(deps.backups(), backup.id);
    return res.status(204).end();
  });

  // What the whole group used (group extras): each member's history, and summed.
  router.get('/groups/:id/history', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    if (!(await mayOnGroup(repo, principalOf(req), found.group, found.members, 'server.stats'))) return refuse(res, 'server.stats');
    const range = parseRange(req.query.range);
    if (!range) return res.status(400).json({ error: `range must be one of ${Object.keys(HISTORY_RANGES).join(', ')}` });
    if (!deps.serverHistory) return res.status(501).json({ error: 'history is not kept here' });
    const read = await Promise.all(found.members.map(async (m) => ({ m, ...(await deps.serverHistory!(m.id, range)) })));
    const now = read[0]?.now ?? Date.now();
    return res.json(groupHistory(range, now, read.map(({ m, history }) => ({ deploymentId: m.id, name: m.serviceName ?? m.name, history }))));
  });

  // Schedules for the whole group (group extras), ticked with the servers' own.
  const parseSchedule = (body: Record<string, unknown>, partial: boolean): { error: string } | { patch: { name?: string; cron?: string; action?: string; enabled?: boolean; timezone?: string } } => {
    const { name, cron, action, enabled, timezone } = body;
    if ((!partial || name !== undefined) && (typeof name !== 'string' || !name.trim())) return { error: 'name is required' };
    if ((!partial || cron !== undefined) && (typeof cron !== 'string' || !isValidCron(cron))) return { error: 'a valid 5-field cron expression is required' };
    if ((!partial || action !== undefined) && !GROUP_SCHEDULE_ACTIONS.includes(action as (typeof GROUP_SCHEDULE_ACTIONS)[number])) return { error: 'action must be start, stop, restart or backup' };
    if (timezone !== undefined && !isValidTimeZone(timezone as string)) return { error: 'timezone must be an IANA time zone, like Europe/Brussels' };
    if (enabled !== undefined && typeof enabled !== 'boolean') return { error: 'enabled is true or false' };
    return {
      patch: {
        ...(typeof name === 'string' ? { name: name.trim() } : {}),
        ...(cron !== undefined ? { cron: cron as string } : {}),
        ...(action !== undefined ? { action: action as string } : {}),
        ...(enabled !== undefined ? { enabled: enabled as boolean } : {}),
        ...(timezone !== undefined ? { timezone: timezone as string } : {}),
      },
    };
  };
  /** The group and the schedule it names, when the caller may manage its schedules; otherwise answered. */
  const scheduleOf = async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return void res.status(404).json({ error: 'group not found' });
    if (!(await mayOnGroup(repo, principalOf(req), found.group, found.members, 'schedule.manage'))) return void refuse(res, 'schedule.manage');
    if (!req.params.scheduleId) return { found, schedule: null };
    const schedule = await repo.getGroupSchedule(req.params.scheduleId);
    if (!schedule || schedule.groupId !== found.group.id) return void res.status(404).json({ error: 'schedule not found' });
    return { found, schedule };
  };

  router.get('/groups/:id/schedules', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    return res.json(await repo.listGroupSchedules(found.group.id));
  });

  router.post('/groups/:id/schedules', async (req: Request, res: Response) => {
    const at = await scheduleOf(req, res);
    if (!at) return;
    const parsed = parseSchedule(req.body ?? {}, false);
    if ('error' in parsed) return res.status(400).json({ error: parsed.error });
    const { name, cron, action, enabled, timezone } = parsed.patch;
    const schedule = await repo.createGroupSchedule({ groupId: at.found.group.id, name: name!, cron: cron!, action: action!, enabled: enabled !== false, timezone });
    return res.status(201).json(schedule);
  });

  router.patch('/groups/:id/schedules/:scheduleId', async (req: Request, res: Response) => {
    const at = await scheduleOf(req, res);
    if (!at) return;
    const parsed = parseSchedule(req.body ?? {}, true);
    if ('error' in parsed) return res.status(400).json({ error: parsed.error });
    return res.json(await repo.updateGroupSchedule(at.schedule!.id, parsed.patch));
  });

  router.delete('/groups/:id/schedules/:scheduleId', async (req: Request, res: Response) => {
    const at = await scheduleOf(req, res);
    if (!at) return;
    await repo.deleteGroupSchedule(at.schedule!.id);
    return res.status(204).end();
  });

  router.post('/groups/:id/schedules/:scheduleId/run', async (req: Request, res: Response) => {
    const at = await scheduleOf(req, res);
    if (!at) return;
    if (!deps.runSchedule) return res.status(501).json({ error: 'schedules are not run here' });
    try {
      await deps.runSchedule(at.found.group.id, at.schedule!.action);
      await repo.updateGroupSchedule(at.schedule!.id, { lastRunAt: new Date().toISOString() });
      return res.status(200).json({ status: 'ran', scheduleId: at.schedule!.id });
    } catch (err) {
      return res.status(409).json({ error: err instanceof Error ? err.message : 'schedule run failed' });
    }
  });

  // Delete (Liam, G5): with its servers — each by its own delete — or ungroup
  // them, which keeps them as standalone servers whose group hostnames stop working.
  router.delete('/groups/:id', async (req: Request, res: Response) => {
    const found = await load(req);
    if (!found) return res.status(404).json({ error: 'group not found' });
    const mode = req.query.servers === 'ungroup' ? 'ungroup' : req.query.servers === 'delete' || req.query.servers === undefined ? 'delete' : null;
    if (!mode) return res.status(400).json({ error: "servers must be 'delete' or 'ungroup'" });
    const permission: Permission = mode === 'delete' ? 'server.delete' : 'server.edit';
    if (!(await mayOnGroup(repo, principalOf(req), found.group, found.members, permission))) return refuse(res, permission);
    if (runner.isRunning(found.group.id)) return res.status(409).json({ error: 'this group is starting or stopping — wait for it to finish' });

    const agentUrl = await agentUrlFor(found.group.nodeId);
    if (mode === 'delete') {
      for (const member of found.members) {
        const outcome = await deps.deleteServer(member);
        if (outcome.status >= 300) {
          // What went stays gone; the group keeps the rest, so nothing is stranded.
          const error = String((outcome.body as { error?: unknown } | null)?.error ?? 'failed');
          return res.status(outcome.status).json({ error: `${member.name} could not be deleted: ${error}` });
        }
      }
    } else {
      for (const member of found.members) {
        await repo.appendDeploymentEvent(member.id, 'group', `group ${found.group.name} was deleted; this server is standalone now`);
        if (member.status === 'running' && member.containerId) await network.leave(agentUrl, found.group.id, member.containerId).catch(() => undefined);
      }
    }
    await repo.deleteGroup(found.group.id);
    runner.forget(found.group.id);
    // Best effort: a node that cannot be asked keeps an empty network, which nothing joins again.
    await network.remove(agentUrl, found.group.id).catch((err) => {
      console.warn(`[orchestrator] could not remove the network of deleted group ${found.group.id}: ${err instanceof Error ? err.message : err}`);
    });
    return res.status(204).end();
  });

  return router;
}
