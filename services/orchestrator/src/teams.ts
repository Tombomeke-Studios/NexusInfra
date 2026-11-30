// Teams (#177) — account-level sharing.
//
// A per-server invitation (#176) says "this person, this server". A team says
// "these people, all of these servers", which is what stops sharing becoming
// clerical work once there is more than one of either.
//
// A server is still owned by an individual and merely *shared* to a team, so
// ownership is never ambiguous and deleting a team can never delete a server.

import { Router, type Request, type Response } from 'express';
import { randomUUID } from 'crypto';
import { isGrantableRole } from './access.js';
import { principalOf } from './auth.js';
import {
  accessOf,
  requirePermission,
  requireTeamPermission,
  requireTeamPermissionOrSelf,
  teamAccessFor,
  teamAccessOf,
  teamGuard,
} from './accessGuard.js';
import type { Repository, TeamRecord, TeamSummary } from './types.js';

/** Longest team name accepted, counted in characters as a person sees them. */
export const TEAM_NAME_MAX = 64;

/**
 * A team name as typed → the name to store, or why it is refused. Pure.
 *
 * Trimmed, required, at most {@link TEAM_NAME_MAX} characters, and no control
 * characters: the name is shown to every member and in every server's Settings
 * tab, and a newline or a bidi override in it would be a way to spoof what a
 * team is called.
 */
export function parseTeamName(raw: unknown): { name: string } | { error: string } {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) return { error: 'a team name is required' };
  if (Array.from(name).length > TEAM_NAME_MAX) return { error: `a team name can be at most ${TEAM_NAME_MAX} characters` };
  // C0/C1 controls plus the bidi embedding, override and isolate characters —
  // matching control characters is the point, as in eggs.ts.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(name)) {
    return { error: 'a team name cannot contain control characters' };
  }
  return { name };
}

