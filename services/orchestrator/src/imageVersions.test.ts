import { describe, it, expect, beforeEach } from 'vitest';
import {
  clearImageVersionCache,
  compareVersions,
  defaultVersion,
  getImageVersions,
  offerVersions,
  parseLifecycles,
  versionsFromTags,
  VERSIONS_TTL_MS,
  FALLBACK_TTL_MS,
  type VersionRule,
} from './imageVersions.js';

const php: VersionRule = {
  hubRepo: 'webdevops/php-nginx',
  tagPattern: '^(\\d+\\.\\d+)-alpine$',
  tagTemplate: '{v}-alpine',
  eolProduct: 'php',
  fallback: ['8.6', '8.5', '8.4', '8.3'],
};

// endoflife.date's shape, as of the day these tests pretend it is (2026-12-02).
const phpLifecycles = [
  { cycle: '8.6', eol: '2030-12-31', support: '2028-12-31' },
  { cycle: '8.5', eol: '2029-12-31', support: '2027-12-31' },
  { cycle: '8.4', eol: '2028-12-31', support: '2026-12-31' },
  { cycle: '8.3', eol: '2027-12-31', support: '2025-12-31' },
  { cycle: '8.2', eol: '2026-12-31', support: '2024-12-31' },
  { cycle: '8.1', eol: '2025-12-31', support: '2023-11-25' },
];
const TODAY = '2026-12-02';
const NOW = Date.parse(`${TODAY}T12:00:00Z`);

