import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearImageSearchCache,
  dockerHubTags,
  isTrusted,
  parseCatalogSearch,
  parseHubRepo,
  parseSearchQuery,
  parseTagList,
  parseV2Search,
  roundPulls,
  searchDockerHub,
  SEARCH_TTL_MS,
  UNREACHABLE_TTL_MS,
} from './imageSearch.js';

const catalogRow = (over: Record<string, unknown>) => ({
  type: 'image',
  archived: false,
  short_description: 'A thing',
  star_count: 10,
  rate_plans: [{ repositories: [{ pull_count: '1M+' }] }],
  ...over,
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('parseSearchQuery', () => {
  it('takes what image names are made of, lower-cased', () => {
    expect(parseSearchQuery('  Jellyfin ')).toBe('jellyfin');
    expect(parseSearchQuery('grafana/loki')).toBe('grafana/loki');
    expect(parseSearchQuery('home assistant')).toBe('home assistant');
  });

  it('refuses anything else before Docker Hub is asked', () => {
    for (const bad of [undefined, 42, '', 'a', 'x'.repeat(101), '../etc', 'a&page_size=1000', 'nginx?x', '<script>']) {
      expect(parseSearchQuery(bad)).toBeNull();
    }
  });
});

describe('parseHubRepo', () => {
  it('names an official image under library/', () => {
    expect(parseHubRepo('nginx')).toBe('library/nginx');
    expect(parseHubRepo('grafana/grafana')).toBe('grafana/grafana');
    expect(parseHubRepo('linuxserver/jellyfin')).toBe('linuxserver/jellyfin');
  });

  it('refuses a registry, a tag, a path or anything that is not a Docker Hub repository', () => {
    for (const bad of ['ghcr.io/org/app', 'nginx:latest', 'a/b/c', '../x', 'Nginx', '', null, 'nginx?page_size=1']) {
      expect(parseHubRepo(bad)).toBeNull();
    }
  });
});

describe('parseCatalogSearch', () => {
  it('reads who stands behind each image', () => {
    const results = parseCatalogSearch({
      results: [
        catalogRow({ name: 'nginx', source: 'store', star_count: 21438, rate_plans: [{ repositories: [{ pull_count: '1B+' }] }] }),
        catalogRow({ name: 'grafana/grafana', source: 'verified_publisher' }),
        catalogRow({ name: 'jellyfin/jellyfin', source: 'open_source' }),
        catalogRow({ name: 'someone/minecraft', source: 'community' }),
        catalogRow({ name: 'other/thing', source: 'something-new' }),
      ],
    });
    expect(results).toEqual([
      { name: 'nginx', description: 'A thing', source: 'official', stars: 21438, pulls: '1B+' },
      { name: 'grafana/grafana', description: 'A thing', source: 'verified', stars: 10, pulls: '1M+' },
      { name: 'jellyfin/jellyfin', description: 'A thing', source: 'open-source', stars: 10, pulls: '1M+' },
      { name: 'someone/minecraft', description: 'A thing', source: 'community', stars: 10, pulls: '1M+' },
      // A source nobody told us about is not trusted.
      { name: 'other/thing', description: 'A thing', source: 'community', stars: 10, pulls: '1M+' },
    ]);
  });

  it('keeps only images that can be pulled by that name', () => {
    const results = parseCatalogSearch({
      results: [
        catalogRow({ name: 'Nginx', type: 'dhi', source: 'verified_publisher' }),
        catalogRow({ name: 'NGINX Development Center', type: 'extension' }),
        catalogRow({ name: 'Redis', type: 'mcp' }),
        catalogRow({ name: 'old/thing', archived: true }),
        catalogRow({ name: 'ghcr.io/x/y' }),
        null,
        'nonsense',
      ],
    });
    expect(results).toEqual([]);
  });

  it('never lets a non-official image look like an official one, or the other way round', () => {
    const results = parseCatalogSearch({
      results: [catalogRow({ name: 'nginx', source: 'community' }), catalogRow({ name: 'evil/nginx', source: 'store' })],
    });
    expect(results).toEqual([]);
  });

  it('flattens a description to one bounded line without control or direction characters', () => {
    const [r] = parseCatalogSearch({ results: [catalogRow({ name: 'a/b', short_description: 'one\ntwo\u202Eowt\u0007 ' + 'x'.repeat(300) })] });
    for (const c of ['\n', '\u202E', '\u0007']) expect(r.description).not.toContain(c);
    expect(r.description.startsWith('one two owt x')).toBe(true);
    expect(r.description.length).toBe(200);
  });

  it('drops figures that are not figures', () => {
    const [r] = parseCatalogSearch({ results: [catalogRow({ name: 'a/b', star_count: -1, rate_plans: [{ repositories: [{ pull_count: '<b>lots</b>' }] }] })] });
    expect(r).toMatchObject({ stars: null, pulls: null });
  });

  it('refuses an answer that is not a search answer', () => {
    expect(() => parseCatalogSearch({ message: 'rate limited' })).toThrow();
  });
});

describe('parseV2Search', () => {
  it('knows only official or not', () => {
    expect(
      parseV2Search({
        results: [
          { repo_name: 'nginx', is_official: true, star_count: 5, pull_count: 2_500_000_000, short_description: 'web' },
          { repo_name: 'jellyfin/jellyfin', is_official: false, star_count: 1611, pull_count: 479_431_290 },
          { repo_name: 'evil/nginx', is_official: true },
        ],
      })
    ).toEqual([
      { name: 'nginx', description: 'web', source: 'official', stars: 5, pulls: '2B+' },
      { name: 'jellyfin/jellyfin', description: '', source: 'community', stars: 1611, pulls: '479M+' },
      { name: 'evil/nginx', description: '', source: 'community', stars: null, pulls: null },
    ]);
  });
});

describe('roundPulls', () => {
  it('rounds down the way Docker Hub does', () => {
    expect(roundPulls(999)).toBe('999');
    expect(roundPulls(1500)).toBe('1K+');
    expect(roundPulls(null)).toBeNull();
  });
});

describe('isTrusted', () => {
  it('trusts everything but community images', () => {
    expect(['official', 'verified', 'open-source', 'community'].map((s) => isTrusted(s as never))).toEqual([true, true, true, false]);
  });
});

describe('parseTagList', () => {
  it('puts latest first and drops what is not a tag', () => {
    expect(parseTagList({ results: [{ name: '10.11' }, { name: 'latest' }, { name: 'bad tag' }, { name: '-x' }, {}, { name: '10.10' }] })).toEqual([
      'latest',
      '10.11',
      '10.10',
    ]);
  });
});

describe('searchDockerHub', () => {
  beforeEach(() => clearImageSearchCache());

  it('asks the catalogue search once and caches the answer', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ results: [catalogRow({ name: 'jellyfin/jellyfin', source: 'open_source' })] }));
    let t = 0;
    const deps = { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => t };
    const first = await searchDockerHub('jellyfin', deps);
    expect(first).toMatchObject({ reachable: true, results: [{ name: 'jellyfin/jellyfin', source: 'open-source' }] });
    expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toBe('https://hub.docker.com/api/search/v3/catalog/search?query=jellyfin&type=image&page_size=25');
    await searchDockerHub('jellyfin', deps);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    t = SEARCH_TTL_MS + 1;
    await searchDockerHub('jellyfin', deps);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('shares a question already in flight', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ results: [] }));
    const deps = { fetchImpl: fetchImpl as unknown as typeof fetch };
    await Promise.all([searchDockerHub('abc', deps), searchDockerHub('abc', deps)]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('falls back to the documented search when the catalogue search changes', async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes('/v3/') ? jsonResponse({ unexpected: true }) : jsonResponse({ results: [{ repo_name: 'nginx', is_official: true }] })
    );
    const answer = await searchDockerHub('nginx', { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(answer).toEqual({ reachable: true, results: [{ name: 'nginx', description: '', source: 'official', stars: null, pulls: null }] });
  });

  it('says Docker Hub could not be asked, and asks again only after a minute', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ENOTFOUND');
    });
    let t = 0;
    const deps = { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => t };
    expect(await searchDockerHub('nginx', deps)).toEqual({ reachable: false, results: [] });
    const calls = fetchImpl.mock.calls.length;
    await searchDockerHub('nginx', deps);
    expect(fetchImpl.mock.calls.length).toBe(calls);
    t = UNREACHABLE_TTL_MS + 1;
    await searchDockerHub('nginx', deps);
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(calls);
  });
});

describe('dockerHubTags', () => {
  beforeEach(() => clearImageSearchCache());

  it('asks the repository on Docker Hub', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ results: [{ name: '10.11' }, { name: 'latest' }] }));
    expect(await dockerHubTags('jellyfin/jellyfin', { fetchImpl: fetchImpl as unknown as typeof fetch })).toEqual({ reachable: true, tags: ['latest', '10.11'] });
    expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toBe('https://hub.docker.com/v2/repositories/jellyfin/jellyfin/tags?page_size=30&ordering=last_updated');
  });

  it('says so when Docker Hub cannot be asked', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}, 503));
    expect(await dockerHubTags('library/nginx', { fetchImpl: fetchImpl as unknown as typeof fetch })).toEqual({ reachable: false, tags: [] });
  });
});