export function createTeamRouter(deps: { repo: Repository }): Router {
  const { repo } = deps;
  const router = Router();

  // The figures beside each name on the Teams page. One team is a handful of
  // reads; a person is in few teams, so this stays per team rather than growing
  // a bespoke aggregate query in both repositories.
  const summarize = async (team: TeamRecord, userId: string): Promise<TeamSummary> => {
    const [members, servers] = await Promise.all([repo.listTeamMembers(team.id), repo.listTeamServers(team.id)]);
    const yourRole = team.ownerId === userId ? 'owner' : (members.find((m) => m.userId === userId)?.role ?? 'viewer');
    return { ...team, memberCount: members.length, serverCount: servers.length, yourRole };
  };

  router.get('/teams', async (req: Request, res: Response) => {
    const userId = principalOf(req).id;
    const teams = await repo.listTeamsForUser(userId);
    res.json(await Promise.all(teams.map((t) => summarize(t, userId))));
  });

  router.post('/teams', async (req: Request, res: Response) => {
    const parsed = parseTeamName(req.body?.name);
    if ('error' in parsed) return res.status(400).json({ error: parsed.error });
    const team = await repo.createTeam({ id: randomUUID(), name: parsed.name, ownerId: principalOf(req).id });
    return res.status(201).json(team);
  });

  // Everything addressing one team is behind the guard, so a route added below
  // is authorized by default and only has to declare which permission it needs.
  // A team the caller does not belong to reads as 404, never 403.
  router.use('/teams/:id', teamGuard(repo));

  router.get('/teams/:id', requireTeamPermission('team.view'), async (req: Request, res: Response) => {
    const { team } = teamAccessOf(req);
    const [members, servers] = await Promise.all([repo.listTeamMembers(team.id), repo.listTeamServers(team.id)]);
    // Every member may see which servers the team holds: membership already
    // grants a role on each of them, so the list tells them nothing new.
    res.json({ ...team, members, servers });
  });

  router.patch(
    '/teams/:id',
    requireTeamPermission('team.rename', 'only the team owner can rename it'),
    async (req: Request, res: Response) => {
      const parsed = parseTeamName(req.body?.name);
      if ('error' in parsed) return res.status(400).json({ error: parsed.error });
      const team = await repo.renameTeam(teamAccessOf(req).team.id, parsed.name);
      if (!team) return res.status(404).json({ error: 'team not found' });
      return res.json(team);
    },
  );

  router.delete(
    '/teams/:id',
    requireTeamPermission('team.delete', 'only the team owner can delete it'),
    async (req: Request, res: Response) => {
      // Servers are detached, never deleted — see the repository.
      await repo.deleteTeam(teamAccessOf(req).team.id);
      res.status(204).end();
    },
  );

  router.post(
    '/teams/:id/members',
    requireTeamPermission('team.members.manage', 'only the team owner can add members'),
    async (req: Request, res: Response) => {
      const { team } = teamAccessOf(req);
      const { email, role } = req.body ?? {};
      if (!isGrantableRole(role)) return res.status(400).json({ error: 'role must be admin, operator or viewer' });

      // Unlike a server invitation, membership needs an existing account: a team
      // grants access to every server the team holds, present and future, so it
      // should not sit waiting on an address nobody has claimed.
      const user = typeof email === 'string' ? await repo.getUserByEmail(email.trim().toLowerCase()) : null;
      if (!user) return res.status(404).json({ error: 'no account with that email — ask them to sign up first' });
      if (user.id === team.ownerId) return res.status(400).json({ error: 'the team owner is already a member' });

      return res.status(201).json(await repo.addTeamMember({ teamId: team.id, userId: user.id, role }));
    },
  );

  router.patch(
    '/teams/:id/members/:userId',
    requireTeamPermission('team.members.manage', 'only the team owner can change roles'),
    async (req: Request, res: Response) => {
      const { team } = teamAccessOf(req);
      if (!isGrantableRole(req.body?.role)) return res.status(400).json({ error: 'role must be admin, operator or viewer' });
      if (!(await repo.getTeamMember(team.id, req.params.userId))) return res.status(404).json({ error: 'member not found' });
      return res.json(await repo.addTeamMember({ teamId: team.id, userId: req.params.userId, role: req.body.role }));
    },
  );

  router.delete(
    '/teams/:id/members/:userId',
    // The owner removes anyone; anyone else may remove only themselves (leave).
    requireTeamPermissionOrSelf(
      'team.members.manage',
      (req) => req.params.userId,
      'only the team owner can remove other members',
    ),
    async (req: Request, res: Response) => {
      await repo.removeTeamMember(teamAccessOf(req).team.id, req.params.userId);
      res.status(204).end();
    },
  );

  return router;
}

/**
 * Attach or detach a server's team. Mounted under the server access guard, and
 * gated on `server.delete` — the strongest permission — because sharing a server
 * with a group is an ownership decision, not day-to-day management.
 */
export function createServerTeamRouter(deps: { repo: Repository }): Router {
  const { repo } = deps;
  const router = Router();

  router.patch('/deployments/:id/team', requirePermission('server.delete'), async (req: Request, res: Response) => {
    const { deployment } = accessOf(req);
    const teamId = req.body?.teamId ?? null;

    if (teamId !== null) {
      if (typeof teamId !== 'string') return res.status(400).json({ error: 'teamId must be a team id or null' });
      // You can only share into a team you are in — otherwise a server could be
      // pushed onto strangers. Same resolution as the guard, since the team is
      // named in the body here rather than the path.
      if (!(await teamAccessFor(repo, teamId, principalOf(req).id))) {
        return res.status(404).json({ error: 'team not found' });
      }
    }

    const config = await repo.getDeploymentConfig(deployment.id);
    if (!config) return res.status(404).json({ error: 'server config not found' });
    await repo.setServerTeam(config.id, teamId);
    return res.json({ deploymentId: deployment.id, teamId });
  });

  return router;
}
