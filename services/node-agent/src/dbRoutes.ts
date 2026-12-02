import { Router, type Request, type Response } from 'express';
import type { ContainerRuntime } from './runtime.js';
import { buildDatabaseSpec, isDatabaseEngine, isDatabaseName, pickDatabasePort } from './databases.js';
import { isDeploymentId } from './volumes.js';

// Internal database-provisioning HTTP (#109, #490), reached only via the
// Orchestrator's proxy. Credentials are chosen by the Orchestrator and passed in.
//
// A database is reachable from its server only, by name. Exposing it on a host
// port as well is opt-in per database and per node: the node names the one
// address it may use (`DATABASE_EXPOSE_ADDRESS`, its LAN address), or refuses.

export interface DatabaseRouterOptions {
  /** The address an exposed database is published on; null means this node exposes none. */
  exposeAddress: string | null;
  pickPort?: () => number;
}

/** How many host ports to try when the one picked is already taken. */
const PORT_ATTEMPTS = 3;

export function createDatabaseRouter(runtime: ContainerRuntime, options: DatabaseRouterOptions): Router {
  const router = Router();
  const pickPort = options.pickPort ?? pickDatabasePort;

  router.post('/databases', async (req: Request, res: Response) => {
    const { engine, name, username, password, deploymentId, expose } = req.body ?? {};
    if (!isDatabaseEngine(engine) || !isDatabaseName(name) || !username || !password || typeof deploymentId !== 'string' || !isDeploymentId(deploymentId)) {
      return res.status(400).json({ error: 'engine, name, username, password and deploymentId are required' });
    }
    if (expose === true && !options.exposeAddress) {
      return res.status(409).json({ error: 'this node exposes no databases: set DATABASE_EXPOSE_ADDRESS on its node agent to its LAN address' });
    }

    const attempts = expose === true ? PORT_ATTEMPTS : 1;
    let lastError: unknown;
    for (let i = 0; i < attempts; i++) {
      const exposure = expose === true ? { address: options.exposeAddress as string, hostPort: pickPort() } : null;
      const spec = buildDatabaseSpec({ engine, name, username: String(username), password: String(password), deploymentId, expose: exposure });
      try {
        const containerId = await runtime.startDatabase(spec);
        return res.status(201).json({
          containerId,
          host: spec.alias,
          port: spec.containerPort,
          lan: exposure ? { host: exposure.address, port: exposure.hostPort } : null,
        });
      } catch (err) {
        lastError = err;
        // Only a taken port is worth another try; anything else would fail again.
        if (!/port is already allocated|address already in use/i.test(errorText(err))) break;
      }
    }
    return res.status(400).json({ error: errorText(lastError) });
  });

  router.delete('/databases/:containerId', async (req: Request, res: Response) => {
    try {
      // Only ever a database container: this route used to stop whatever id it was given.
      const outcome = await runtime.removeDatabase(req.params.containerId);
      if (outcome === 'not-a-database') return res.status(404).json({ error: 'no database container with that id' });
      return res.status(204).end();
    } catch (err) {
      return res.status(400).json({ error: errorText(err) });
    }
  });

  return router;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
