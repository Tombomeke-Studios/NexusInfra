// The built-in reverse proxy, the control plane's half.
//
// Each node can run one Traefik, which the node's agent manages (node-agent
// proxy.ts). Here live the routes — a domain to one of a server's container
// ports — and the per-node settings, and the sync that hands a node its whole
// picture: on every change, when its agent starts (inventory), when a routed
// server starts there, and every few minutes. The agent remembers nothing, so
// a sync that failed heals on the next one.
//
// Administrators only, community edition only, for now: a domain is a name on
// the internet, and who may claim which one is the custom roles' and delegated
// zones' business, later. Certificates come later too — until then HTTPS answers
// with Traefik's own self-signed certificate.

import { Router, type Request, type Response } from 'express';
import { isIP } from 'net';
import { principalOf, requirePlatformAdmin } from './auth.js';
import { ProxyDomainTakenError, type DeploymentDetail, type NodeRecord, type ProxyRouteRecord, type Repository } from './types.js';

/** What "on the LAN" means unless an administrator says otherwise. The agent's proxy.ts holds the same list. */
export const DEFAULT_LAN_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10'];
export const MAX_LAN_RANGES = 32;
/** How often every node with a proxy is handed its picture again. */
export const PROXY_SYNC_EVERY_MS = 5 * 60 * 1000;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A domain as typed → the domain to store, or why it is refused. Pure.
 *
 * Lower-cased and without a trailing dot, so `Shop.Example.com.` and
 * `shop.example.com` are one domain. ASCII only: an internationalised name is
 * entered in its `xn--` form, since two different-looking names that read the
 * same are a way to take over a route. No wildcard and no IP address. The node
 * checks it again — it goes into a Traefik rule.
 */
export function parseDomain(raw: unknown): { domain: string } | { error: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'a domain is required' };
  const domain = raw.trim().toLowerCase().replace(/\.$/, '');
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(domain)) return { error: 'enter an international domain in its xn-- form' };
  if (domain.includes('*')) return { error: 'wildcard domains are not supported' };
  if (isIP(domain)) return { error: 'a route needs a domain name, not an IP address' };
  const labels = domain.split('.');
  if (domain.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l)) || /^[0-9]+$/.test(labels[labels.length - 1])) {
    return { error: 'that is not a valid domain name' };
  }
  return { domain };
}

/** One address range (`192.168.0.0/16`, `fd00::/8`) or a single address. */
export function isCidr(value: string): boolean {
  const [address, bits, ...rest] = value.split('/');
  if (rest.length) return false;
  const family = isIP(address);
  if (!family) return false;
  if (bits === undefined) return true;
  return /^[0-9]{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128);
}

/** A node's LAN ranges as an administrator sent them → to store (null: back to the private ranges), or why not. */
export function parseLanRanges(raw: unknown): { ranges: string[] | null } | { error: string } {
  if (raw === null) return { ranges: null };
  if (!Array.isArray(raw)) return { error: 'lanRanges must be a list of address ranges, or null' };
  const ranges = [...new Set(raw.map((r) => (typeof r === 'string' ? r.trim() : '')).filter(Boolean))];
  if (ranges.length === 0) return { error: 'at least one address range is required' };
  if (ranges.length > MAX_LAN_RANGES) return { error: `at most ${MAX_LAN_RANGES} address ranges` };
  const bad = ranges.find((r) => !isCidr(r));
  if (bad) return { error: `${bad} is not an address range` };
  return { ranges };
}

/** A new route's body → what to store, or why not. LAN only unless said otherwise. */
export function parseRouteInput(body: unknown): { domain: string; containerPort: number; lanOnly: boolean } | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const domain = parseDomain(b.domain);
  if ('error' in domain) return domain;
  const port = typeof b.containerPort === 'string' && /^[0-9]+$/.test(b.containerPort) ? Number(b.containerPort) : b.containerPort;
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) return { error: 'containerPort must be a port number' };
  if (b.lanOnly !== undefined && typeof b.lanOnly !== 'boolean') return { error: 'lanOnly must be true or false' };
  return { domain: domain.domain, containerPort: port as number, lanOnly: b.lanOnly !== false };
}

