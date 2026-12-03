import { describe, it, expect } from 'vitest';
import {
  DEFAULT_LAN_RANGES,
  MAX_LAN_RANGES,
  PROXY_LABEL,
  TRAEFIK_IMAGE,
  isCidr,
  isRouteDomain,
  parseProxyState,
  proxyAliasFor,
  proxyNetworkFor,
  proxyPortsFromEnv,
  routedDeployments,
  traefikContainerSpec,
  traefikDynamicConfig,
  type ProxyState,
} from './proxy.js';
import { MANAGED_LABEL } from './runtime.js';

const route = { domain: 'shop.example.com', deploymentId: 'dep-1', containerPort: 80, lanOnly: false };

describe('isRouteDomain', () => {
  it.each(['example.com', 'a.b.example.co.uk', 'xn--bcher-kva.example', 'my-site.lan', '1.example.com'])('accepts %s', (d) => {
    expect(isRouteDomain(d)).toBe(true);
  });

  it.each([
    ['one label', 'localhost'],
    ['upper case', 'Example.com'],
    ['a wildcard', '*.example.com'],
    ['an IPv4 address', '192.168.0.10'],
    ['a trailing dot', 'example.com.'],
    ['an empty label', 'a..example.com'],
    ['a leading hyphen', '-a.example.com'],
    ['a backtick (would close the Traefik rule)', 'a`.example.com'],
    ['a rule of its own', 'a.com`) || Host(`b.com'],
    ['a space', 'a b.com'],
    ['non-ASCII', 'bücher.example'],
    ['a label over 63 characters', `${'a'.repeat(64)}.com`],
    ['a name over 253 characters', `${'a.'.repeat(127)}com`],
    ['not a string', 42],
  ])('refuses %s', (_why, d) => {
    expect(isRouteDomain(d)).toBe(false);
  });
});

describe('isCidr', () => {
  it.each(['10.0.0.0/8', '192.168.1.5', '192.168.1.5/32', 'fc00::/7', '::1/128', '2001:db8::1'])('accepts %s', (c) => {
    expect(isCidr(c)).toBe(true);
  });
  it.each(['10.0.0.0/33', 'fc00::/129', '10.0.0.0/', '10.0.0.0/8/8', 'lan', '10.0.0.0/x', ''])('refuses %s', (c) => {
    expect(isCidr(c)).toBe(false);
  });
});

describe('parseProxyState', () => {
  it('takes a well-formed request', () => {
    const parsed = parseProxyState({ enabled: true, lanRanges: ['10.0.0.0/8'], routes: [route] });
    expect(parsed).toEqual({ state: { enabled: true, lanRanges: ['10.0.0.0/8'], routes: [route] } });
  });

  it('uses the default LAN ranges when none are given', () => {
    const parsed = parseProxyState({ enabled: false, routes: [] });
    expect('state' in parsed && parsed.state.lanRanges).toEqual(DEFAULT_LAN_RANGES);
  });

  it('drops fields it does not know', () => {
    const parsed = parseProxyState({ enabled: true, routes: [{ ...route, extra: 'x' }] });
    expect('state' in parsed && parsed.state.routes[0]).toEqual(route);
  });

  it.each([
    ['no enabled flag', { routes: [] }],
    ['no routes list', { enabled: true }],
    ['an empty range list', { enabled: true, lanRanges: [], routes: [] }],
    ['a bad range', { enabled: true, lanRanges: ['everyone'], routes: [] }],
    ['too many ranges', { enabled: true, lanRanges: Array(MAX_LAN_RANGES + 1).fill('10.0.0.0/8'), routes: [] }],
    ['a bad domain', { enabled: true, routes: [{ ...route, domain: 'a`b.com' }] }],
    ['a bad server id', { enabled: true, routes: [{ ...route, deploymentId: '../x' }] }],
    ['port 0', { enabled: true, routes: [{ ...route, containerPort: 0 }] }],
    ['a port as text', { enabled: true, routes: [{ ...route, containerPort: '80' }] }],
    ['no LAN-only flag', { enabled: true, routes: [{ ...route, lanOnly: undefined }] }],
    ['a domain twice', { enabled: true, routes: [route, { ...route, deploymentId: 'dep-2' }] }],
  ])('refuses %s', (_why, body) => {
    expect(parseProxyState(body)).toHaveProperty('error');
  });
});

describe('networks and names', () => {
  it('gives each server its own network and an alias no other server shares', () => {
    expect(proxyNetworkFor('dep-1')).toBe('nexusinfra-proxy-dep-1');
    expect(proxyAliasFor('dep-1')).not.toBe(proxyAliasFor('dep-2'));
  });

  it('lists each routed server once', () => {
    expect(routedDeployments([route, { ...route, domain: 'b.example.com' }, { ...route, deploymentId: 'dep-0' }])).toEqual(['dep-0', 'dep-1']);
  });
});

