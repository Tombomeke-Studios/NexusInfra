import { Router, type Request, type Response } from 'express';

// Host ports this node's other containers already publish (the panel's own
// servers excepted — the orchestrator tracks those itself, #233).
//
// The panel only knew the ports it handed out, so a server given a port that
// another stack on the same machine already published — Earshot on 8000, say —
// was created and then failed at start with Docker's "port is already
// allocated", reported as a crash. Asking Docker covers every container on the
// machine; a plain process listening on a port is still found only at start.

/** The part of Docker's container list this needs. */
export interface ListedContainer {
  Names?: string[];
  Labels?: Record<string, string>;
  Ports?: { PublicPort?: number; Type?: string; IP?: string }[];
}

export interface HostPortUse {
  port: number;
  protocol: 'tcp' | 'udp';
  /** The container holding it, as `docker ps` names it. */
  container: string;
}

/** Published host ports of running containers that are not one of the panel's servers. */
export function hostPortsInUse(containers: ListedContainer[], serverLabel: string): HostPortUse[] {
  const seen = new Set<string>();
  const out: HostPortUse[] = [];
  for (const c of containers) {
    if (c.Labels && serverLabel in c.Labels) continue;
    const container = (c.Names?.[0] ?? '').replace(/^\//, '') || 'another container';
    for (const p of c.Ports ?? []) {
      if (!p.PublicPort) continue;
      const protocol = p.Type === 'udp' ? 'udp' : 'tcp';
      // Docker lists a port once per address family.
      const key = `${p.PublicPort}/${protocol}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ port: p.PublicPort, protocol, container });
    }
  }
  return out.sort((a, b) => a.port - b.port);
}

/** Internal `GET /ports/in-use`. */
export function createHostPortsRouter(list: () => Promise<HostPortUse[]>): Router {
  const router = Router();
  router.get('/ports/in-use', async (_req: Request, res: Response) => {
    try {
      res.json(await list());
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'could not list containers' });
    }
  });
  return router;
}
