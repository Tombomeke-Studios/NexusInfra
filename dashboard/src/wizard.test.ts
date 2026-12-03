import { describe, it, expect } from 'vitest';
import type { AppEntry } from './api';
import { cpuCells, filterApps, formatMemory, hostPortProblem, looksLikeImage, supportNote } from './wizard';

const app = (id: string, category: AppEntry['category'], kind: AppEntry['kind'] = 'app'): AppEntry => ({
  id, name: id[0].toUpperCase() + id.slice(1), kind, category, logo: id, description: `${id} app`, image: id, port: 80, database: null, versions: [], defaultTag: null,
});

describe('cpuCells', () => {
  it('draws one cell per core: what others hold, then this server', () => {
    expect(cpuCells(4, 1.5, 2).cells).toEqual([
      { other: 1, mine: 0 },
      { other: 0.5, mine: 0.5 },
      { other: 0, mine: 1 },
      { other: 0, mine: 0.5 },
    ]);
  });

  it('never draws more than the machine has', () => {
    const { cells } = cpuCells(2, 1, 4);
    expect(cells).toEqual([{ other: 1, mine: 0 }, { other: 0, mine: 1 }]);
  });

  it('groups cores on a big machine', () => {
    const { cells, coresPerCell } = cpuCells(64, 0, 8);
    expect(coresPerCell).toBe(4);
    expect(cells).toHaveLength(16);
    expect(cells.filter((c) => c.mine === 1)).toHaveLength(2);
  });

  it('draws nothing for a node that has not said how many cores it has', () => {
    expect(cpuCells(0, 0, 2).cells).toEqual([]);
  });
});

describe('filterApps', () => {
  const apps = [app('wordpress', 'web'), app('gitea', 'tools'), app('postgres', 'database'), app('php-site', 'web', 'website')];

  it('lists apps only — websites have their own step', () => {
    expect(filterApps(apps, 'all', '').map((a) => a.id)).toEqual(['wordpress', 'gitea', 'postgres']);
  });

  it('filters by category and by what was typed', () => {
    expect(filterApps(apps, 'database', '').map((a) => a.id)).toEqual(['postgres']);
    expect(filterApps(apps, 'all', 'GIT').map((a) => a.id)).toEqual(['gitea']);
  });
});

describe('looksLikeImage', () => {
  it('accepts image references', () => {
    for (const ref of ['nginx', 'nginx:1.31-alpine', 'ghcr.io/org/app:1.2', 'registry.lan:5000/site', 'library/php']) expect(looksLikeImage(ref), ref).toBe(true);
  });
  it('refuses what is not one', () => {
    for (const ref of ['', 'My App', 'nginx:', 'UPPER/case', '../etc', 'a b']) expect(looksLikeImage(ref), ref).toBe(false);
  });
});

describe('wording', () => {
  it('says memory the way people do', () => {
    expect(formatMemory(4096)).toBe('4 GB');
    expect(formatMemory(1536)).toBe('1.5 GB');
    expect(formatMemory(512)).toBe('512 MB');
  });
  it('says how long a version is supported', () => {
    expect(supportNote({ support: 'active', eol: '2030-12-31' })).toBe('Supported until 2030-12-31');
    expect(supportNote({ support: 'security', eol: null })).toBe('Security fixes only');
    expect(supportNote({ support: 'unknown', eol: null })).toBe('');
  });
  it('accepts auto or a port', () => {
    expect(hostPortProblem('auto')).toBeNull();
    expect(hostPortProblem('8080')).toBeNull();
    expect(hostPortProblem('99999')).not.toBeNull();
  });
});