describe('traefikDynamicConfig', () => {
  const state = (routes: ProxyState['routes']): ProxyState => ({ enabled: true, lanRanges: ['10.0.0.0/8'], routes });
  const parse = (s: ProxyState) => JSON.parse(traefikDynamicConfig(s));

  it('routes a domain on HTTP and HTTPS to the server by its alias', () => {
    const config = parse(state([route]));
    const routers = Object.values(config.http.routers) as Array<Record<string, unknown>>;
    expect(routers).toHaveLength(2);
    expect(routers.map((r) => r.entryPoints)).toEqual([['web'], ['websecure']]);
    for (const r of routers) expect(r.rule).toBe('Host(`shop.example.com`)');
    expect(routers[1].tls).toEqual({});
    const service = config.http.services[routers[0].service as string];
    expect(service.loadBalancer.servers).toEqual([{ url: `http://${proxyAliasFor('dep-1')}:80` }]);
  });

  it('puts LAN-only routes behind an allowlist of the given ranges, and only those', () => {
    const config = parse(state([route, { ...route, domain: 'admin.example.com', lanOnly: true }]));
    expect(config.http.middlewares['lan-only'].ipAllowList).toEqual({ sourceRange: ['10.0.0.0/8'] });
    const routers = Object.values(config.http.routers) as Array<Record<string, unknown>>;
    expect(routers.filter((r) => r.middlewares).map((r) => r.rule)).toEqual(['Host(`admin.example.com`)', 'Host(`admin.example.com`)']);
  });

  it('never trusts a forwarded header for LAN-only', () => {
    const config = parse(state([{ ...route, lanOnly: true }]));
    expect(config.http.middlewares['lan-only'].ipAllowList.ipStrategy).toBeUndefined();
  });

  it('has no middleware when no route is LAN only, and no routers with no routes', () => {
    expect(parse(state([route])).http.middlewares).toBeUndefined();
    expect(parse(state([]))).toEqual({ http: { routers: {}, services: {} } });
  });

  it('shares one service between two domains for the same server and port', () => {
    const config = parse(state([route, { ...route, domain: 'www.example.com' }]));
    expect(Object.keys(config.http.services)).toHaveLength(1);
  });
});

describe('proxyPortsFromEnv', () => {
  it('defaults to 80 and 443', () => {
    expect(proxyPortsFromEnv({})).toEqual({ http: 80, https: 443 });
  });
  it('takes other ports, so it can run beside another proxy', () => {
    expect(proxyPortsFromEnv({ PROXY_HTTP_PORT: '8081', PROXY_HTTPS_PORT: '8443' })).toEqual({ http: 8081, https: 8443 });
  });
  it.each([
    [{ PROXY_HTTP_PORT: 'eighty' }],
    [{ PROXY_HTTPS_PORT: '70000' }],
    [{ PROXY_HTTP_PORT: '0' }],
    [{ PROXY_HTTP_PORT: '443' }],
  ])('refuses %o', (env) => {
    expect(proxyPortsFromEnv(env)).toHaveProperty('problem');
  });
});

describe('traefikContainerSpec', () => {
  const spec = traefikContainerSpec({ http: 80, https: 443 });

  it('runs the pinned image', () => {
    expect(spec.Image).toBe(TRAEFIK_IMAGE);
    expect(TRAEFIK_IMAGE).toMatch(/:v\d+\.\d+\.\d+$/);
  });

  it('is never counted as one of the servers', () => {
    expect(spec.Labels).toHaveProperty(PROXY_LABEL);
    expect(spec.Labels).not.toHaveProperty(MANAGED_LABEL);
  });

  it('has no API, dashboard or Docker provider, and no Docker socket', () => {
    expect(spec.Cmd.join(' ')).not.toMatch(/api|dashboard|providers\.docker/);
    expect(JSON.stringify(spec.HostConfig.Mounts)).not.toContain('docker.sock');
  });

  it('never waits on a server forever', () => {
    expect(spec.Cmd).toContain('--serverstransport.forwardingtimeouts.dialtimeout=10s');
    expect(spec.Cmd).toContain('--serverstransport.forwardingtimeouts.responseheadertimeout=600s');
  });

  it('drops headers that alias the ones Traefik sets', () => {
    expect(spec.Cmd).toContain('--global.aliasheadersstrategy=delete');
  });

  it('runs unprivileged on a read-only filesystem', () => {
    expect(spec.User).toBe('65534:65534');
    expect(spec.HostConfig.CapDrop).toEqual(['ALL']);
    expect(spec.HostConfig.ReadonlyRootfs).toBe(true);
    expect(spec.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
  });

  it('publishes the node ports onto its unprivileged ones', () => {
    expect(traefikContainerSpec({ http: 8081, https: 8443 }).HostConfig.PortBindings).toEqual({
      '8080/tcp': [{ HostPort: '8081' }],
      '8443/tcp': [{ HostPort: '8443' }],
    });
  });
});
