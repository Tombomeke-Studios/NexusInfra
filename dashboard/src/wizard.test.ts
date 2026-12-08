import { describe, it, expect } from 'vitest';
import type { AppEntry } from './api';
import { cpuCells, filterApps, formatMemory, hostPortProblem, imageReference, looksLikeImage, shortImageName, splitImageReference, supportNote } from './wizard';

const app = (id: string, category: AppEntry['category'], kind: AppEntry['kind'] = 'app'): AppEntry => ({
  id, name: id[0].toUpperCase() + id.slice(1), kind, category, logo: id, description: `${id} app`, image: id, port: 80, database: null, versions: [], defaultTag: null,
});

describe('cpuCells', () => {
  it('draws one cell per core: what others hold, then this server', () => {
    expect(cpuCells(4, 1.5, 2).cells).toEqual([
      { other: 1, stopped: 0, mine: 0 },
      { other: 0.5, stopped: 0, mine: 0.5 },
      { other: 0, stopped: 0, mine: 1 },
      { other: 0, stopped: 0, mine: 0.5 },
    ]);
  });

  it('never draws more than the machine has', () => {
    const { cells } = cpuCells(2, 1, 4);
    expect(cells).toEqual([{ other: 1, stopped: 0, mine: 0 }, { other: 0, stopped: 0, mine: 1 }]);
  });

  it('draws the active servers, then this server, then the stopped ones', () => {
    expect(cpuCells(4, 1, 1, 1.5).cells).toEqual([
      { other: 1, stopped: 0, mine: 0 },
      { other: 0, stopped: 0, mine: 1 },
      { other: 0, stopped: 1, mine: 0 },
      { other: 0, stopped: 0.5, mine: 0 },
    ]);
  });

  it('gives stopped servers only the room this server leaves', () => {
    // 1 active + 2 requested fit in 4; the 3 stopped cores are not counted, so they shrink to 1.
    const { cells } = cpuCells(4, 1, 2, 3);
    expect(cells.reduce((a, c) => a + c.mine, 0)).toBe(2);
    expect(cells.reduce((a, c) => a + c.stopped, 0)).toBe(1);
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

describe('imageReference', () => {
  const ref = (registry: string, name: string, tag = '', host = '') => imageReference({ registry, host, name, tag });

  it('builds the reference Docker pulls', () => {
    expect(ref('docker-hub', 'linuxserver/jellyfin')).toEqual({ ref: 'linuxserver/jellyfin:latest', problem: null });
    expect(ref('ghcr', 'home-assistant/home-assistant', 'stable').ref).toBe('ghcr.io/home-assistant/home-assistant:stable');
    expect(ref('quay', 'keycloak/keycloak', '26.0').ref).toBe('quay.io/keycloak/keycloak:26.0');
    expect(ref('gitlab', 'group/project/app', ' v1 ').ref).toBe('registry.gitlab.com/group/project/app:v1');
    expect(ref('other', '/team/app/', '1.4', 'https://Registry.LAN:5000/').ref).toBe('registry.lan:5000/team/app:1.4');
    expect(ref('other', 'app', '', 'localhost:5000').ref).toBe('localhost:5000/app:latest');
    expect(ref('other', 'app', '', '192.168.1.10:5000').ref).toBe('192.168.1.10:5000/app:latest');
  });

  it('refuses a registry address Docker would read as a Docker Hub account', () => {
    expect(ref('other', 'app', '', 'myregistry').problem).toMatch(/Docker Hub account/);
    expect(ref('other', 'app', '', '').problem).toMatch(/registry address/);
    expect(ref('other', 'app', '', 'bad host!').problem).toMatch(/host name/);
  });

  it('refuses a name with a registry or tag in it, upper case, or a bad tag', () => {
    expect(ref('ghcr', '').problem).toMatch(/image name/);
    expect(ref('ghcr', 'Org/App').problem).toMatch(/lower-case/);
    expect(ref('ghcr', 'org/app:1').problem).toMatch(/lower-case/);
    expect(ref('ghcr', 'org/app', '-x').problem).toMatch(/tag/);
    expect(ref('nowhere', 'org/app').problem).toMatch(/registry/);
  });
});

describe('splitImageReference', () => {
  it('splits a full reference into registry, image and tag', () => {
    expect(splitImageReference('ghcr.io/fluxerapp/fluxer:2026.1204.133614')).toEqual({ registry: 'ghcr', host: '', name: 'fluxerapp/fluxer', tag: '2026.1204.133614' });
    expect(splitImageReference(' quay.io/keycloak/keycloak ')).toEqual({ registry: 'quay', host: '', name: 'keycloak/keycloak', tag: '' });
    expect(splitImageReference('registry.gitlab.com/group/project/app:v1')).toEqual({ registry: 'gitlab', host: '', name: 'group/project/app', tag: 'v1' });
    expect(splitImageReference('Registry.LAN:5000/team/app:1.4')).toEqual({ registry: 'other', host: 'registry.lan:5000', name: 'team/app', tag: '1.4' });
    expect(splitImageReference('localhost:5000/app')).toEqual({ registry: 'other', host: 'localhost:5000', name: 'app', tag: '' });
  });

  it('reads Docker Hub in every spelling, without library/', () => {
    expect(splitImageReference('docker.io/library/nginx:1.27')).toEqual({ registry: 'docker-hub', host: '', name: 'nginx', tag: '1.27' });
    expect(splitImageReference('index.docker.io/linuxserver/jellyfin')).toEqual({ registry: 'docker-hub', host: '', name: 'linuxserver/jellyfin', tag: '' });
    expect(splitImageReference('docker pull ghcr.io/org/app:2')).toEqual({ registry: 'ghcr', host: '', name: 'org/app', tag: '2' });
  });

  it('splits only the tag off a reference without a registry, keeping the chosen one', () => {
    expect(splitImageReference('fluxerapp/fluxer:1.0')).toEqual({ registry: null, host: '', name: 'fluxerapp/fluxer', tag: '1.0' });
  });

  it('leaves a plain name, an empty field and a digest alone', () => {
    expect(splitImageReference('fluxerapp/fluxer')).toBeNull();
    expect(splitImageReference('  ')).toBeNull();
    expect(splitImageReference(`ghcr.io/org/app@sha256:${'a'.repeat(64)}`)).toBeNull();
  });
});

describe('shortImageName', () => {
  it('takes the last part without the tag', () => {
    expect(shortImageName('registry.lan:5000/team/app:1.4')).toBe('app');
    expect(shortImageName('grafana/grafana')).toBe('grafana');
    expect(shortImageName('nginx@sha256:abc')).toBe('nginx');
  });
});
