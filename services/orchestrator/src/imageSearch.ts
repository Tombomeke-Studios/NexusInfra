// Finding an image on Docker Hub for the New Deployment wizard.
//
// The catalogue (catalogue.ts) is hand-picked and short. When a search there
// finds nothing, the wizard asks here, and this asks Docker Hub — from the
// orchestrator, never the browser: the panel does not load its own menu from a
// third party, and a community install may have no route out at all.
//
// Docker Hub's catalogue search says who stands behind an image — Docker
// itself (`store`, the official images), a verified publisher, a sponsored
// open-source project, or anybody (`community`). Anybody is where a typo-squat
// or a miner lives, so the wizard hides community images unless asked; that
// filter is the caller's, this module returns them all and says which is which.
//
// The same rules as imageVersions.ts: it is a suggestion (any image can still be
// typed), an answer is cached, and when Docker Hub cannot be asked the answer
// says so rather than pretending nothing matched.

export type ImageSource = 'official' | 'verified' | 'open-source' | 'community';

export interface HubImage {
  /** What to pull: `nginx` for an official image, `grafana/grafana` otherwise. */
  name: string;
  description: string;
  /** Who stands behind it. `community` when Docker Hub did not say. */
  source: ImageSource;
  stars: number | null;
  /** Docker Hub's own rounding, e.g. `1B+`. */
  pulls: string | null;
}

export interface SearchAnswer {
  /** False when Docker Hub could not be asked — not the same as "nothing matched". */
  reachable: boolean;
  results: HubImage[];
}

export interface TagsAnswer {
  reachable: boolean;
  /** Newest-updated first, `latest` first when the image has it. */
  tags: string[];
}

export const HUB_SEARCH_API = 'https://hub.docker.com/api/search/v3/catalog/search';
/** The documented search, asked when the catalogue search fails. It only knows "official". */
export const HUB_SEARCH_V2_API = 'https://hub.docker.com/v2/search/repositories/';
export const HUB_REPOS_API = 'https://hub.docker.com/v2/repositories';

export const SEARCH_TTL_MS = 10 * 60 * 1000;
export const TAGS_TTL_MS = 60 * 60 * 1000;
/** Not reachable is remembered briefly, so an offline install does not ask on every keystroke. */
export const UNREACHABLE_TTL_MS = 60 * 1000;
/** Keys are what people type, so the caches are bounded. */
const MAX_CACHED = 200;
const PAGE_SIZE = 25;
const MAX_TAGS = 30;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_DESCRIPTION = 200;

const SOURCES: Record<string, ImageSource> = {
  store: 'official',
  verified_publisher: 'verified',
  open_source: 'open-source',
  community: 'community',
};

/** The sources shown unless community images are asked for. */
export function isTrusted(source: ImageSource): boolean {
  return source !== 'community';
}

const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
/** A Docker Hub repository: `nginx`, `library/nginx` or `grafana/grafana` — no registry, no tag. */
const HUB_REPO = new RegExp(`^(?:${COMPONENT}/)?${COMPONENT}$`);
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/**
 * What may be searched for: 2 to 100 characters of what image names are made
 * of, lower-cased. Null for anything else, which is refused before Docker Hub
 * is asked.
 */
export function parseSearchQuery(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const q = raw.trim().toLowerCase();
  if (q.length < 2 || q.length > 100) return null;
  return /^[a-z0-9][a-z0-9._/ -]*$/.test(q) ? q : null;
}

/** `nginx` → `library/nginx`; `grafana/grafana` as it is; anything else null. */
export function parseHubRepo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const repo = raw.trim();
  if (repo.length > 255 || !HUB_REPO.test(repo)) return null;
  return repo.includes('/') ? repo : `library/${repo}`;
}

/** `library/nginx` → `nginx`: the name a person types and Docker pulls. */
export function pullName(repo: string): string {
  return repo.startsWith('library/') ? repo.slice('library/'.length) : repo;
}

/** Text from a third party, shown in the panel: one line, no control characters, bounded. */
function cleanText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const flat = value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > MAX_DESCRIPTION ? `${flat.slice(0, MAX_DESCRIPTION - 1)}…` : flat;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function pullsText(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9]+(?:\.[0-9]+)?[KMB]?\+?$/.test(value) ? value : null;
}

/** 479431290 → `479M+`, Docker Hub's way of saying it. */
export function roundPulls(n: number | null): string | null {
  if (n === null) return null;
  for (const [unit, size] of [['B', 1e9], ['M', 1e6], ['K', 1e3]] as const) {
    if (n >= size) return `${Math.floor(n / size)}${unit}+`;
  }
  return String(n);
}

/**
 * Docker Hub's catalogue search, read defensively: a malformed row costs that
 * row. Only images — the catalogue also lists extensions, hardened-image
 * subscriptions and MCP servers, which cannot be pulled by that name.
 */