/** The whole picture one node's agent is handed. */
export interface ProxyState {
  enabled: boolean;
  lanRanges: string[];
  routes: { domain: string; deploymentId: string; containerPort: number; lanOnly: boolean }[];
}

/** What `node` should be doing: the routes of the servers placed on it, only while its proxy is on. Pure. */
export function proxyStateFor(node: NodeRecord, routes: ProxyRouteRecord[], deployments: Pick<DeploymentDetail, 'id' | 'nodeId'>[]): ProxyState {
  const here = new Set(deployments.filter((d) => d.nodeId === node.id).map((d) => d.id));
  return {
    enabled: node.proxyEnabled,
    lanRanges: node.proxyLanRanges ?? DEFAULT_LAN_RANGES,
    routes: node.proxyEnabled
      ? routes.filter((r) => here.has(r.deploymentId)).map((r) => ({ domain: r.domain, deploymentId: r.deploymentId, containerPort: r.containerPort, lanOnly: r.lanOnly }))
      : [],
  };
}

/** How handing a node its picture went. `skipped`: nothing to tell it (no node, or a proxy that was never on). */
export type SyncOutcome = { ok: true; skipped?: boolean; status?: unknown } | { ok: false; error: string };

export interface ProxySyncDeps {
  repo: Repository;
  agentUrlFor: (nodeId: string | null) => Promise<string>;
  agentFetch: (url: string, init?: RequestInit) => Promise<globalThis.Response>;
}

export interface ProxySync {
  /** Hand one node its picture. Never throws: a node that cannot be told is an outcome. */
  syncNode(nodeId: string | null, opts?: { force?: boolean }): Promise<SyncOutcome>;
  /** Every node with its proxy on — the periodic heal. */
  syncAll(): Promise<void>;
  /** What the node's agent says its proxy is doing. */
  status(nodeId: string): Promise<{ reachable: true; status: unknown } | { reachable: false; error: string }>;
}

async function errorOf(r: globalThis.Response): Promise<string> {
  const body = (await r.json().catch(() => ({}))) as { error?: unknown };
  return typeof body.error === 'string' ? body.error : `the node answered ${r.status}`;
}

