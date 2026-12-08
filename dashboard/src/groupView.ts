import type { ContainerStats, GroupMember, GroupRunState, HealthStatus, Healthcheck, RunOptions, ServerGroup, StartAfterEntry } from './api';

// Container groups' wording and small forms, pure (components/ServerGroups.tsx,
// pages/GroupDetail.tsx, the run options card on a server's Settings).

/** "3/4 running" — pending counts as not yet. */
export function runningCount(group: Pick<ServerGroup, 'members'>): string {
  const up = group.members.filter((m) => m.status === 'running').length;
  return `${up}/${group.members.length} running`;
}

/** The members in the order a group start takes them: after what they wait for, the rest by name. */
export function inStartOrder(members: GroupMember[]): GroupMember[] {
  const byName = new Map(members.filter((m) => m.serviceName).map((m) => [m.serviceName as string, m.id]));
  const label = (m: GroupMember) => m.serviceName ?? m.name;
  const rest = [...members].sort((a, b) => label(a).localeCompare(label(b)));
  const done = new Set<string>();
  const out: GroupMember[] = [];
  while (rest.length) {
    const i = rest.findIndex((m) => m.startAfter.every((e) => { const id = byName.get(e.service); return !id || id === m.id || done.has(id); }));
    // A cycle (the API refuses to start one): the rest by name, so the list still shows everyone.
    const [next] = rest.splice(i === -1 ? 0 : i, 1);
    done.add(next.id);
    out.push(next);
  }
  return out;
}

/** `db is healthy, cache starts` — a start order in words, as the dropdowns say it. */
export function describeStartAfter(entries: StartAfterEntry[]): string {
  return entries.map((e) => (e.condition === 'healthy' ? `${e.service} is healthy` : `${e.service} starts`)).join(', ');
}

/** Host → container ports, compact: `8080→80, 25565→25565/udp`. */
export function portsLabel(ports: Record<string, string> | undefined): string {
  const entries = Object.entries(ports ?? {});
  return entries.length ? entries.map(([host, container]) => (host === container ? host : `${host}→${container}`)).join(', ') : '';
}

export function healthLabel(health: HealthStatus | null | undefined): string {
  return health ?? '';
}

/** What the last group run did, in one line; null when there is nothing to say. */
export function runLine(run: GroupRunState | null): string | null {
  if (!run) return null;
  const [verb, noun] = { start: ['Starting', 'Start'], stop: ['Stopping', 'Stop'], restart: ['Restarting', 'Restart'], restore: ['Restoring', 'Restore'] }[run.action];
  if (run.state === 'running') return run.step ? `${verb}: ${run.step}…` : `${verb}…`;
  if (run.state === 'failed') return `${noun} stopped: ${run.error ?? 'failed'}`;
  return null;
}

export type GroupTab = 'servers' | 'stats' | 'logs' | 'backups' | 'schedules' | 'environment';

/** The group page's tabs the caller may open, in order; the API's `allowed` decides. */
export function groupTabs(group: Pick<ServerGroup, 'allowed' | 'envKeys' | 'members'>): GroupTab[] {
  const { allowed } = group;
  const has = group.members.length > 0;
  return [
    'servers' as const,
    ...(has && allowed.stats ? (['stats'] as const) : []),
    ...(has && allowed.logs ? (['logs'] as const) : []),
    ...(has && allowed.backups ? (['backups'] as const) : []),
    ...(allowed.schedules ? (['schedules'] as const) : []),
    // Names for anyone who sees the group; values and changes with edit.
    ...(allowed.edit || (group.envKeys?.length ?? 0) > 0 ? (['environment'] as const) : []),
  ];
}

/** A member's hostname rule, as the API has it. */
export const SERVICE_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A suggested hostname from a server's name: `My Postgres DB` → `my-postgres-db`. */
export function suggestServiceName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');
}

/**
 * Split a command line into arguments: spaces separate, quotes keep together,
 * a backslash escapes the next character.
 */
export function splitArgs(text: string): string[] | { error: string } {
  const out: string[] = [];
  let current = '';
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < text.length) current += text[++i];
      else current += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === '\\' && i + 1 < text.length) {
      current += text[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has) out.push(current);
      current = '';
      has = false;
    } else {
      current += c;
      has = true;
    }
  }
  if (quote) return { error: 'a quote is not closed' };
  if (has) out.push(current);
  return out;
}

