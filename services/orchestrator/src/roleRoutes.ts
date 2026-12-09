// Platform roles over HTTP: the list the Accounts page shows, and making,
// editing and deleting a role. The rules are platformRoles.ts; this is the
// wiring — and after every change the process's role table is read again
// (`loadRoleTable`), so the change applies on the next request.

import { Router, type NextFunction, type Request, type Response } from 'express';
import { isHosted } from 'shared';
import { principalOf, requirePlatformPermission } from './auth.js';
import {
  PERMISSION_INFO,
  PLATFORM_PERMISSIONS,
  activeRoleTable,
  canOnPlatform,
  holdsPlatformPermission,
  isBuiltInRole,
  isLockedRole,
  loadRoleTable,
  type PlatformPermission,
  type RoleTable,
} from './platform.js';
import {
  MAX_CUSTOM_ROLES,
  defaultRoleProblem,
  forbiddenPermissions,
  parsePermissions,
  roleChangeProblem,
  roleDeleteProblem,
  roleNameProblem,
  slugFor,
} from './platformRoles.js';
import type { Repository, UserRecord } from './types.js';

export interface RoleRouterDeps {
  repo: Repository;
  /** The edition decides what the default role may hold; the process's when absent. */
  hosted?: boolean;
}

/** `accounts.view` or `roles.manage`: whoever sees the Accounts page, or edits roles. */
function requireRoleViewer(req: Request, res: Response, next: NextFunction): void {
  const principal = principalOf(req);
  if (holdsPlatformPermission(principal, 'accounts.view') || holdsPlatformPermission(principal, 'roles.manage')) return next();
  res.status(403).json({ error: 'your account may not do this', permission: 'accounts.view' });
}

// Every role write — create, edit, delete, a new default — runs one at a time
// in this process. Each checks the table and then writes; two at once could
// each pass against the table before the other's write (on hosted: one gives
// a role account administration while the other makes it the default). The
// orchestrator is one process, so a queue here is the whole guard.
let roleWrites: Promise<unknown> = Promise.resolve();

/** Run `work` after every role write queued before it; a failed one does not stop the queue. */
export function oneRoleWriteAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = roleWrites.then(work, work);
  roleWrites = run.catch(() => undefined);
  return run;
}

