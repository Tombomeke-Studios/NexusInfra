import { scopeAllowsAdmin } from './apiTokens.js';
import type { Principal } from './auth.js';

/**
 * What `GET /nodes` shows to whom.
 *
 * Every signed-in account used to get each node's whole record, so any account —
 * a hosted customer included — could read the fleet's internal addresses
 * (`ipAddress`, `agentUrl`) and how each node is reached. Placing and sizing a
 * server needs none of that.
 *
 * The member view is an allowlist on purpose: a field added to the node record
 * later stays out of it until someone decides members should see it.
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

/** A node as an account that does not administer the panel sees it. */
export function memberNodeView(node: Record<string, unknown>): Record<string, unknown> {
  const view: Record<string, unknown> = {};
  for (const field of MEMBER_FIELDS) if (field in node) view[field] = node[field];
  return view;
}

/**
 * Whether the caller sees nodes whole. The same test `requirePlatformAdmin`
 * applies: a platform owner or admin, and for an API token only one holding the
 * `admin` scope (#228) — a deploy token has no use for the fleet's addresses.
 */
export function seesFullNodes(principal: Principal): boolean {
  if (principal.platformRole !== 'owner' && principal.platformRole !== 'admin') return false;
  return !principal.scopes || scopeAllowsAdmin(principal.scopes);
}
