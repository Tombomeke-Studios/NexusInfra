import { describe, it, expect } from 'vitest';
import {
  DEFAULT_LAN_RANGES,
  ENTRY_PORT_HEADER,
  GAME_ENTRY,
  MAX_EXTRA_ENTRY_PORTS,
  MAX_LAN_RANGES,
  PROXY_LABEL,
  TRAEFIK_IMAGE,
  PROXY_SPEC_LABEL,
  entryPointFor,
  entryPortClash,
  isCidr,
  isNodeAddress,
  isRouteDomain,
  parseProxyState,
  proxyAliasFor,
  proxyNetworkFor,
  proxyPortsFromEnv,
  routedDeployments,
  streamPorts,
  tcpEntryPorts,
  traefikContainerSpec,
  traefikDynamicConfig,
  type ProxyState,
} from './proxy.js';
import { MANAGED_LABEL } from './runtime.js';

const route = { domain: 'shop.example.com', deploymentId: 'dep-1', containerPort: 80, lanOnly: false, entryPort: 80, tls: false };
/** The same domain on 443, as every new domain starts out: one route per entry port. */
const route443 = { ...route, entryPort: 443, tls: true };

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

const remote = { domain: 'far.example.com', address: '192.168.0.229', port: 8480, lanOnly: false, entryPort: 80, tls: false };
const base = { role: 'entry', lanRanges: ['10.0.0.0/8'], entryAddresses: ['192.168.0.50'], entryPorts: [], routes: [], remoteRoutes: [] };