/** The other way round, quoting what needs it. */
export function joinArgs(args: string[] | undefined): string {
  return (args ?? []).map((a) => (a === '' || /[\s"'\\]/.test(a) ? `'${a.replace(/'/g, `'"'"'`)}'` : a)).join(' ');
}

/** The run options card's fields, as text. */
export interface RunForm {
  command: string;
  entrypoint: string;
  user: string;
  workingDir: string;
  /** The healthcheck command, run by a shell in the container; empty for none. */
  health: string;
  intervalSec: string;
  timeoutSec: string;
  retries: string;
  startPeriodSec: string;
}

/** How a healthcheck test is shown: a shell command, or the CMD form's arguments. */
export function healthText(check: Healthcheck | undefined): string {
  if (!check || check.test[0] === 'NONE') return '';
  return check.test[0] === 'CMD-SHELL' ? check.test.slice(1).join(' ') : joinArgs(check.test.slice(1));
}

export function runFormOf(run: RunOptions | undefined): RunForm {
  const h = run?.healthcheck;
  const n = (v: number | undefined) => (v === undefined ? '' : String(v));
  return {
    command: joinArgs(run?.command),
    entrypoint: joinArgs(run?.entrypoint),
    user: run?.user ?? '',
    workingDir: run?.workingDir ?? '',
    health: healthText(h),
    intervalSec: n(h?.intervalSec),
    timeoutSec: n(h?.timeoutSec),
    retries: n(h?.retries),
    startPeriodSec: n(h?.startPeriodSec),
  };
}

/**
 * The form back into run options. An unchanged healthcheck command keeps its
 * stored form; a typed one runs through the container's shell (`CMD-SHELL`).
 * Numbers and the rest are checked by the API.
 */
export function runOptionsOf(form: RunForm, before: RunOptions | undefined): RunOptions | { error: string } {
  const out: RunOptions = {};
  for (const key of ['command', 'entrypoint'] as const) {
    if (!form[key].trim()) continue;
    const args = splitArgs(form[key]);
    if (!Array.isArray(args)) return { error: `${key}: ${args.error}` };
    out[key] = args;
  }
  if (form.user.trim()) out.user = form.user.trim();
  if (form.workingDir.trim()) out.workingDir = form.workingDir.trim();
  if (form.health.trim()) {
    const kept = before?.healthcheck && healthText(before.healthcheck) === form.health ? before.healthcheck.test : null;
    const check: Healthcheck = { test: kept ?? ['CMD-SHELL', form.health.trim()] };
    for (const key of ['intervalSec', 'timeoutSec', 'retries', 'startPeriodSec'] as const) {
      const raw = form[key].trim();
      if (!raw) continue;
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0) return { error: `${key} must be a whole number` };
      check[key] = value;
    }
    out.healthcheck = check;
  }
  return out;
}

/** At most this many members' live stats streams the group page opens at once. */
export const LIVE_STATS_CAP = 12;

/** One member's latest live figures: its sample and its network rate. */
export interface LiveSample {
  sample: ContainerStats;
  netKb: number;
}

/**
 * The members' live figures added up. A limit is only a limit when every member
 * has one; one uncapped member makes the group's total uncapped.
 */
export function sumLiveStats(samples: LiveSample[]): { cpuPercent: number; cpuLimitCores: number | null; memUsedMb: number; memLimitMb: number; memLimited: boolean; netKb: number; rxKb: number; txKb: number } | null {
  if (!samples.length) return null;
  const capped = samples.every((s) => s.sample.cpuLimitCores != null && s.sample.cpuLimitCores > 0);
  const limited = samples.every((s) => s.sample.memLimited !== false && s.sample.memLimitMb > 0);
  const sum = (f: (s: LiveSample) => number) => samples.reduce((a, s) => a + f(s), 0);
  return {
    cpuPercent: sum((s) => s.sample.cpuPercent),
    cpuLimitCores: capped ? sum((s) => s.sample.cpuLimitCores as number) : null,
    memUsedMb: sum((s) => s.sample.memUsedMb),
    memLimitMb: limited ? sum((s) => s.sample.memLimitMb) : 0,
    memLimited: limited,
    netKb: sum((s) => s.netKb),
    rxKb: sum((s) => s.sample.rxKb),
    txKb: sum((s) => s.sample.txKb),
  };
}

/** How many log lines the group's Logs tab keeps, all servers together. */
export const LOG_LINES_KEPT = 500;

/** A member's colour in the group's log, by its place in start order; readable on the console's dark ground. */
const CHIP_COLORS = ['#79c0ff', '#7ee787', '#e3b341', '#d2a8ff', '#ffa657', '#56d4dd', '#ff7b72', '#a5d6ff'];
export function chipColor(index: number): string {
  return CHIP_COLORS[((index % CHIP_COLORS.length) + CHIP_COLORS.length) % CHIP_COLORS.length];
}
