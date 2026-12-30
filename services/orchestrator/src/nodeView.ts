import type { Principal } from './auth.js';
import { holdsPlatformPermission } from './platform.js';

/**
 * What a node answer shows to whom.
 *
 * Every signed-in account used to get each node's whole record, so any account —
 * a hosted customer included — could read the fleet's internal addresses
 * (`ipAddress`, `agentUrl`) and how each node is reached. Placing and sizing a
 * server needs none of that.
 *
 * Both views are allowlists on purpose: a field added to the node record later
 * stays out of every answer until someone decides who should see it.
 */
const MEMBER_FIELDS = [
  'id',
  'name',
  'location',
  'lastHeartbeat',
  'cpuPercent',
  'cpuCores',
  'ramUsedMb',
  'ramTotalMb',
  'diskUsedGb',
  'diskTotalGb',
  // The cards and how busy they are, like CPU and RAM: they help choose a node.
  'gpus',
  'maintenance',
  'portRangeStart',
  'portRangeEnd',
  'health',
  'capacity',
] as const;

/**
 * Where a machine is and how it is reached — `nodes.network`: its address, its
 * agent's URL, whether the control plane dials it or it dials in (and whether
 * that link is up), whether it has an agent token of its own (#582, never the
 * token), and its part in the reverse proxy with the address the
 * other proxies use.
 */
const NETWORK_FIELDS = ['ipAddress', 'agentUrl', 'connection', 'linked', 'agentToken', 'agentCa', 'proxyRole', 'proxyAddress', 'proxyLanRanges'] as const;

function pick(node: Record<string, unknown>, fields: readonly string[], into: Record<string, unknown> = {}): Record<string, unknown> {
  for (const field of fields) if (field in node) into[field] = node[field];
  return into;
}

/** A node as an account that does not administer the panel sees it. */
export function memberNodeView(node: Record<string, unknown>): Record<string, unknown> {
  return pick(node, MEMBER_FIELDS);
}

/** What the caller may see of the nodes beyond the member view. */
export interface NodeSight {
  /** `nodes.view`: the node pages for administrators (ports held on a node, by server). */
  view: boolean;
  /** `nodes.stats`: resource history and disk use per server. */
  stats: boolean;
  /** `nodes.network`: the fields in `NETWORK_FIELDS`. */
  network: boolean;
}

/**
 * The caller's node permissions. `nodes.stats` and `nodes.network` add to
 * `nodes.view` and count only with it (the role table already drops them
 * otherwise). For an API token all three need the `admin` scope (#228) — a
 * deploy token has no use for the fleet's addresses.
 */
export function nodeSightOf(principal: Principal): NodeSight {
  const view = holdsPlatformPermission(principal, 'nodes.view');
  return {
    view,
    stats: view && holdsPlatformPermission(principal, 'nodes.stats'),
    network: view && holdsPlatformPermission(principal, 'nodes.network'),
  };
}

/** A node as `sight` may see it: the member view, plus where it is with `nodes.network`. */
export function nodeViewFor(node: Record<string, unknown>, sight: NodeSight): Record<string, unknown> {
  const view = memberNodeView(node);
  return sight.network ? pick(node, NETWORK_FIELDS, view) : view;
}
