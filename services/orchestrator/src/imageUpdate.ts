import { buildEnvelope, type EventEnvelope } from 'shared';
import { startCommandFor } from './startCommand.js';
import type { Repository } from './types.js';
import { RegistryPullError, type EnsureImage } from './registryPull.js';

// Updating a server's image (#239): pull the tag afresh and, if the server is
// running, replace its container with one from the new image. One function for
// the API and the scheduler, so "update weekly" means exactly what the button does.
//
// It stays on the node it is on. An update is not a re-placement: the data is in
// that node's volumes (#324), and moving it is a different, admin-only operation.
//
// A server with a private registry login is pulled first, with the login, over
// the agent's HTTP API (registryPull.ts), in the background; only then does
// `server.update` go out, with `prePulled: true`, since the broker never carries
// a login. A pull that fails leaves the server as it was, and says why.

export const KEY_UPDATE = 'infra.server.update';

export interface UpdateOutcome {
  status: number;
  body: { status?: string; deploymentId?: string; recreate?: boolean; error?: string };
}

export interface ImageUpdateDeps {
  repo: Repository;
  publish: (routingKey: string, envelope: EventEnvelope) => Promise<boolean>;
  /** Pulls with the server's registry login; without it, a server with a login cannot be updated. */
  ensureImage?: EnsureImage;
  /** The agent of a node. */
  agentUrlFor?: (nodeId: string) => Promise<string>;
  /** Runs the pull after the answer (tests await it). */
  runInBackground?: (run: () => Promise<void>) => void;
}

export async function requestImageUpdate(
  deps: ImageUpdateDeps,
  deploymentId: string,
  requestedBy: 'user' | 'schedule',
): Promise<UpdateOutcome> {
  const { repo, publish } = deps;
  const detail = await repo.getDeployment(deploymentId);
  if (!detail) return { status: 404, body: { error: 'deployment not found' } };
  // Mid-placement there is no settled container to replace.
  if (detail.status === 'pending') return { status: 409, body: { error: 'deployment is starting — try again once it has settled' } };
  if (!detail.nodeId) return { status: 409, body: { error: 'deployment has no node to pull on' } };

  const config = await repo.getDeploymentConfig(deploymentId);
  if (!config) return { status: 404, body: { error: 'server config not found' } };

  const withLogin = Boolean(config.registryCredentialId);
  if (withLogin && (!deps.ensureImage || !deps.agentUrlFor)) {
    return { status: 409, body: { error: 'this server pulls with a registry login, which this panel cannot use right now' } };
  }

  const recreate = detail.status === 'running';
  await repo.appendDeploymentEvent(
    deploymentId,
    'update-requested',
    `image update requested by ${requestedBy}: pull ${config.dockerImage}${recreate ? ' and recreate the container' : ''}`,
  );
  const nodeId = detail.nodeId;
  const send = (prePulled: boolean) =>
    publish(
      KEY_UPDATE,
      buildEnvelope('orchestrator', {
        type: 'server.update',
        payload: { ...startCommandFor(config, deploymentId, nodeId), recreate, ...(prePulled ? { prePulled: true } : {}) },
      }),
    );
  if (!withLogin) {
    await send(false);
  } else {
    const run = deps.runInBackground ?? ((job: () => Promise<void>) => void job().catch((err) => console.error('[orchestrator] image update crashed:', err)));
    run(async () => {
      try {
        await deps.ensureImage!({ agentUrl: await deps.agentUrlFor!(nodeId), deploymentId, image: config.dockerImage, registryCredentialId: config.registryCredentialId, force: true });
      } catch (err) {
        const reason = err instanceof RegistryPullError ? err.message : 'the image could not be pulled';
        await repo.appendDeploymentEvent(deploymentId, 'update-failed', `image update failed, the server is unchanged: ${reason}`);
        return;
      }
      await send(true);
    });
  }
  return { status: 202, body: { status: 'updating', deploymentId, recreate } };
}