export function createProxySync(deps: ProxySyncDeps): ProxySync {
  const { repo, agentUrlFor, agentFetch } = deps;

  const syncNode: ProxySync['syncNode'] = async (nodeId, opts = {}) => {
    if (!nodeId) return { ok: true, skipped: true };
    try {
      const node = (await repo.listNodes()).find((n) => n.id === nodeId);
      if (!node) return { ok: true, skipped: true };
      // A node whose proxy was never on is left alone; one being switched off
      // (force) is told, so its Traefik and networks go.
      if (!node.proxyEnabled && !opts.force) return { ok: true, skipped: true };
      const state = proxyStateFor(node, await repo.listProxyRoutes(), await repo.listDeployments());
      const r = await agentFetch(`${await agentUrlFor(nodeId)}/proxy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(state),
        // Pulling Traefik the first time can take a while; a hung node should not hold a request forever.
        signal: AbortSignal.timeout(120_000),
      });
      if (r.status === 404) return { ok: false, error: 'this node’s agent is too old for the reverse proxy — update it' };
      if (!r.ok) return { ok: false, error: await errorOf(r) };
      return { ok: true, status: await r.json().catch(() => null) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'the node could not be reached' };
    }
  };

  return {
    syncNode,
    async syncAll() {
      for (const node of await repo.listNodes()) {
        if (!node.proxyEnabled) continue;
        const outcome = await syncNode(node.id);
        if (!outcome.ok) console.warn(`[orchestrator] reverse proxy on node ${node.id}: ${outcome.error}`);
      }
    },
    async status(nodeId) {
      try {
        const r = await agentFetch(`${await agentUrlFor(nodeId)}/proxy`, { signal: AbortSignal.timeout(8_000) });
        if (r.status === 404) return { reachable: false, error: 'this node’s agent is too old for the reverse proxy — update it' };
        if (!r.ok) return { reachable: false, error: await errorOf(r) };
        return { reachable: true, status: await r.json() };
      } catch (err) {
        return { reachable: false, error: err instanceof Error ? err.message : 'the node could not be reached' };
      }
    },
  };
}

/**
 * `/nodes/:id/proxy` and `/deployments/:id/routes`. Mount after the deployment
 * router, so the per-server access guard has already answered 404 to anyone
 * without access to the server. Every route here is administrators only.
 */
export function createProxyRouter(deps: { repo: Repository; sync: ProxySync }): Router {
  const { repo, sync } = deps;
  const router = Router();
  const findNode = async (id: string) => (await repo.listNodes()).find((n) => n.id === id) ?? null;

  router.get('/nodes/:id/proxy', requirePlatformAdmin, async (req: Request, res: Response) => {
    const node = await findNode(req.params.id);
    if (!node) return res.status(404).json({ error: 'node not found' });
    const here = new Map((await repo.listDeployments()).filter((d) => d.nodeId === node.id).map((d) => [d.id, d.name]));
    const routes = (await repo.listProxyRoutes()).filter((r) => here.has(r.deploymentId)).map((r) => ({ ...r, serverName: here.get(r.deploymentId) ?? null }));
    return res.json({
      enabled: node.proxyEnabled,
      lanRanges: node.proxyLanRanges ?? DEFAULT_LAN_RANGES,
      lanRangesAreDefault: node.proxyLanRanges === null,
      routes,
      agent: await sync.status(node.id),
    });
  });

  router.patch('/nodes/:id/proxy', requirePlatformAdmin, async (req: Request, res: Response) => {
    const node = await findNode(req.params.id);
    if (!node) return res.status(404).json({ error: 'node not found' });
    const { enabled, lanRanges } = req.body ?? {};
    if (enabled !== undefined && typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
    let ranges: string[] | null | undefined;
    if (lanRanges !== undefined) {
      const parsed = parseLanRanges(lanRanges);
      if ('error' in parsed) return res.status(400).json({ error: parsed.error });
      ranges = parsed.ranges;
    }
    const saved = await repo.registerNode({ id: node.id, proxyEnabled: enabled, proxyLanRanges: ranges });
    const outcome = await sync.syncNode(node.id, { force: node.proxyEnabled !== saved.proxyEnabled });
    return res.json({ enabled: saved.proxyEnabled, lanRanges: saved.proxyLanRanges ?? DEFAULT_LAN_RANGES, lanRangesAreDefault: saved.proxyLanRanges === null, sync: outcome });
  });

  router.get('/deployments/:id/routes', requirePlatformAdmin, async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const node = detail.nodeId ? await findNode(detail.nodeId) : null;
    return res.json({
      routes: await repo.listProxyRoutes(detail.id),
      node: node ? { id: node.id, name: node.name, proxyEnabled: node.proxyEnabled } : null,
    });
  });

  router.post('/deployments/:id/routes', requirePlatformAdmin, async (req: Request, res: Response) => {
    const detail = await repo.getDeployment(req.params.id);
    if (!detail) return res.status(404).json({ error: 'deployment not found' });
    const input = parseRouteInput(req.body);
    if ('error' in input) return res.status(400).json({ error: input.error });
    let route: ProxyRouteRecord;
    try {
      route = await repo.createProxyRoute({ deploymentId: detail.id, ...input, createdBy: principalOf(req).id });
    } catch (err) {
      if (err instanceof ProxyDomainTakenError) return res.status(409).json({ error: err.message });
      throw err;
    }
    await repo.appendDeploymentEvent(detail.id, 'route', `${route.domain} now goes to port ${route.containerPort}${route.lanOnly ? ' (LAN only)' : ''}`);
    return res.status(201).json({ route, sync: await sync.syncNode(detail.nodeId) });
  });

  router.delete('/deployments/:id/routes/:routeId', requirePlatformAdmin, async (req: Request, res: Response) => {
    const route = (await repo.listProxyRoutes(req.params.id)).find((r) => r.id === req.params.routeId);
    if (!route) return res.status(404).json({ error: 'route not found' });
    await repo.deleteProxyRoute(route.id);
    await repo.appendDeploymentEvent(route.deploymentId, 'route', `${route.domain} no longer goes to this server`);
    const detail = await repo.getDeployment(route.deploymentId);
    return res.json({ sync: await sync.syncNode(detail?.nodeId ?? null) });
  });

  return router;
}
