// Container groups, the pure half: names, start order and what a group's state
// reads as. A group is servers on one node that reach each other by service
// name (the agent's group network), start in order and stop together. It has
// no permissions of its own: acting on it needs that permission on every member.

import { hasHealthcheck, isServiceName, type RunOptions } from 'shared';
import type { DeploymentStatus, HealthStatus, StartAfterEntry } from './types.js';

export const GROUP_NAME_MAX = 64;
/** At most this many members one member waits for. */
export const MAX_START_AFTER = 20;
/** How long one step of a group's start waits for its member, by default. */
export const DEFAULT_STEP_TIMEOUT_MS = 120_000;

export function parseGroupName(raw: unknown): { name: string } | { error: string } {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) return { error: 'a group name is required' };
  if (Array.from(name).length > GROUP_NAME_MAX) return { error: `a group name can be at most ${GROUP_NAME_MAX} characters` };
  // C0/C1 controls plus the bidi embedding, override and isolate characters, as a team name.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/.test(name)) return { error: 'a group name cannot contain control characters' };
  return { name };
}

export function parseServiceName(raw: unknown): { serviceName: string } | { error: string } {
  const value = typeof raw === 'string' ? raw.trim() : raw;
  if (!isServiceName(value)) {
    return { error: 'a service name is its hostname in the group: lower-case letters, digits and dashes, at most 63, not starting or ending with a dash' };
  }
  return { serviceName: value };
}

/**
 * Which members one member starts after. A bare service name means "once it
 * runs"; `{ service, condition: 'healthy' }` waits for its healthcheck.
 */
export function parseStartAfter(raw: unknown): { startAfter: StartAfterEntry[] } | { error: string } {
  if (raw === undefined || raw === null) return { startAfter: [] };
  if (!Array.isArray(raw)) return { error: 'startAfter must be a list of service names' };
  if (raw.length > MAX_START_AFTER) return { error: `a member waits for at most ${MAX_START_AFTER} others` };
  const entries: StartAfterEntry[] = [];
  for (const item of raw) {
    const entry = typeof item === 'string' ? { service: item, condition: 'started' } : (item as { service?: unknown; condition?: unknown } | null);
    if (!entry || !isServiceName(entry.service)) return { error: 'startAfter names members by their service names' };
    const condition = entry.condition ?? 'started';
    if (condition !== 'started' && condition !== 'healthy') return { error: "a startAfter condition is 'started' or 'healthy'" };
    if (!entries.some((e) => e.service === entry.service)) entries.push({ service: entry.service as string, condition });
  }
  return { startAfter: entries };
}

/** What the start order needs to know of one member. */
export interface OrderMember {
  id: string;
  serviceName: string | null;
  startAfter: StartAfterEntry[];
}

/**
 * The order a group starts in: every member after the ones it names, members
 * that wait for nothing by name. A name no member has (one that left) is no
 * wait at all. A cycle cannot be started, and is named.
 */
export function startOrder(members: OrderMember[]): { ok: true; order: string[] } | { ok: false; cycle: string[] } {
  const byName = new Map(members.filter((m) => m.serviceName).map((m) => [m.serviceName as string, m]));
  const waitsFor = new Map(members.map((m) => [m.id, m.startAfter.map((e) => byName.get(e.service)?.id).filter((id): id is string => Boolean(id) && id !== m.id)]));
  const label = (m: OrderMember) => m.serviceName ?? m.id;
  const sorted = [...members].sort((a, b) => label(a).localeCompare(label(b)));
  const done = new Set<string>();
  const order: string[] = [];
  while (order.length < members.length) {
    const next = sorted.find((m) => !done.has(m.id) && (waitsFor.get(m.id) ?? []).every((id) => done.has(id)));
    if (!next) {
      return { ok: false, cycle: sorted.filter((m) => !done.has(m.id)).map(label) };
    }
    done.add(next.id);
    order.push(next.id);
  }
  return { ok: true, order };
}

/** What a member's start step waits for: healthy when anyone waits for it to be, else running. */
export function readinessFor(member: OrderMember, members: OrderMember[]): 'started' | 'healthy' {
  if (!member.serviceName) return 'started';
  return members.some((m) => m.startAfter.some((e) => e.service === member.serviceName && e.condition === 'healthy')) ? 'healthy' : 'started';
}

/**
 * Why a member's new start order cannot be: a name no other member has, itself,
 * waiting for health from a member without a healthcheck, or a cycle.
 */
export function startAfterProblem(
  member: { id: string; serviceName: string },
  startAfter: StartAfterEntry[],
  others: Array<OrderMember & { run: RunOptions }>
): string | null {
  for (const entry of startAfter) {
    if (entry.service === member.serviceName) return `${member.serviceName} cannot wait for itself`;
    const target = others.find((o) => o.id !== member.id && o.serviceName === entry.service);
    if (!target) return `no member of this group is called ${entry.service}`;
    if (entry.condition === 'healthy' && !hasHealthcheck(target.run)) return `${entry.service} has no healthcheck, so nothing can wait for it to be healthy — wait for it to start, or give it one`;
  }
  const members = [...others.filter((o) => o.id !== member.id), { ...member, startAfter }];
  const order = startOrder(members);
  return order.ok ? null : `that start order is a cycle: ${order.cycle.join(', ')}`;
}

export type GroupStatus = 'empty' | 'running' | 'partial' | 'stopped';

/** Running when every member runs, stopped when none does, partial in between. */
export function groupStatus(members: Array<{ status: DeploymentStatus }>): GroupStatus {
  if (!members.length) return 'empty';
  const up = members.filter((m) => m.status === 'running' || m.status === 'pending').length;
  if (up === 0) return 'stopped';
  return up === members.length && members.every((m) => m.status === 'running') ? 'running' : 'partial';
}

/** Whether a member is as far as its start step waits for. */
export function isReady(member: { status: DeploymentStatus; health: HealthStatus | null }, readiness: 'started' | 'healthy'): boolean {
  return member.status === 'running' && (readiness === 'started' || member.health === 'healthy');
}