export function createRoleRouter(deps: RoleRouterDeps): Router {
  const { repo } = deps;
  const hosted = deps.hosted ?? isHosted();
  const router = Router();

  /** Read the roles again, whatever happened — a half-done change must not leave a stale table. */
  const reload = () => loadRoleTable(repo).catch((err: unknown) => console.warn('[orchestrator] could not read the platform roles:', err instanceof Error ? err.message : err));

  function view(role: { slug: string; name: string; permissions: readonly PlatformPermission[] }, accounts: number, actor: string, manages: boolean, table: RoleTable) {
    const editable = manages && !isLockedRole(role.slug) && role.permissions.every((p) => canOnPlatform(actor, p, table));
    return {
      slug: role.slug,
      name: role.name,
      builtIn: isBuiltInRole(role.slug),
      locked: isLockedRole(role.slug),
      permissions: role.permissions,
      accounts,
      editable,
      deletable: editable && !isBuiltInRole(role.slug) && role.slug !== table.defaultRole,
      // What this role can never be given here (the default role on hosted).
      forbidden: forbiddenPermissions(role.slug, hosted, table),
      // Whether every new account gets it, and whether the caller may make it so.
      isDefault: role.slug === table.defaultRole,
      canMakeDefault: manages && role.slug !== table.defaultRole && !defaultRoleProblem({ actor, slug: role.slug, hosted, table }),
    };
  }

  async function accountsWith(slug: string): Promise<UserRecord[]> {
    return (await repo.listUsers()).filter((u) => u.platformRole === slug);
  }

  /** How many servers these accounts own — a role that cannot own servers is not given to them. */
  async function serversOwnedBy(accounts: readonly UserRecord[]): Promise<number> {
    let owned = 0;
    for (const u of accounts) owned += (await repo.accountHoldings(u.id)).serverIds.length;
    return owned;
  }

  /**
   * Every role with how many accounts have it and what the caller may do to
   * it, and every permission with its group and words — the panel keeps no
   * copy of either.
   */
  router.get('/roles', requireRoleViewer, async (req: Request, res: Response) => {
    const actor = principalOf(req);
    const table = activeRoleTable();
    const manages = holdsPlatformPermission(actor, 'roles.manage', table);
    const counts = new Map<string, number>();
    for (const u of await repo.listUsers()) counts.set(u.platformRole, (counts.get(u.platformRole) ?? 0) + 1);
    res.json({
      permissions: PLATFORM_PERMISSIONS.map((id) => ({ id, ...PERMISSION_INFO[id] })),
      roles: [...table.values()].map((r) => view(r, counts.get(r.slug) ?? 0, actor.platformRole, manages, table)),
      canCreate: manages && [...table.keys()].filter((s) => !isBuiltInRole(s)).length < MAX_CUSTOM_ROLES,
      defaultRole: table.defaultRole,
    });
  });

  /**
   * Make a role the one every new account gets (`{ "slug": "…" }`). One
   * stored row names it, so two changes at once leave the later one — never
   * two defaults, never none. Accounts that exist keep their roles.
   */
  router.put('/roles/default', requirePlatformPermission('roles.manage'), (req: Request, res: Response) =>
    oneRoleWriteAtATime(async () => {
      const actor = principalOf(req);
      // Read inside the queue: the write before this one may have changed it.
      await reload();
      const table = activeRoleTable();
      const slug = typeof req.body?.slug === 'string' ? req.body.slug : '';
      const refused = defaultRoleProblem({ actor: actor.platformRole, slug, hosted, table });
      if (refused) return res.status(refused.status).json({ error: refused.error });

      if (slug !== table.defaultRole) {
        let set: boolean;
        try {
          set = await repo.setDefaultPlatformRole(slug);
        } finally {
          await reload();
        }
        if (!set) return res.status(404).json({ error: 'role not found' });
      }
      const now = activeRoleTable();
      const role = now.get(slug);
      if (!role) return res.status(404).json({ error: 'role not found' });
      return res.json(view(role, (await accountsWith(slug)).length, actor.platformRole, true, now));
    })
  );

  router.post('/roles', requirePlatformPermission('roles.manage'), (req: Request, res: Response) =>
    oneRoleWriteAtATime(async () => {
      const actor = principalOf(req);
      // Read inside the queue: the write before this one may have changed it.
      await reload();
      const table = activeRoleTable();
      const body = (req.body ?? {}) as { name?: unknown; permissions?: unknown };
      const nameProblem = roleNameProblem(body.name, table);
      if (nameProblem) return res.status(nameProblem.endsWith('exists') ? 409 : 400).json({ error: nameProblem });
      const parsed = parsePermissions(body.permissions ?? []);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      const refused = roleChangeProblem({ actor: actor.platformRole, slug: null, permissions: parsed.permissions, hosted, table });
      if (refused) return res.status(refused.status).json({ error: refused.error });
      if ([...table.keys()].filter((s) => !isBuiltInRole(s)).length >= MAX_CUSTOM_ROLES) {
        return res.status(409).json({ error: `at most ${MAX_CUSTOM_ROLES} roles besides the built-in ones` });
      }

      const name = (body.name as string).trim();
      const slug = slugFor(name, table.keys());
      try {
        await repo.createPlatformRole({ slug, name, permissions: parsed.permissions });
      } catch (err) {
        await reload();
        // Another request made a role with the same slug in between.
        if (activeRoleTable().has(slug)) return res.status(409).json({ error: 'a role with that name exists' });
        throw err;
      }
      await reload();
      const now = activeRoleTable();
      return res.status(201).json(view(now.get(slug) ?? { slug, name, permissions: parsed.permissions }, 0, actor.platformRole, true, now));
    })
  );

  /**
   * Rename a role or replace its permissions. Built-in names stay; owner and
   * admin cannot change at all. Applies to every account with the role on its
   * next request.
   */
  router.patch('/roles/:slug', requirePlatformPermission('roles.manage'), (req: Request, res: Response) =>
    oneRoleWriteAtATime(async () => {
      const actor = principalOf(req);
      // Read inside the queue: the write before this one may have changed it.
      await reload();
      const table = activeRoleTable();
      const role = table.get(req.params.slug);
      if (!role) return res.status(404).json({ error: 'role not found' });
      const body = (req.body ?? {}) as { name?: unknown; permissions?: unknown };

      let name: string | undefined;
      if (body.name !== undefined && (typeof body.name !== 'string' || body.name.trim() !== role.name)) {
        if (isBuiltInRole(role.slug)) return res.status(400).json({ error: 'a built-in role keeps its name' });
        const problem = roleNameProblem(body.name, table, role.slug);
        if (problem) return res.status(problem.endsWith('exists') ? 409 : 400).json({ error: problem });
        name = (body.name as string).trim();
      }
      let permissions: PlatformPermission[] | undefined;
      if (body.permissions !== undefined) {
        const parsed = parsePermissions(body.permissions);
        if (!parsed.ok) return res.status(400).json({ error: parsed.error });
        permissions = parsed.permissions;
      }
      const refused = roleChangeProblem({ actor: actor.platformRole, slug: role.slug, permissions: permissions ?? role.permissions, hosted, table });
      if (refused) return res.status(refused.status).json({ error: refused.error });

      const holders = await accountsWith(role.slug);
      if (permissions && !permissions.includes('servers.create') && role.permissions.includes('servers.create')) {
        // Servers would be held by accounts that may not own them.
        const owned = await serversOwnedBy(holders);
        if (owned) return res.status(409).json({ error: `accounts with this role own ${owned} server${owned === 1 ? '' : 's'}; transfer them first`, servers: owned });
      }

      try {
        await repo.updatePlatformRole(role.slug, { ...(name !== undefined ? { name } : {}), ...(permissions ? { permissions } : {}) });
      } finally {
        await reload();
      }
      // A webhook made while the role could reach private addresses keeps that only while it still may.
      if (permissions && !permissions.includes('notify.privateWebhooks')) {
        for (const u of holders) await repo.restrictUserWebhooks(u.id);
      }
      const now = activeRoleTable();
      return res.json(view(now.get(role.slug) ?? role, holders.length, actor.platformRole, true, now));
    })
  );

  /**
   * Delete a role. Its accounts move to `replacement` (the default role unless
   * named) in the same transaction, so none is left pointing at a role that
   * is gone. The default role itself is refused until another is chosen.
   */
  router.delete('/roles/:slug', requirePlatformPermission('roles.manage'), (req: Request, res: Response) =>
    oneRoleWriteAtATime(async () => {
      const actor = principalOf(req);
      // Read inside the queue: the write before this one may have changed it.
      await reload();
      const table = activeRoleTable();
      const role = table.get(req.params.slug);
      if (!role) return res.status(404).json({ error: 'role not found' });
      const replacement = typeof req.body?.replacement === 'string' && req.body.replacement ? req.body.replacement : table.defaultRole;
      const refused = roleDeleteProblem({ actor: actor.platformRole, slug: role.slug, replacement, table });
      if (refused) return res.status(refused.status).json({ error: refused.error });

      const holders = await accountsWith(role.slug);
      if (!canOnPlatform(replacement, 'servers.create', table)) {
        const owned = await serversOwnedBy(holders);
        if (owned) return res.status(409).json({ error: `accounts with this role own ${owned} server${owned === 1 ? '' : 's'}; pick a role that may own servers`, servers: owned });
      }

      let moved: { accountIds: string[] } | null | 'is-default';
      try {
        moved = await repo.deletePlatformRole(role.slug, replacement);
      } finally {
        await reload();
      }
      if (!moved) return res.status(404).json({ error: 'role not found' });
      if (moved === 'is-default') return res.status(409).json({ error: 'new accounts get this role; make another role the default first' });
      if (!canOnPlatform(replacement, 'notify.privateWebhooks')) {
        for (const id of moved.accountIds) await repo.restrictUserWebhooks(id);
      }
      return res.json({ accountsMoved: moved.accountIds.length });
    })
  );

  return router;
}
