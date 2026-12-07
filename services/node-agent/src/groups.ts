import { Router, type Request, type Response } from 'express';
import { isGroupId, isServiceName, type RunOptions } from 'shared';

// Container groups, the agent's half. A group's members share one bridge
// network on this node (`nexusinfra-grp-<groupId>`, shared runOptions.ts), each
// under its service name, so `db` is a hostname the others can use. Members
// join on every start (runtime.start); these routes join a container that is
// already running, take one out, and remove the network with its group.

/** Labels a group's network with its group, so nothing else is ever taken for it. */
export const GROUP_LABEL = 'nexusinfra.group';

const NS_PER_SEC = 1_000_000_000;

/** Docker's container-create fields for a server's run options; only what is set. */
export function dockerRunConfig(run: RunOptions | undefined): {
  Cmd?: string[];
  Entrypoint?: string[];
  User?: string;
  WorkingDir?: string;
  Healthcheck?: { Test: string[]; Interval?: number; Timeout?: number; Retries?: number; StartPeriod?: number };
} {
  if (!run) return {};
  const check = run.healthcheck;
  return {
    ...(run.command ? { Cmd: run.command } : {}),
    ...(run.entrypoint ? { Entrypoint: run.entrypoint } : {}),
    ...(run.user ? { User: run.user } : {}),
    ...(run.workingDir ? { WorkingDir: run.workingDir } : {}),
    ...(check
      ? {
          Healthcheck: {
            Test: check.test,
            ...(check.intervalSec !== undefined ? { Interval: check.intervalSec * NS_PER_SEC } : {}),
            ...(check.timeoutSec !== undefined ? { Timeout: check.timeoutSec * NS_PER_SEC } : {}),
            ...(check.retries !== undefined ? { Retries: check.retries } : {}),
            ...(check.startPeriodSec !== undefined ? { StartPeriod: check.startPeriodSec * NS_PER_SEC } : {}),
          },
        }
      : {}),
  };
}

/** What Docker's `health_status: …` event action says, or null for anything else. */
export function healthFromAction(action: string | undefined): 'starting' | 'healthy' | 'unhealthy' | null {
  const match = /^health_status:\s*(starting|healthy|unhealthy)$/.exec(action ?? '');
  return match ? (match[1] as 'starting' | 'healthy' | 'unhealthy') : null;
}

/** Apart from ContainerRuntime, as ProxyRuntime is, so its many fakes need not grow it. */
export interface GroupRuntime {
  /** Connect a container to its group's network (made if missing) under `alias`; `no-container` when it is gone. */
  joinGroup(groupId: string, containerId: string, alias: string): Promise<'joined' | 'no-container'>;
  /** Take a container off its group's network; nothing to do is not an error. */
  leaveGroup(groupId: string, containerId: string): Promise<void>;
  /** Remove a group's network, disconnecting whatever is still on it. */
  removeGroup(groupId: string): Promise<void>;
}

const CONTAINER_ID = /^[a-f0-9]{12,64}$/;

export function createGroupRouter(runtime: GroupRuntime): Router {
  const router = Router();

  router.put('/groups/:groupId/members/:containerId', async (req: Request, res: Response) => {
    const { groupId, containerId } = req.params;
    const alias = req.body?.alias;
    if (!isGroupId(groupId) || !CONTAINER_ID.test(containerId)) return res.status(400).json({ error: 'not a group or container id' });
    if (!isServiceName(alias)) return res.status(400).json({ error: 'alias must be a service name (a DNS label)' });
    try {
      const outcome = await runtime.joinGroup(groupId, containerId, alias);
      if (outcome === 'no-container') return res.status(404).json({ error: 'no such container' });
      return res.status(204).end();
    } catch (err) {
      return res.status(500).json({ error: errorText(err) });
    }
  });

  router.delete('/groups/:groupId/members/:containerId', async (req: Request, res: Response) => {
    const { groupId, containerId } = req.params;
    if (!isGroupId(groupId) || !CONTAINER_ID.test(containerId)) return res.status(400).json({ error: 'not a group or container id' });
    try {
      await runtime.leaveGroup(groupId, containerId);
      return res.status(204).end();
    } catch (err) {
      return res.status(500).json({ error: errorText(err) });
    }
  });

  router.delete('/groups/:groupId', async (req: Request, res: Response) => {
    if (!isGroupId(req.params.groupId)) return res.status(400).json({ error: 'not a group id' });
    try {
      await runtime.removeGroup(req.params.groupId);
      return res.status(204).end();
    } catch (err) {
      return res.status(500).json({ error: errorText(err) });
    }
  });

  return router;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