function fakeFetch(routes: Record<string, unknown>, calls: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    if (!key) return new Response('nope', { status: 404 });
    const body = routes[key];
    if (body instanceof Error) throw body;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

describe('compareVersions', () => {
  it('compares release lines as numbers, part by part', () => {
    expect(compareVersions('8.10', '8.9')).toBeGreaterThan(0);
    expect(compareVersions('18', '9')).toBeGreaterThan(0);
    expect(compareVersions('8.4', '8.4')).toBe(0);
  });
});

describe('versionsFromTags', () => {
  it('keeps only whole tags that match, once each', () => {
    const tags = ['8.6-alpine', '8.6', '8.6.1-alpine', 'latest', '8.5-alpine', '8.6-alpine', 7];
    expect(versionsFromTags(tags, php.tagPattern).sort()).toEqual(['8.5', '8.6']);
  });
});

describe('offerVersions', () => {
  it('offers supported lines newest first, marking the ones on security fixes only', () => {
    const offered = offerVersions(['8.1', '8.2', '8.3', '8.4', '8.5', '8.6'], php, parseLifecycles(phpLifecycles), TODAY);
    expect(offered.map((v) => [v.version, v.tag, v.support])).toEqual([
      ['8.6', '8.6-alpine', 'active'],
      ['8.5', '8.5-alpine', 'active'],
      // Active support ended 2026-12-31 — not yet on 2026-12-02.
      ['8.4', '8.4-alpine', 'active'],
      ['8.3', '8.3-alpine', 'security'],
    ]);
  });

  it('drops a line past its end of life', () => {
    const offered = offerVersions(['8.1', '8.2'], php, parseLifecycles(phpLifecycles), TODAY);
    expect(offered.map((v) => v.version)).toEqual(['8.2']);
    expect(offerVersions(['8.2'], php, parseLifecycles(phpLifecycles), '2027-01-01')).toEqual([]);
  });

  it('keeps a line too new for the lifecycle data, and drops an unknown old one', () => {
    const offered = offerVersions(['8.7', '7.4'], php, parseLifecycles(phpLifecycles), TODAY);
    expect(offered).toEqual([{ version: '8.7', tag: '8.7-alpine', support: 'active', eol: null }]);
  });

  it('offers the newest the image has when nobody tracks the lifecycle', () => {
    const offered = offerVersions(['26', '27', '28', '25', '24'], { tagTemplate: '{v}', max: 3 }, null, TODAY);
    expect(offered.map((v) => [v.version, v.support])).toEqual([['28', 'unknown'], ['27', 'unknown'], ['26', 'unknown']]);
  });
});

describe('defaultVersion', () => {
  it('picks the newest line in active support, not the newest on security fixes only', () => {
    const v = (version: string, support: 'active' | 'security' | 'unknown') => ({ version, tag: version, support, eol: null });
    expect(defaultVersion([v('26.10', 'security'), v('9.7', 'active'), v('8.4', 'active')])?.version).toBe('9.7');
    expect(defaultVersion([v('5.2', 'security')])?.version).toBe('5.2');
    expect(defaultVersion([v('6', 'unknown'), v('5', 'unknown')])?.version).toBe('6');
    expect(defaultVersion([])).toBeNull();
  });
});

describe('parseLifecycles', () => {
  it('reads what is shaped right and drops the rest', () => {
    const map = parseLifecycles([{ cycle: '18', eol: '2030-11-14', support: true }, { cycle: 2, eol: false }, { eol: '2020-01-01' }, null, 'x']);
    expect([...map.keys()]).toEqual(['18', '2']);
    expect(parseLifecycles({ not: 'an array' }).size).toBe(0);
  });
});

describe('getImageVersions', () => {
  beforeEach(() => clearImageVersionCache());

  it('asks the registry and endoflife.date, then answers from cache', async () => {
    const calls: string[] = [];
    const fetchImpl = fakeFetch(
      {
        'https://hub.docker.com/v2/repositories/webdevops/php-nginx/tags': { results: ['8.6-alpine', '8.5-alpine', '8.4-alpine', '8.3-alpine', '8.2-alpine', '8.1-alpine'].map((name) => ({ name })), next: null },
        'https://endoflife.date/api/php.json': phpLifecycles,
      },
      calls
    );
    const first = await getImageVersions('php-site', php, { fetchImpl, now: () => NOW });
    expect(first.map((v) => v.version)).toEqual(['8.6', '8.5', '8.4', '8.3']);
    const again = await getImageVersions('php-site', php, { fetchImpl, now: () => NOW + VERSIONS_TTL_MS - 1 });
    expect(again).toBe(first);
    expect(calls).toHaveLength(2);
  });

  it('falls back to the baked list offline, still answering, and retries sooner', async () => {
    const calls: string[] = [];
    const fetchImpl = fakeFetch({ 'https://': new TypeError('fetch failed') }, calls);
    const offline = await getImageVersions('php-site', php, { fetchImpl, now: () => NOW });
    expect(offline.map((v) => v.version)).toEqual(['8.6', '8.5', '8.4', '8.3']);
    expect(offline.every((v) => v.support === 'unknown')).toBe(true);
    await getImageVersions('php-site', php, { fetchImpl, now: () => NOW + FALLBACK_TTL_MS + 1 });
    expect(calls.length).toBeGreaterThan(2);
  });

  it('follows only Docker Hub pages, never a next link elsewhere', async () => {
    const calls: string[] = [];
    const fetchImpl = fakeFetch(
      { 'https://hub.docker.com/': { results: [{ name: '8.6-alpine' }], next: 'https://evil.example/steal' } },
      calls
    );
    await getImageVersions('x', { ...php, eolProduct: undefined }, { fetchImpl, now: () => NOW });
    expect(calls.some((c) => c.startsWith('https://evil.example'))).toBe(false);
  });

  it('asks once for two callers at the same time', async () => {
    const calls: string[] = [];
    const fetchImpl = fakeFetch({ 'https://hub.docker.com/': { results: [{ name: '18' }, { name: '17' }], next: null } }, calls);
    const rule: VersionRule = { hubRepo: 'library/postgres', tagPattern: '^(\\d+)$', tagTemplate: '{v}', fallback: ['18'] };
    const [a, b] = await Promise.all([getImageVersions('pg', rule, { fetchImpl, now: () => NOW }), getImageVersions('pg', rule, { fetchImpl, now: () => NOW })]);
    expect(a).toEqual(b);
    expect(calls).toHaveLength(1);
  });
});
