import { describe, it, expect } from 'vitest';
import {
  DEFAULT_LAN_RANGES,
  MAX_LAN_RANGES,
  PROXY_LABEL,
  TRAEFIK_IMAGE,
  PROXY_SPEC_LABEL,
  isCidr,
  isNodeAddress,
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

describe('isNodeAddress', () => {
  it.each(['192.168.0.50', '10.0.0.7', 'fd00::5'])('accepts %s', (a) => expect(isNodeAddress(a)).toBe(true));
  it.each(['0.0.0.0', '::', 'node.lan', '10.0.0.0/8', '', 5])('refuses %s', (a) => expect(isNodeAddress(a)).toBe(false));
});

const remote = { domain: 'far.example.com', address: '192.168.0.229', port: 8480, lanOnly: false };
const base = { role: 'entry', lanRanges: ['10.0.0.0/8'], entryAddresses: ['192.168.0.50'], routes: [], remoteRoutes: [] };

describe('parseProxyState', () => {
  it('takes a well-formed request', () => {
    const parsed = parseProxyState({ ...base, routes: [route], remoteRoutes: [remote] });
    expect(parsed).toEqual({ state: { ...base, routes: [route], remoteRoutes: [remote], gameRoutes: [], remoteGameRoutes: [] } });
  });

  it('uses the default LAN ranges, and no entry nodes or routes, when none are given', () => {
    expect(parseProxyState({ role: 'off' })).toEqual({ state: { role: 'off', lanRanges: DEFAULT_LAN_RANGES, entryAddresses: [], routes: [], remoteRoutes: [], gameRoutes: [], remoteGameRoutes: [] } });
  });

  it('checks game routes as it does the others', () => {
    expect(parseProxyState({ ...base, gameRoutes: [route], remoteGameRoutes: [remote] })).toMatchObject({ state: { gameRoutes: [route], remoteGameRoutes: [remote] } });
    expect(parseProxyState({ ...base, routes: [route], gameRoutes: [route] })).toHaveProperty('error');
    expect(parseProxyState({ ...base, gameRoutes: [{ ...route, domain: 'a`b' }] })).toHaveProperty('error');
    expect(parseProxyState({ ...base, role: 'internal', remoteGameRoutes: [remote] })).toHaveProperty('error');
  });

  it('drops fields it does not know', () => {
    const parsed = parseProxyState({ ...base, routes: [{ ...route, extra: 'x' }], remoteRoutes: [{ ...remote, extra: 'x' }] });
    expect('state' in parsed && [parsed.state.routes[0], parsed.state.remoteRoutes[0]]).toEqual([route, remote]);
  });

  it('lets an internal node have its own routes', () => {
    expect(parseProxyState({ ...base, role: 'internal', routes: [route] })).toHaveProperty('state');
  });

  it.each([
    ['no role', { routes: [] }],
    ['the old on/off flag', { enabled: true, routes: [] }],
    ['an unknown role', { ...base, role: 'edge' }],
    ['an empty range list', { ...base, lanRanges: [] }],
    ['a bad range', { ...base, lanRanges: ['everyone'] }],
    ['too many ranges', { ...base, lanRanges: Array(MAX_LAN_RANGES + 1).fill('10.0.0.0/8') }],
    ['a bad entry address', { ...base, entryAddresses: ['10.0.0.0/8'] }],
    ['an entry address of every interface', { ...base, entryAddresses: ['0.0.0.0'] }],
    ['a bad domain', { ...base, routes: [{ ...route, domain: 'a`b.com' }] }],
    ['a bad server id', { ...base, routes: [{ ...route, deploymentId: '../x' }] }],
    ['port 0', { ...base, routes: [{ ...route, containerPort: 0 }] }],
    ['a port as text', { ...base, routes: [{ ...route, containerPort: '80' }] }],
    ['no LAN-only flag', { ...base, routes: [{ ...route, lanOnly: undefined }] }],
    ['a domain twice', { ...base, routes: [route, { ...route, deploymentId: 'dep-2' }] }],
    ['a domain both here and elsewhere', { ...base, routes: [route], remoteRoutes: [{ ...remote, domain: route.domain }] }],
    ['a remote route to a name', { ...base, remoteRoutes: [{ ...remote, address: 'evil.example.com' }] }],
    ['a remote route with no port', { ...base, remoteRoutes: [{ ...remote, port: undefined }] }],
    ['remote routes on an internal node', { ...base, role: 'internal', remoteRoutes: [remote] }],
    ['routes on a node without a proxy', { ...base, role: 'off', routes: [route] }],
  ])('refuses %s', (_why, body) => {
    expect(parseProxyState(body)).toHaveProperty('error');
  });
});

describe('networks and names', () => {
  it('gives each server its own network and an alias no other server shares', () => {
    expect(proxyNetworkFor('dep-1')).toBe('nexusinfra-proxy-dep-1');
    expect(proxyNetworkFor('dep-1', 'b')).toBe('nexusinfra-proxy-b-dep-1');
    expect(proxyAliasFor('dep-1')).not.toBe(proxyAliasFor('dep-2'));
  });

  it('lists each routed server once', () => {
    expect(routedDeployments([route, { ...route, domain: 'b.example.com' }, { ...route, deploymentId: 'dep-0' }])).toEqual(['dep-0', 'dep-1']);
  });
});

describe('traefikDynamicConfig', () => {
  const state = (over: Partial<ProxyState> = {}): ProxyState => ({ role: 'entry', lanRanges: ['10.0.0.0/8'], entryAddresses: [], routes: [], remoteRoutes: [], ...over });
  const parse = (s: ProxyState) => JSON.parse(traefikDynamicConfig(s));
  const routersOf = (config: { http: { routers: Record<string, Record<string, unknown>> } }) => Object.values(config.http.routers);

  it('routes a domain on HTTP and HTTPS to the server by its alias', () => {
    const config = parse(state({ routes: [route] }));
    const routers = routersOf(config);
    expect(routers).toHaveLength(2);
    expect(routers.map((r) => r.entryPoints)).toEqual([['web'], ['websecure']]);
    for (const r of routers) expect(r.rule).toBe('Host(`shop.example.com`)');
    expect(routers[1].tls).toEqual({});
    const service = config.http.services[routers[0].service as string];
    expect(service.loadBalancer.servers).toEqual([{ url: `http://${proxyAliasFor('dep-1')}:80` }]);
  });

  it('sends a domain on another node to that node\'s forwarding port, keeping the Host', () => {
    const config = parse(state({ remoteRoutes: [remote, { ...remote, domain: 'six.example.com', address: 'fd00::5' }] }));
    const routers = routersOf(config);
    expect(routers.map((r) => r.entryPoints)).toEqual([['web'], ['websecure'], ['web'], ['websecure']]);
    const urls = routers.map((r) => config.http.services[r.service as string].loadBalancer.servers[0].url);
    expect(urls).toEqual(['http://192.168.0.229:8480', 'http://192.168.0.229:8480', 'http://[fd00::5]:8480', 'http://[fd00::5]:8480']);
    expect(config.http.services[routers[0].service as string].loadBalancer.passHostHeader).toBe(true);
  });

  it('opens the node\'s own domains on the forwarding port to the entry nodes only', () => {
    const config = parse(state({ role: 'internal', entryAddresses: ['192.168.0.50'], routes: [{ ...route, lanOnly: true }] }));
    const routers = routersOf(config);
    // No web or websecure on an internal node; LAN only was checked by the entry node.
    expect(routers).toEqual([{ rule: 'Host(`shop.example.com`)', service: `srv-dep-1-80`, entryPoints: ['forward'], middlewares: ['from-entry'] }]);
    expect(config.http.middlewares).toEqual({ 'from-entry': { ipAllowList: { sourceRange: ['192.168.0.50'] } } });
  });

  it('opens nothing on the forwarding port while there is no entry node', () => {
    const config = parse(state({ role: 'internal', routes: [route] }));
    expect(config).toEqual({ http: { services: { 'srv-dep-1-80': expect.anything() } } });
  });

  it('puts LAN-only routes behind an allowlist of the given ranges, and only those', () => {
    const config = parse(state({ routes: [route, { ...route, domain: 'admin.example.com', lanOnly: true }], remoteRoutes: [{ ...remote, lanOnly: true }] }));
    expect(config.http.middlewares['lan-only'].ipAllowList).toEqual({ sourceRange: ['10.0.0.0/8'] });
    expect(routersOf(config).filter((r) => r.middlewares).map((r) => r.rule)).toEqual([
      'Host(`admin.example.com`)',
      'Host(`admin.example.com`)',
      'Host(`far.example.com`)',
      'Host(`far.example.com`)',
    ]);
  });

  it('never trusts a forwarded header for LAN-only', () => {
    const config = parse(state({ routes: [{ ...route, lanOnly: true }] }));
    expect(config.http.middlewares['lan-only'].ipAllowList.ipStrategy).toBeUndefined();
  });

  it('has no middleware when no route is LAN only, and no routers with no routes', () => {
    expect(parse(state({ routes: [route] })).http.middlewares).toBeUndefined();
    // Never an empty section: Traefik refuses the whole file for one.
    expect(parse(state())).toEqual({});
  });

  it('shares one service between two domains for the same server and port', () => {
    const config = parse(state({ routes: [route, { ...route, domain: 'www.example.com' }] }));
    expect(Object.keys(config.http.services)).toHaveLength(1);
  });
});

describe('proxyPortsFromEnv', () => {
  it('defaults to 80, 443 and 8480', () => {
    expect(proxyPortsFromEnv({})).toEqual({ http: 80, https: 443, forward: 8480, game: 25565 });
  });
  it('takes other ports, so it can run beside another proxy', () => {
    expect(proxyPortsFromEnv({ PROXY_HTTP_PORT: '8081', PROXY_HTTPS_PORT: '8443', PROXY_FORWARD_PORT: '9480', PROXY_GAME_PORT: '25566' })).toEqual({ http: 8081, https: 8443, forward: 9480, game: 25566 });
  });
  it.each([
    [{ PROXY_HTTP_PORT: 'eighty' }],
    [{ PROXY_HTTPS_PORT: '70000' }],
    [{ PROXY_HTTP_PORT: '0' }],
    [{ PROXY_HTTP_PORT: '443' }],
    [{ PROXY_FORWARD_PORT: '80' }],
    [{ PROXY_FORWARD_PORT: 'x' }],
  ])('refuses %o', (env) => {
    expect(proxyPortsFromEnv(env)).toHaveProperty('problem');
  });
});

describe('traefikContainerSpec', () => {
  const ports = { http: 80, https: 443, forward: 8480, game: 25565 };
  const make = (over: Partial<Parameters<typeof traefikContainerSpec>[0]> = {}) =>
    traefikContainerSpec({ name: 'nexusinfra-proxy', volume: 'nexusinfra-proxy-config', role: 'entry', ports, entryAddresses: [], ...over });
  const spec = make();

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

  it('publishes an entry node\'s ports onto its unprivileged ones', () => {
    expect(make({ ports: { http: 8081, https: 8443, forward: 9480, game: 25565 } }).HostConfig.PortBindings).toEqual({
      '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '8081' }],
      '8443/tcp': [{ HostIp: '0.0.0.0', HostPort: '8443' }],
      '8480/tcp': [{ HostIp: '0.0.0.0', HostPort: '9480' }],
    });
  });

  it('publishes only the forwarding port on an internal node', () => {
    const internal = make({ role: 'internal' });
    expect(internal.HostConfig.PortBindings).toEqual({ '8480/tcp': [{ HostIp: '0.0.0.0', HostPort: '8480' }] });
    expect(internal.Cmd.join(' ')).not.toMatch(/entrypoints\.web/);
  });

  it('trusts forwarded headers from the entry nodes only, and only on the forwarding port', () => {
    expect(spec.Cmd.join(' ')).not.toMatch(/trustedips/);
    const cmd = make({ entryAddresses: ['192.168.0.229', '192.168.0.50'] }).Cmd;
    expect(cmd.filter((c) => c.includes('trustedips'))).toEqual(['--entrypoints.forward.forwardedheaders.trustedips=192.168.0.229,192.168.0.50']);
  });

  it('is made again when its role, ports or entry nodes change, and not otherwise', () => {
    const label = (s: ReturnType<typeof make>) => s.Labels[PROXY_SPEC_LABEL];
    expect(label(make())).toBe(label(spec));
    expect(label(make({ entryAddresses: ['192.168.0.50', '192.168.0.229'] }))).toBe(label(make({ entryAddresses: ['192.168.0.229', '192.168.0.50'] })));
    expect(label(make({ role: 'internal' }))).not.toBe(label(spec));
    expect(label(make({ ports: { ...ports, forward: 9480 } }))).not.toBe(label(spec));
    expect(label(make({ entryAddresses: ['192.168.0.50'] }))).not.toBe(label(spec));
  });
});