describe('parseProxyState', () => {
  it('takes a well-formed request', () => {
    const parsed = parseProxyState({ ...base, routes: [route], remoteRoutes: [remote] });
    expect(parsed).toEqual({ state: { ...base, routes: [route], remoteRoutes: [remote], gameRoutes: [], remoteGameRoutes: [], gamePorts: [], streamRoutes: [], remoteStreamRoutes: [] } });
  });

  it('uses the default LAN ranges, and no entry nodes or routes, when none are given', () => {
    expect(parseProxyState({ role: 'off' })).toEqual({ state: { role: 'off', lanRanges: DEFAULT_LAN_RANGES, entryAddresses: [], entryPorts: [], routes: [], remoteRoutes: [], gameRoutes: [], remoteGameRoutes: [], gamePorts: [], streamRoutes: [], remoteStreamRoutes: [] } });
  });

  it('puts a route on 80 and 443 when an older orchestrator names no entry ports', () => {
    const old = { domain: route.domain, deploymentId: route.deploymentId, containerPort: route.containerPort, lanOnly: route.lanOnly };
    const oldRemote = { domain: remote.domain, address: remote.address, port: remote.port, lanOnly: remote.lanOnly };
    const parsed = parseProxyState({ ...base, routes: [old], remoteRoutes: [oldRemote] });
    expect('state' in parsed && parsed.state.routes.map((r) => [r.entryPort, r.tls])).toEqual([[80, false], [443, true]]);
    expect('state' in parsed && parsed.state.remoteRoutes.map((r) => [r.entryPort, r.tls])).toEqual([[80, false], [443, true]]);
  });

  it('takes the extra entry ports, sorted, and routes on them', () => {
    const parsed = parseProxyState({ ...base, entryPorts: [9443, 9000], routes: [route, { ...route, entryPort: 9000 }] });
    expect('state' in parsed && parsed.state.entryPorts).toEqual([9000, 9443]);
    expect('state' in parsed && parsed.state.routes.map((r) => r.entryPort)).toEqual([80, 9000]);
  });

  it('lets each route on an extra port say for itself whether it is HTTPS', () => {
    const parsed = parseProxyState({ ...base, entryPorts: [9000], routes: [{ ...route, entryPort: 9000 }, { ...route, domain: 'b.example.com', entryPort: 9000, tls: true }] });
    expect('state' in parsed && parsed.state.routes.map((r) => r.tls)).toEqual([false, true]);
  });

  it('lets one domain go to different places on different entry ports', () => {
    const parsed = parseProxyState({
      ...base,
      entryPorts: [9000],
      routes: [route, route443, { ...route, deploymentId: 'dep-2', entryPort: 9000 }],
      remoteRoutes: [{ ...remote, domain: 'other.example.com' }],
    });
    expect(parsed).toHaveProperty('state');
  });

  it('checks game routes as it does the others', () => {
    // 80 is an orchestrator from before: it meant the game router's own port.
    expect(parseProxyState({ ...base, gameRoutes: [route], remoteGameRoutes: [remote] })).toMatchObject({
      state: { gameRoutes: [{ ...route, entryPort: GAME_ENTRY }], remoteGameRoutes: [{ ...remote, entryPort: GAME_ENTRY }] },
    });
    expect(parseProxyState({ ...base, gameRoutes: [route, route] })).toHaveProperty('error');
    expect(parseProxyState({ ...base, gameRoutes: [{ ...route, domain: 'a`b' }] })).toHaveProperty('error');
    expect(parseProxyState({ ...base, role: 'internal', remoteGameRoutes: [remote] })).toHaveProperty('error');
  });

  it('lets one name carry a website and a Minecraft server, and Minecraft on more than one port', () => {
    const parsed = parseProxyState({
      ...base,
      gamePorts: [25566],
      routes: [route],
      gameRoutes: [{ ...route, entryPort: GAME_ENTRY }, { ...route, deploymentId: 'dep-2', entryPort: 25566 }],
    });
    expect('state' in parsed && parsed.state.gameRoutes.map((r) => [r.deploymentId, r.entryPort])).toEqual([['dep-1', GAME_ENTRY], ['dep-2', 25566]]);
    expect(parseProxyState({ ...base, gameRoutes: [{ ...route, entryPort: 25566 }] })).toEqual({ error: expect.stringMatching(/Minecraft entry port this cluster does not open/) });
    expect(parseProxyState({ ...base, entryPorts: [25566], gamePorts: [25566] })).toEqual({ error: expect.stringMatching(/both a web and a Minecraft/) });
    expect(parseProxyState({ ...base, gamePorts: [GAME_ENTRY] })).toHaveProperty('error');
  });

  describe('TCP and UDP routes', () => {
    const tcp = { domain: 'terraria.example.com', deploymentId: 'dep-3', containerPort: 7777, lanOnly: true, entryPort: 7777, protocol: 'tcp' };
    const udp = { ...tcp, domain: 'valheim.example.com', deploymentId: 'dep-4', containerPort: 2456, lanOnly: false, entryPort: 2456, protocol: 'udp' };
    const far = { domain: 'far.example.com', address: '192.168.0.229', port: 30001, lanOnly: false, entryPort: 7777, protocol: 'udp' };

    it('takes them on an entry node, here and on other nodes', () => {
      const parsed = parseProxyState({ ...base, streamRoutes: [tcp, udp], remoteStreamRoutes: [far] });
      expect(parsed).toMatchObject({ state: { streamRoutes: [tcp, udp], remoteStreamRoutes: [far] } });
    });

    it('gives a TCP or UDP port to one server, whatever the domain — but TCP and UDP on one number are two', () => {
      expect(parseProxyState({ ...base, streamRoutes: [tcp, { ...tcp, domain: 'other.example.com', deploymentId: 'dep-9' }] })).toEqual({ error: expect.stringMatching(/7777 TCP is routed twice/) });
      expect(parseProxyState({ ...base, streamRoutes: [tcp, { ...tcp, protocol: 'udp', lanOnly: false }] })).toHaveProperty('state');
    });

    it('refuses UDP as LAN only, a TCP port that is a web or Minecraft one, and any of them on another kind of node', () => {
      expect(parseProxyState({ ...base, streamRoutes: [{ ...udp, lanOnly: true }] })).toEqual({ error: expect.stringMatching(/UDP route cannot be LAN only/) });
      expect(parseProxyState({ ...base, entryPorts: [7777], streamRoutes: [tcp] })).toEqual({ error: expect.stringMatching(/web or Minecraft entry port/) });
      expect(parseProxyState({ ...base, streamRoutes: [{ ...tcp, entryPort: 443 }] })).toHaveProperty('error');
      expect(parseProxyState({ ...base, streamRoutes: [{ ...tcp, entryPort: GAME_ENTRY }] })).toHaveProperty('error');
      expect(parseProxyState({ ...base, streamRoutes: [{ ...tcp, protocol: 'sctp' }] })).toHaveProperty('error');
      expect(parseProxyState({ ...base, role: 'internal', streamRoutes: [tcp] })).toEqual({ error: 'only an entry node has TCP and UDP routes' });
    });

    it('counts every extra port, of any kind, toward the one bound', () => {
      const many = Array.from({ length: MAX_EXTRA_ENTRY_PORTS }, (_, i) => ({ ...udp, entryPort: 40000 + i }));
      expect(parseProxyState({ ...base, streamRoutes: many })).toHaveProperty('state');
      expect(parseProxyState({ ...base, entryPorts: [9000], streamRoutes: many })).toEqual({ error: expect.stringMatching(/at most/) });
    });

    it('lists the TCP ports an entry node opens, of every kind', () => {
      const parsed = parseProxyState({ ...base, entryPorts: [9000], gamePorts: [25566], streamRoutes: [tcp, udp] });
      expect('state' in parsed && tcpEntryPorts(parsed.state)).toEqual([7777, 9000, 25566]);
      expect(streamPorts([tcp, udp, { ...tcp, protocol: 'udp' } as typeof udp])).toEqual([{ port: 2456, protocol: 'udp' }, { port: 7777, protocol: 'tcp' }, { port: 7777, protocol: 'udp' }]);
    });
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
    ['an old route and a new one on the same port', { ...base, routes: [route443, { domain: route.domain, deploymentId: 'dep-2', containerPort: 80, lanOnly: false }] }],
    ['a domain both here and elsewhere', { ...base, routes: [route], remoteRoutes: [{ ...remote, domain: route.domain }] }],
    ['a remote route to a name', { ...base, remoteRoutes: [{ ...remote, address: 'evil.example.com' }] }],
    ['a remote route with no port', { ...base, remoteRoutes: [{ ...remote, port: undefined }] }],
    ['remote routes on an internal node', { ...base, role: 'internal', remoteRoutes: [remote] }],
    ['routes on a node without a proxy', { ...base, role: 'off', routes: [route] }],
    ['a domain on the same entry port twice', { ...base, routes: [route443, { ...route443, deploymentId: 'dep-2' }] }],
    ['a route on an entry port the cluster does not open', { ...base, routes: [{ ...route, entryPort: 9000 }] }],
    ['an entry port as text', { ...base, routes: [{ ...route, entryPort: '80' }] }],
    ['a route that does not say whether it is HTTPS', { ...base, routes: [{ ...route, tls: undefined }] }],
    ['HTTPS on 80', { ...base, routes: [{ ...route, tls: true }] }],
    ['plain HTTP on 443', { ...base, routes: [{ ...route443, tls: false }] }],
    ['80 as an extra entry port', { ...base, entryPorts: [80] }],
    ['an extra entry port twice', { ...base, entryPorts: [9000, 9000] }],
    ['an extra entry port as an object', { ...base, entryPorts: [{ port: 9000, tls: false }] }],
    ['too many extra entry ports', { ...base, entryPorts: Array.from({ length: MAX_EXTRA_ENTRY_PORTS + 1 }, (_, i) => 9000 + i) }],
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
  const state = (over: Partial<ProxyState> = {}): ProxyState => ({ role: 'entry', lanRanges: ['10.0.0.0/8'], entryAddresses: [], entryPorts: [], routes: [], remoteRoutes: [], gameRoutes: [], remoteGameRoutes: [], gamePorts: [], streamRoutes: [], remoteStreamRoutes: [], ...over });
  const parse = (s: ProxyState) => JSON.parse(traefikDynamicConfig(s));
  const routersOf = (config: { http: { routers: Record<string, Record<string, unknown>> } }) => Object.values(config.http.routers);

  it('routes a domain on HTTP and HTTPS to the server by its alias', () => {
    const config = parse(state({ routes: [route, route443] }));
    const routers = routersOf(config);
    expect(routers).toHaveLength(2);
    expect(routers.map((r) => r.entryPoints)).toEqual([['web'], ['websecure']]);
    for (const r of routers) expect(r.rule).toBe('Host(`shop.example.com`)');
    expect(routers[1].tls).toEqual({});
    const service = config.http.services[routers[0].service as string];
    expect(service.loadBalancer.servers).toEqual([{ url: `http://${proxyAliasFor('dep-1')}:80` }]);
  });

  it('sends a domain on another node to that node\'s forwarding port, keeping the Host', () => {
    const config = parse(state({ remoteRoutes: [remote, { ...remote, entryPort: 443, tls: true }, { ...remote, domain: 'six.example.com', address: 'fd00::5' }] }));
    const routers = routersOf(config);
    expect(routers.map((r) => r.entryPoints)).toEqual([['web'], ['websecure'], ['web']]);
    const urls = routers.map((r) => config.http.services[r.service as string].loadBalancer.servers[0].url);
    expect(urls).toEqual(['http://192.168.0.229:8480', 'http://192.168.0.229:8480', 'http://[fd00::5]:8480']);
    expect(config.http.services[routers[0].service as string].loadBalancer.passHostHeader).toBe(true);
  });

  it('tells the other node which entry port a request came in on, over whatever the client sent', () => {
    const config = parse(state({ entryPorts: [9000], remoteRoutes: [remote, { ...remote, entryPort: 9000 }] }));
    const routers = routersOf(config);
    expect(routers.map((r) => [r.entryPoints, r.middlewares])).toEqual([
      [['web'], ['entry-80']],
      [['p9000'], ['entry-9000']],
    ]);
    expect(config.http.middlewares['entry-9000']).toEqual({ headers: { customRequestHeaders: { [ENTRY_PORT_HEADER]: '9000' } } });
  });

  it('answers each route on its own entry port, with TLS where that route is HTTPS', () => {
    const config = parse(state({
      entryPorts: [8081, 9443],
      routes: [route, { ...route, entryPort: 9443, tls: true }, { ...route443, deploymentId: 'dep-2' }, { ...route, deploymentId: 'dep-2', entryPort: 8081 }, { ...route, domain: 'b.example.com', entryPort: 8081, tls: true }],
    }));
    const routers = routersOf(config).map((r) => ({ at: (r.entryPoints as string[])[0], to: r.service, tls: 'tls' in r }));
    expect(routers).toEqual([
      { at: 'web', to: 'srv-dep-1-80', tls: false },
      { at: 'p9443', to: 'srv-dep-1-80', tls: true },
      { at: 'websecure', to: 'srv-dep-2-80', tls: true },
      { at: 'p8081', to: 'srv-dep-2-80', tls: false },
      // Another domain on the same extra port, but HTTPS: Traefik tells the connections apart.
      { at: 'p8081', to: 'srv-dep-1-80', tls: true },
    ]);
  });

  it('keeps one domain on two entry ports apart when forwarded to the node it lives on', () => {
    const config = parse(state({
      role: 'internal',
      entryAddresses: ['192.168.0.50'],
      entryPorts: [9000],
      routes: [route443, { ...route, deploymentId: 'dep-2', entryPort: 9000 }],
    }));
    expect(routersOf(config).map((r) => [r.rule, r.service])).toEqual([
      [`Host(\`shop.example.com\`) && Header(\`${ENTRY_PORT_HEADER}\`, \`443\`)`, 'srv-dep-1-80'],
      [`Host(\`shop.example.com\`) && Header(\`${ENTRY_PORT_HEADER}\`, \`9000\`)`, 'srv-dep-2-80'],
    ]);
  });

  it('opens the node\'s own domains on the forwarding port to the entry nodes only', () => {
    const config = parse(state({ role: 'internal', entryAddresses: ['192.168.0.50'], routes: [{ ...route, lanOnly: true }, { ...route443, lanOnly: true }] }));
    const routers = routersOf(config);
    // No web or websecure on an internal node; LAN only was checked by the entry node.
    const fwd = { service: `srv-dep-1-80`, entryPoints: ['forward'], middlewares: ['from-entry', 'strip-entry'] };
    expect(routers).toEqual([
      { ...fwd, rule: `Host(\`shop.example.com\`) && Header(\`${ENTRY_PORT_HEADER}\`, \`80\`)` },
      // From an entry node too old to say: it meant 80/443, so the route on 80.
      { ...fwd, rule: 'Host(`shop.example.com`)' },
      { ...fwd, rule: `Host(\`shop.example.com\`) && Header(\`${ENTRY_PORT_HEADER}\`, \`443\`)` },
    ]);
    expect(config.http.middlewares).toEqual({
      'from-entry': { ipAllowList: { sourceRange: ['192.168.0.50'] } },
      'strip-entry': { headers: { customRequestHeaders: { [ENTRY_PORT_HEADER]: '' } } },
    });
  });

  it('opens nothing on the forwarding port while there is no entry node', () => {
    const config = parse(state({ role: 'internal', routes: [route] }));
    expect(config).toEqual({ http: { services: { 'srv-dep-1-80': expect.anything() } } });
  });

  it('puts LAN-only routes behind an allowlist of the given ranges, and only those', () => {
    const admin = { ...route, domain: 'admin.example.com', lanOnly: true };
    const config = parse(state({ routes: [route, route443, admin, { ...admin, entryPort: 443, tls: true }], remoteRoutes: [{ ...remote, lanOnly: true }] }));
    expect(config.http.middlewares['lan-only'].ipAllowList).toEqual({ sourceRange: ['10.0.0.0/8'] });
    expect(routersOf(config).filter((r) => (r.middlewares as string[] | undefined)?.includes('lan-only')).map((r) => r.rule)).toEqual([
      'Host(`admin.example.com`)',
      'Host(`admin.example.com`)',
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

  it('sends a TCP or UDP entry port to its one server, here by its alias and elsewhere at the port it publishes', () => {
    const config = parse(state({
      lanRanges: ['10.0.0.0/8', 'fd00::/8'],
      streamRoutes: [
        { domain: 'terraria.example.com', deploymentId: 'dep-3', containerPort: 7777, lanOnly: true, entryPort: 7777, protocol: 'tcp' },
        { domain: 'terraria.example.com', deploymentId: 'dep-3', containerPort: 7777, lanOnly: false, entryPort: 7777, protocol: 'udp' },
      ],
      remoteStreamRoutes: [{ domain: 'far.example.com', address: 'fd00::5', port: 30001, lanOnly: false, entryPort: 9999, protocol: 'tcp' }],
    }));
    expect(config.http).toBeUndefined();
    expect(config.tcp.routers.t7777).toEqual({ rule: 'HostSNI(`*`) && (ClientIP(`10.0.0.0/8`) || ClientIP(`fd00::/8`))', service: 'srv-dep-3-7777-tcp', entryPoints: ['t7777'] });
    expect(config.tcp.routers.t9999.rule).toBe('HostSNI(`*`)');
    expect(config.tcp.services['srv-dep-3-7777-tcp'].loadBalancer.servers).toEqual([{ address: `${proxyAliasFor('dep-3')}:7777` }]);
    expect(config.tcp.services[config.tcp.routers.t9999.service].loadBalancer.servers).toEqual([{ address: '[fd00::5]:30001' }]);
    // UDP matches nothing: no rule at all.
    expect(config.udp.routers.u7777).toEqual({ service: 'srv-dep-3-7777-udp', entryPoints: ['u7777'] });
  });
});

describe('entry ports', () => {
  it('names the entry point an entry port is', () => {
    expect([80, 443, 9000].map(entryPointFor)).toEqual(['web', 'websecure', 'p9000']);
  });

  it('refuses an extra entry port the node\'s proxy already uses for something else', () => {
    const ports = { http: 8081, https: 8443, forward: 8480, game: 25565 };
    expect(entryPortClash([9000], ports)).toBeNull();
    expect(entryPortClash([8081], ports)).toMatch(/PROXY_HTTP_PORT/);
    expect(entryPortClash([8480], ports)).toMatch(/PROXY_FORWARD_PORT/);
    expect(entryPortClash([25565], ports)).toMatch(/PROXY_GAME_PORT/);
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

  it('publishes the extra entry ports on an entry node, each on an unprivileged port of its own', () => {
    const s = make({ entryPorts: [9443, 81] });
    expect(s.HostConfig.PortBindings).toMatchObject({
      '20000/tcp': [{ HostIp: '0.0.0.0', HostPort: '81' }],
      '20001/tcp': [{ HostIp: '0.0.0.0', HostPort: '9443' }],
    });
    expect(s.Cmd).toEqual(expect.arrayContaining(['--entrypoints.p81.address=:20000', '--entrypoints.p9443.address=:20001']));
    expect(s.Labels['nexusinfra.proxy.entry-ports']).toBe('81,9443');
  });

  it('opens TCP and UDP routes\' entry ports on an entry node, each with its own protocol', () => {
    const s = make({ streamPorts: [{ port: 7777, protocol: 'udp' }, { port: 7777, protocol: 'tcp' }, { port: 2456, protocol: 'udp' }] });
    expect(s.HostConfig.PortBindings).toMatchObject({
      '21000/tcp': [{ HostIp: '0.0.0.0', HostPort: '7777' }],
      '22000/udp': [{ HostIp: '0.0.0.0', HostPort: '2456' }],
      '22001/udp': [{ HostIp: '0.0.0.0', HostPort: '7777' }],
    });
    expect(s.Cmd).toEqual(expect.arrayContaining(['--entrypoints.t7777.address=:21000/tcp', '--entrypoints.u2456.address=:22000/udp', '--entrypoints.u7777.address=:22001/udp']));
    expect(s.Labels['nexusinfra.proxy.stream-ports']).toBe('2456/udp,7777/tcp,7777/udp');
    expect(Object.keys(make({ role: 'internal', streamPorts: [{ port: 7777, protocol: 'tcp' }] }).HostConfig.PortBindings)).toEqual(['8480/tcp']);
    expect(s.Labels[PROXY_SPEC_LABEL]).not.toBe(spec.Labels[PROXY_SPEC_LABEL]);
  });

  it('opens no extra entry port on an internal node, and is not made again when the list changes', () => {
    const internal = make({ role: 'internal', entryPorts: [9000] });
    expect(Object.keys(internal.HostConfig.PortBindings)).toEqual(['8480/tcp']);
    expect(internal.Labels[PROXY_SPEC_LABEL]).toBe(make({ role: 'internal' }).Labels[PROXY_SPEC_LABEL]);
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
    expect(label(make({ entryPorts: [9000] }))).not.toBe(label(spec));
    expect(label(make({ entryPorts: [9000, 81] }))).toBe(label(make({ entryPorts: [81, 9000] })));
  });
});
