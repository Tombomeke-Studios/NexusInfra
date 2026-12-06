import { Router, type Request, type Response } from 'express';
import { entryPortClash, tcpEntryPorts, parseProxyState, type ProxyPorts } from './proxy.js';
import { ProxyPortTakenError, type ProxyRuntime } from './runtime.js';
import type { HostAddressWatcher } from './hostAddress.js';

// The built-in reverse proxy's internal HTTP (proxy.ts), reached only through
// the orchestrator. The orchestrator sends the whole picture every time — on
// a change, when this agent starts, and every few minutes — so the node never
// has to remember anything itself, and a missed sync heals on the next one.

export interface ProxyRouterOptions {
  /** The node's proxy ports, or why its settings are unusable (`PROXY_HTTP_PORT`/`PROXY_HTTPS_PORT`/`PROXY_FORWARD_PORT`). */
  ports: ProxyPorts | { problem: string };
  /** The machine's own address, detected; absent in tests that do not care. */
  hostAddress?: HostAddressWatcher;
}

export function createProxyRouter(runtime: ProxyRuntime, options: ProxyRouterOptions): Router {
  const router = Router();
  // One change at a time: two syncs interleaving would each remove the other's networks.
  let queue: Promise<unknown> = Promise.resolve();

  router.get('/proxy', async (_req: Request, res: Response) => {
    try {
      const [status, hostAddress] = await Promise.all([runtime.proxyStatus(), options.hostAddress?.current() ?? Promise.resolve(null)]);
      return res.json({
        ...status,
        configuredPorts: 'problem' in options.ports ? null : options.ports,
        problem: 'problem' in options.ports ? options.ports.problem : null,
        hostAddress,
      });
    } catch (err) {
      return res.status(502).json({ error: (err as Error).message });
    }
  });

  router.put('/proxy', async (req: Request, res: Response) => {
    const parsed = parseProxyState(req.body);
    if ('error' in parsed) return res.status(400).json({ error: parsed.error });
    const ports = options.ports;
    if (parsed.state.role !== 'off' && 'problem' in ports) return res.status(409).json({ error: `this node's proxy settings are wrong: ${ports.problem}` });
    // Before anything changes: Traefik made again with a port it cannot take would take every domain down with it.
    const clash = parsed.state.role === 'entry' && !('problem' in ports) ? entryPortClash(tcpEntryPorts(parsed.state), ports) : null;
    if (clash) return res.status(409).json({ error: clash });

    const run = queue.then(() => runtime.applyProxy(parsed.state, ports as ProxyPorts));
    queue = run.catch(() => undefined);
    try {
      return res.json(await run);
    } catch (err) {
      if (err instanceof ProxyPortTakenError) return res.status(409).json({ error: err.message });
      return res.status(502).json({ error: (err as Error).message });
    }
  });

  return router;
}