export function parseCatalogSearch(raw: unknown): HubImage[] {
  const rows = (raw as { results?: unknown } | null)?.results;
  if (!Array.isArray(rows)) throw new Error('not a catalogue search answer');
  const out: HubImage[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const r = row as Record<string, unknown> | null;
    if (!r || r.type !== 'image' || r.archived === true) continue;
    const repo = parseHubRepo(r.name);
    if (!repo) continue;
    const source = SOURCES[typeof r.source === 'string' ? r.source : ''] ?? 'community';
    // An official image is named without its `library/`, and only Docker's own
    // may be: a community image cannot claim to be the official one by name.
    if (!repo.startsWith('library/') === (source === 'official')) continue;
    const name = pullName(repo);
    if (seen.has(name)) continue;
    seen.add(name);
    const plan = Array.isArray(r.rate_plans) ? (r.rate_plans[0] as { repositories?: unknown } | undefined) : undefined;
    const first = Array.isArray(plan?.repositories) ? (plan!.repositories[0] as Record<string, unknown> | undefined) : undefined;
    out.push({ name, description: cleanText(r.short_description), source, stars: count(r.star_count), pulls: pullsText(first?.pull_count) });
  }
  return out;
}

/** The documented search: it says official or not, so everything else reads as community. */
export function parseV2Search(raw: unknown): HubImage[] {
  const rows = (raw as { results?: unknown } | null)?.results;
  if (!Array.isArray(rows)) throw new Error('not a search answer');
  const out: HubImage[] = [];
  for (const row of rows) {
    const r = row as Record<string, unknown> | null;
    const repo = parseHubRepo(r?.repo_name);
    if (!r || !repo) continue;
    const official = r.is_official === true && repo.startsWith('library/');
    out.push({
      name: pullName(repo),
      description: cleanText(r.short_description),
      source: official ? 'official' : 'community',
      stars: count(r.star_count),
      pulls: roundPulls(count(r.pull_count)),
    });
  }
  return out;
}

/** A page of Docker Hub tags → valid tag names, `latest` first when present. */
export function parseTagList(raw: unknown): string[] {
  const rows = (raw as { results?: unknown } | null)?.results;
  if (!Array.isArray(rows)) throw new Error('not a tag list');
  const tags: string[] = [];
  for (const row of rows) {
    const name = (row as { name?: unknown } | null)?.name;
    if (typeof name === 'string' && TAG.test(name) && !tags.includes(name)) tags.push(name);
  }
  const i = tags.indexOf('latest');
  if (i > 0) tags.unshift(...tags.splice(i, 1));
  return tags.slice(0, MAX_TAGS);
}

export interface SearchDeps {
  /** Injected so tests never reach the network. */
  fetchImpl?: typeof fetch;
  now?: () => number;
}

async function getJson(doFetch: typeof fetch, url: string): Promise<unknown> {
  const res = await doFetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
}

interface Cached<T> {
  value: T;
  until: number;
}

/** A small cache that also shares a question in flight, so typing fast asks once. */
class AnswerCache<T> {
  private entries = new Map<string, Cached<T>>();
  private pending = new Map<string, Promise<T>>();

  get(key: string, now: number, ask: () => Promise<{ value: T; ttl: number }>): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && hit.until > now) return Promise.resolve(hit.value);
    const waiting = this.pending.get(key);
    if (waiting) return waiting;
    const work = ask()
      .then(({ value, ttl }) => {
        this.entries.delete(key);
        this.entries.set(key, { value, until: now + ttl });
        // Oldest first out: a Map iterates in insertion order.
        while (this.entries.size > MAX_CACHED) this.entries.delete(this.entries.keys().next().value!);
        return value;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }

  clear(): void {
    this.entries.clear();
    this.pending.clear();
  }
}

const searches = new AnswerCache<SearchAnswer>();
const tagLists = new AnswerCache<TagsAnswer>();

export function clearImageSearchCache(): void {
  searches.clear();
  tagLists.clear();
}

/**
 * Images on Docker Hub matching a query (already through `parseSearchQuery`).
 * Never throws: an unreachable Docker Hub is `reachable: false`.
 */
export function searchDockerHub(query: string, deps: SearchDeps = {}): Promise<SearchAnswer> {
  const doFetch = deps.fetchImpl ?? fetch;
  const now = (deps.now ?? Date.now)();
  const q = encodeURIComponent(query);
  return searches.get(query, now, async () => {
    try {
      const results = parseCatalogSearch(await getJson(doFetch, `${HUB_SEARCH_API}?query=${q}&type=image&page_size=${PAGE_SIZE}`));
      return { value: { reachable: true, results }, ttl: SEARCH_TTL_MS };
    } catch {
      // The catalogue search is the one Docker Hub's own site uses, and it is
      // not documented; the documented one still answers if it changes.
      try {
        const results = parseV2Search(await getJson(doFetch, `${HUB_SEARCH_V2_API}?query=${q}&page_size=${PAGE_SIZE}`));
        return { value: { reachable: true, results }, ttl: SEARCH_TTL_MS };
      } catch {
        return { value: { reachable: false, results: [] }, ttl: UNREACHABLE_TTL_MS };
      }
    }
  });
}

/** An image's tags (repo already through `parseHubRepo`), newest-updated first. Never throws. */
export function dockerHubTags(repo: string, deps: SearchDeps = {}): Promise<TagsAnswer> {
  const doFetch = deps.fetchImpl ?? fetch;
  const now = (deps.now ?? Date.now)();
  return tagLists.get(repo, now, async () => {
    try {
      const tags = parseTagList(await getJson(doFetch, `${HUB_REPOS_API}/${repo}/tags?page_size=${MAX_TAGS}&ordering=last_updated`));
      return { value: { reachable: true, tags }, ttl: TAGS_TTL_MS };
    } catch {
      return { value: { reachable: false, tags: [] }, ttl: UNREACHABLE_TTL_MS };
    }
  });
}
