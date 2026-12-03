// Which versions of an image the New Deployment wizard offers.
//
// Typed lists rot: the wizard's first mockup offered PHP 8.5 as the newest a
// week after 8.6 shipped, and MySQL 8.4 when 9.7 was out. So, as for Minecraft
// (minecraftVersions.ts), the list is asked for — from two places, because
// neither is enough alone:
//
//   - **The registry** (Docker Hub's tag list) says what can actually be pulled.
//     Old tags are never deleted, so it cannot say what is still supported.
//   - **endoflife.date** says which release lines are still supported, and which
//     only get security fixes. It knows nothing about images.
//
// A version is offered when the image has a tag for it and the line has not
// reached its end of life. The same three rules as for Minecraft apply: it is a
// suggestion (any tag can still be typed), it works offline (the catalogue's
// baked versions), and it is cached.

export type Support = 'active' | 'security' | 'unknown';

export interface OfferedVersion {
  /** The release line, e.g. `8.6` or `18`. */
  version: string;
  /** The image tag that runs it, e.g. `8.6-alpine`. */
  tag: string;
  /** `security`: past active support, still patched. `unknown`: nobody said. */
  support: Support;
  /** When the line stops getting fixes, when known (YYYY-MM-DD). */
  eol: string | null;
}

/** How to find an image's versions. Part of a catalogue entry (catalogue.ts). */
export interface VersionRule {
  /** Docker Hub repository, `library/php` for an official image. */
  hubRepo: string;
  /** A whole-tag pattern with one capture group: the version, e.g. `^(\d+\.\d+)-alpine$`. */
  tagPattern: string;
  /** The tag for a version: `{v}` is replaced, e.g. `{v}-alpine`. */
  tagTemplate: string;
  /** endoflife.date product id, when it tracks this software. */
  eolProduct?: string;
  /** Offered when the registry cannot be asked. Newest first. */
  fallback: string[];
  /** How many to offer. Default 4. */
  max?: number;
}

export const HUB_API = 'https://hub.docker.com/v2/repositories';
export const EOL_API = 'https://endoflife.date/api';
/** How long an answer is trusted. Release lines change a few times a year. */
export const VERSIONS_TTL_MS = 12 * 60 * 60 * 1000;
/** The fallback is kept briefly, so a host with no route out does not retry on every page. */
export const FALLBACK_TTL_MS = 10 * 60 * 1000;
/** Tag pages read at most. Tags come newest-updated first, so current lines are on page one. */
const MAX_PAGES = 5;
const REQUEST_TIMEOUT_MS = 5000;

/** Release lines compare as numbers, part by part: 8.10 is newer than 8.9. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The versions a page of tags names, by the rule's pattern. Anything else is ignored. */
export function versionsFromTags(tags: unknown[], pattern: string): string[] {
  const re = new RegExp(pattern);
  const out = new Set<string>();
  for (const tag of tags) {
    if (typeof tag !== 'string') continue;
    const m = re.exec(tag);
    if (m?.[1] && /^\d+(\.\d+)*$/.test(m[1])) out.add(m[1]);
  }
  return [...out];
}

export interface Lifecycle {
  /** End of fixes: a date, true (ended, date unknown) or false (not planned yet). */
  eol: string | boolean;
  /** End of active support, same shape. */
  support: string | boolean | undefined;
}

/** endoflife.date's answer, read defensively: a malformed row costs that row only. */
export function parseLifecycles(raw: unknown): Map<string, Lifecycle> {
  const out = new Map<string, Lifecycle>();
  if (!Array.isArray(raw)) return out;
  for (const row of raw) {
    const r = row as { cycle?: unknown; eol?: unknown; support?: unknown };
    const cycle = typeof r?.cycle === 'string' ? r.cycle : typeof r?.cycle === 'number' ? String(r.cycle) : null;
    if (!cycle) continue;
    if (typeof r.eol !== 'string' && typeof r.eol !== 'boolean') continue;
    out.set(cycle, { eol: r.eol, support: typeof r.support === 'string' || typeof r.support === 'boolean' ? r.support : undefined });
  }
  return out;
}

/** Past a lifecycle date, or flagged as past. */
function passed(value: string | boolean | undefined, today: string): boolean {
  if (value === true) return true;
  if (typeof value === 'string') return value <= today;
  return false;
}

/**
 * What to offer, newest first.
 *
 * With lifecycles: lines past their end of life are dropped, and so is a line
 * the lifecycle data does not know unless it is newer than every line it does —
 * a release fresh enough not to be listed yet, rather than an ancient one.
 * Without them, the newest `max` the image has.
 */
export function offerVersions(
  available: string[],
  rule: Pick<VersionRule, 'tagTemplate' | 'max'>,
  lifecycles: Map<string, Lifecycle> | null,
  today: string
): OfferedVersion[] {
  const max = rule.max ?? 4;
  const newestKnown = lifecycles && lifecycles.size ? [...lifecycles.keys()].sort(compareVersions).at(-1)! : null;
  const offered: OfferedVersion[] = [];

  for (const version of [...available].sort((a, b) => compareVersions(b, a))) {
    let support: Support = 'unknown';
    let eol: string | null = null;
    if (lifecycles && lifecycles.size) {
      const life = lifecycles.get(version);
      if (life) {
        if (passed(life.eol, today)) continue;
        support = passed(life.support, today) ? 'security' : 'active';
        eol = typeof life.eol === 'string' ? life.eol : null;
      } else if (newestKnown && compareVersions(version, newestKnown) > 0) {
        support = 'active';
      } else {
        continue;
      }
    }
    offered.push({ version, tag: rule.tagTemplate.replace('{v}', version), support, eol });
    if (offered.length >= max) break;
  }
  return offered;
}

/**
 * The version a new server gets unless someone picks another: the newest line in
 * active support. Newest is not always that — MySQL's newest innovation release
 * can be on security fixes only while its LTS line is still fully supported.
 */
export function defaultVersion(offered: OfferedVersion[]): OfferedVersion | null {
  return offered.find((v) => v.support !== 'security') ?? offered[0] ?? null;
}

export interface VersionDeps {
  /** Injected so tests never reach the network. */
  fetchImpl?: typeof fetch;
  now?: () => number;
}

async function getJson(doFetch: typeof fetch, url: string): Promise<unknown> {
  const res = await doFetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
}

/** The versions the image has tags for, reading only as many pages as needed. */
async function registryVersions(doFetch: typeof fetch, rule: VersionRule): Promise<string[]> {
  const found = new Set<string>();
  let url: string | null = `${HUB_API}/${rule.hubRepo}/tags?page_size=100&ordering=last_updated`;
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const body = (await getJson(doFetch, url)) as { results?: { name?: unknown }[]; next?: unknown };
    for (const v of versionsFromTags((body.results ?? []).map((r) => r?.name), rule.tagPattern)) found.add(v);
    // Enough lines to choose from, with room for a few to turn out unsupported.
    if (found.size >= (rule.max ?? 4) + 3) break;
    // Only ever Docker Hub's own next page.
    url = typeof body.next === 'string' && body.next.startsWith(`${HUB_API}/`) ? body.next : null;
  }
  if (!found.size) throw new Error(`no tags of ${rule.hubRepo} match ${rule.tagPattern}`);
  return [...found];
}

async function lifecyclesOf(doFetch: typeof fetch, product: string): Promise<Map<string, Lifecycle> | null> {
  try {
    const map = parseLifecycles(await getJson(doFetch, `${EOL_API}/${encodeURIComponent(product)}.json`));
    return map.size ? map : null;
  } catch {
    return null;
  }
}

interface CacheEntry {
  versions: OfferedVersion[];
  until: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<OfferedVersion[]>>();

export function clearImageVersionCache(): void {
  cache.clear();
  inFlight.clear();
}

/**
 * The versions to offer for one catalogue entry: cached, asked, or baked.
 *
 * Never throws and never returns nothing. One question per entry is in flight
 * at a time, so a page opened twice does not ask twice.
 */
export function getImageVersions(key: string, rule: VersionRule, deps: VersionDeps = {}): Promise<OfferedVersion[]> {
  const now = deps.now ?? Date.now;
  const hit = cache.get(key);
  if (hit && hit.until > now()) return Promise.resolve(hit.versions);
  const pending = inFlight.get(key);
  if (pending) return pending;

  const doFetch = deps.fetchImpl ?? fetch;
  const today = new Date(now()).toISOString().slice(0, 10);
  const work = (async () => {
    const lifecycles = rule.eolProduct ? await lifecyclesOf(doFetch, rule.eolProduct) : null;
    try {
      const versions = offerVersions(await registryVersions(doFetch, rule), rule, lifecycles, today);
      if (!versions.length) throw new Error('nothing supported');
      cache.set(key, { versions, until: now() + VERSIONS_TTL_MS });
      return versions;
    } catch {
      // Offline, rate limited, or the tags changed shape: the baked list, still
      // filtered by lifecycle when that part did answer.
      const versions = offerVersions(rule.fallback, rule, lifecycles, today);
      const safe = versions.length ? versions : offerVersions(rule.fallback, rule, null, today);
      cache.set(key, { versions: safe, until: now() + FALLBACK_TTL_MS });
      return safe;
    }
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, work);
  return work;
}
