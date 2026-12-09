import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { InMemoryRepository } from './repository.js';
import { createApiRouter } from './api.js';
import {
  DEFAULT_LAN_RANGES,
  MAX_EXTRA_ENTRY_PORTS,
  MAX_LAN_RANGES,
  createProxyRouter,
  createProxySync,
  entryPortBusy,
  entryPortsOf,
  extraEntryPorts,
  extraPortCount,
  publishedHostPort,
  routeConflict,
  parseDomain,
  parseEntry,
  parseLanRanges,
  addressFromAgentUrl,
  nodeAddress,
  parseProxyAddress,
  parseRouteChange,
  parseRouteInput,
  planCluster,
} from './proxyRoutes.js';
import type { NodeRecord, ProxyRouteRecord } from './types.js';

describe('parseDomain', () => {
  it.each([
    ['shop.example.com', 'shop.example.com'],
    ['  Shop.Example.COM. ', 'shop.example.com'],
    ['xn--bcher-kva.example', 'xn--bcher-kva.example'],
    ['nas.lan', 'nas.lan'],
  ])('takes %j as %s', (raw, domain) => {
    expect(parseDomain(raw)).toEqual({ domain });
  });

  it.each([
    ['nothing', ''],
    ['not a string', 42],
    ['one label', 'localhost'],
    ['a wildcard', '*.example.com'],
    ['an IPv4 address', '192.168.0.10'],
    ['an IPv6 address', '::1'],
    ['non-ASCII (lookalike names)', 'bücher.example'],
    ['a backtick', 'a`b.example.com'],
    ['an underscore', 'a_b.example.com'],
    ['a space', 'a b.example.com'],
    ['a label over 63 characters', `${'a'.repeat(64)}.com`],
    ['a numeric top label', 'example.123'],
  ])('refuses %s', (_why, raw) => {
    expect(parseDomain(raw)).toHaveProperty('error');
  });
});

describe('parseLanRanges', () => {
  it('takes ranges and single addresses, trimmed and once each', () => {
    expect(parseLanRanges([' 10.0.0.0/8', '10.0.0.0/8', '192.168.1.20', 'fd00::/8'])).toEqual({ ranges: ['10.0.0.0/8', '192.168.1.20', 'fd00::/8'] });
  });
  it('takes null as back to the private ranges', () => {
    expect(parseLanRanges(null)).toEqual({ ranges: null });
  });
  it.each([
    ['an empty list', []],
    ['not a list', '10.0.0.0/8'],
    ['a word', ['lan']],
    ['a bad prefix', ['10.0.0.0/40']],
    ['too many', Array.from({ length: MAX_LAN_RANGES + 1 }, (_, i) => `10.0.${i}.0/24`)],
  ])('refuses %s', (_why, raw) => {
    expect(parseLanRanges(raw)).toHaveProperty('error');
  });
});

describe('parseRouteInput', () => {
  const both = [{ entryPort: 80, protocol: 'http' }, { entryPort: 443, protocol: 'https' }];
  it('is :80 HTTP and :443 HTTPS, LAN only, for an older client that names no port', () => {
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 80 })).toEqual({ domain: 'a.example.com', containerPort: 80, lanOnly: true, entries: both });
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: '8080', lanOnly: false })).toEqual({ domain: 'a.example.com', containerPort: 8080, lanOnly: false, entries: both });
  });
  it('is one route with an entry port and protocol: any port, any protocol', () => {
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 80, entryPort: '9000', protocol: 'http' })).toMatchObject({ entries: [{ entryPort: 9000, protocol: 'http' }] });
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 80, entryPort: 9443, protocol: 'https' })).toMatchObject({ entries: [{ entryPort: 9443, protocol: 'https' }] });
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 80, entryPort: 443 })).toMatchObject({ entries: [{ entryPort: 443, protocol: 'https' }] });
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 25565, entryPort: 25565 })).toMatchObject({ entries: [{ entryPort: 25565, protocol: 'minecraft' }] });
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 25565, entryPort: 25566, protocol: 'minecraft' })).toMatchObject({ entries: [{ entryPort: 25566, protocol: 'minecraft' }] });
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 7777, entryPort: 7777, protocol: 'tcp' })).toMatchObject({ lanOnly: true, entries: [{ entryPort: 7777, protocol: 'tcp' }] });
    // A client from before protocols.
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 80, entryPort: 9443, tls: true })).toMatchObject({ entries: [{ entryPort: 9443, protocol: 'https' }] });
  });
  it('makes TCP + UDP two routes on one port, and never holds UDP to the LAN', () => {
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 7777, entryPort: 7777, protocol: 'tcp+udp' })).toEqual({
      domain: 'a.example.com', containerPort: 7777, lanOnly: false, entries: [{ entryPort: 7777, protocol: 'tcp' }, { entryPort: 7777, protocol: 'udp' }],
    });
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 2456, entryPort: 2456, protocol: 'udp' })).toMatchObject({ lanOnly: false });
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 2456, entryPort: 2456, protocol: 'udp', lanOnly: true })).toEqual({ error: expect.stringMatching(/UDP route cannot be LAN only/) });
  });
  it.each([
    ['an entry port that is not a number', { entryPort: 'web', protocol: 'http' }],
    ['port 0', { entryPort: 0, protocol: 'http' }],
    ['an extra port that does not say its protocol', { entryPort: 9000 }],
    ['HTTPS on 80', { entryPort: 80, protocol: 'https' }],
    ['HTTP on 443', { entryPort: 443, protocol: 'http' }],
    ['TCP on 25565', { entryPort: 25565, protocol: 'tcp' }],
    ['an unknown protocol', { entryPort: 9000, protocol: 'sctp' }],
    ['a protocol without a port', { protocol: 'https' }],
  ])('refuses %s', (_why, entry) => {
    expect(parseRouteInput({ domain: 'a.example.com', containerPort: 80, ...entry })).toHaveProperty('error');
  });
  it.each([
    [{ domain: 'a.example.com' }],
    [{ domain: 'a.example.com', containerPort: 0 }],
    [{ domain: 'a.example.com', containerPort: 70000 }],
    [{ domain: 'a.example.com', containerPort: '80/udp' }],
    [{ domain: 'a.example.com', containerPort: 80, lanOnly: 'yes' }],
    [{ domain: 'nope', containerPort: 80 }],
  ])('refuses %j', (body) => {
    expect(parseRouteInput(body)).toHaveProperty('error');
  });
});

describe('parseRouteChange', () => {
  it('takes a port, LAN only, or both', () => {
    expect(parseRouteChange({ containerPort: '8080' })).toEqual({ containerPort: 8080 });
    expect(parseRouteChange({ lanOnly: false })).toEqual({ lanOnly: false });
    expect(parseRouteChange({ containerPort: 80, lanOnly: true })).toEqual({ containerPort: 80, lanOnly: true });
  });
  it('moves a route to another entry port, keeping its protocol unless told', () => {
    const http = { entryPort: 9000, protocol: 'http' as const };
    expect(parseRouteChange({ entryPort: 9001 }, http)).toEqual({ entryPort: 9001 });
    expect(parseRouteChange({ protocol: 'https' }, http)).toEqual({ protocol: 'https' });
    expect(parseRouteChange({ tls: true }, http)).toEqual({ protocol: 'https' });
    expect(parseRouteChange({ entryPort: 443 }, http)).toEqual({ entryPort: 443, protocol: 'https' });
    expect(parseRouteChange({ entryPort: 25565 }, http)).toEqual({ entryPort: 25565, protocol: 'minecraft' });
    expect(parseRouteChange({ entryPort: 9000, protocol: 'http' }, http)).toHaveProperty('error');
    expect(parseRouteChange({ protocol: 'https' }, { entryPort: 80, protocol: 'http' })).toHaveProperty('error');
  });
  it('opens a route to everyone when it becomes UDP, and will not hold UDP to the LAN', () => {
    expect(parseRouteChange({ protocol: 'udp' }, { entryPort: 7777, protocol: 'tcp' })).toEqual({ protocol: 'udp', lanOnly: false });
    expect(parseRouteChange({ lanOnly: true }, { entryPort: 7777, protocol: 'udp' })).toEqual({ error: expect.stringMatching(/UDP/) });
  });
  it.each([
    [{}],
    [{ containerPort: 0 }],
    [{ containerPort: '80/udp' }],
    [{ lanOnly: 'no' }],
    [{ domain: 'other.example.com', containerPort: 80 }],
  ])('refuses %j', (body) => {
    expect(parseRouteChange(body)).toHaveProperty('error');
  });
});

describe('parseEntry', () => {
  it('knows what 80, 443 and 25565 speak, and takes any other port with its protocol', () => {
    expect(parseEntry(80, undefined)).toEqual({ entryPort: 80, protocol: 'http' });
    expect(parseEntry('443', undefined)).toEqual({ entryPort: 443, protocol: 'https' });
    expect(parseEntry(25565, undefined)).toEqual({ entryPort: 25565, protocol: 'minecraft' });
    expect(parseEntry(9000, 'udp')).toEqual({ entryPort: 9000, protocol: 'udp' });
  });
  it.each([
    ['HTTPS on 80', 80, 'https', /always HTTP/],
    ['HTTP on 443', 443, 'http', /always HTTPS/],
    ['UDP on 25565', 25565, 'udp', /always Minecraft/],
    ['port 0', 0, 'http', /port number/],
    ['no protocol on another port', 9000, undefined, /say what port 9000 speaks/],
    ['an unknown protocol', 9000, 'yes', /protocol must be one of/],
  ])('refuses %s', (_why, port, protocol, error) => {
    expect(parseEntry(port, protocol)).toEqual({ error: expect.stringMatching(error) });
  });
});

describe('entryPortsOf', () => {
  it('sorts the extra ports routes use by what opens them, once each, leaving out 80, 443 and 25565', () => {
    const ports = entryPortsOf([
      { entryPort: 9443, protocol: 'https' },
      { entryPort: 80, protocol: 'http' },
      { entryPort: 9000, protocol: 'http' },
      { entryPort: 9443, protocol: 'http' },
      { entryPort: 25565, protocol: 'minecraft' },
      { entryPort: 25566, protocol: 'minecraft' },
      { entryPort: 7777, protocol: 'udp' },
      { entryPort: 7777, protocol: 'tcp' },
    ]);
    expect(ports).toEqual({ web: [9000, 9443], game: [25566], streams: [{ port: 7777, protocol: 'tcp' }, { port: 7777, protocol: 'udp' }] });
    expect(extraPortCount(ports)).toBe(5);
    expect(extraEntryPorts([{ entryPort: 9000, protocol: 'http' }, { entryPort: 7777, protocol: 'udp' }])).toEqual(['9000', '7777/udp']);
  });
});

describe('routeConflict', () => {
  const web = { domain: 'a.example.com', entryPort: 443, protocol: 'https' as const, serverName: 'site' };
  const mc = { domain: 'a.example.com', entryPort: 25565, protocol: 'minecraft' as const, serverName: 'mc' };
  const tcp = { domain: 'terraria.example.com', entryPort: 7777, protocol: 'tcp' as const, serverName: 'terraria' };
  it('lets one domain carry a website, a Minecraft server and anything else, each on its own port', () => {
    expect(routeConflict({ domain: 'a.example.com', entryPort: 9000, protocol: 'http' }, [web, mc])).toBeNull();
    expect(routeConflict({ domain: 'a.example.com', entryPort: 25565, protocol: 'minecraft' }, [web])).toBeNull();
    expect(routeConflict({ domain: 'a.example.com', entryPort: 80, protocol: 'http' }, [mc])).toBeNull();
    expect(routeConflict({ domain: 'b.example.com', entryPort: 25565, protocol: 'minecraft' }, [mc])).toBeNull();
  });
  it('refuses a name on a web or Minecraft port it already has, naming where it goes', () => {
    expect(routeConflict({ domain: 'a.example.com', entryPort: 443, protocol: 'https' }, [web])).toBe('a.example.com already goes to site on port 443');
    expect(routeConflict({ domain: 'a.example.com', entryPort: 25565, protocol: 'minecraft' }, [mc])).toMatch(/already goes to mc/);
  });
  it('gives a TCP or UDP port to one server, whatever the name — but TCP and UDP on one number are two', () => {
    expect(routeConflict({ domain: 'other.example.com', entryPort: 7777, protocol: 'tcp' }, [tcp])).toMatch(/7777 TCP already goes to terraria \(as terraria.example.com\)/);
    expect(routeConflict({ domain: 'terraria.example.com', entryPort: 7777, protocol: 'udp' }, [tcp])).toBeNull();
    expect(routeConflict({ domain: 'x.example.com', entryPort: 7777, protocol: 'udp' }, [{ ...tcp, protocol: 'udp' }])).toMatch(/UDP already goes/);
  });
  it('keeps one kind per port: web, Minecraft or TCP', () => {
    expect(routeConflict({ domain: 'b.example.com', entryPort: 7777, protocol: 'http' }, [tcp])).toMatch(/already a TCP port/);
    expect(routeConflict({ domain: 'b.example.com', entryPort: 443, protocol: 'tcp' }, [web])).toMatch(/already a web port/);
    expect(routeConflict({ domain: 'b.example.com', entryPort: 9000, protocol: 'minecraft' }, [{ ...web, entryPort: 9000 }])).toMatch(/already a web port/);
    expect(routeConflict({ domain: 'b.example.com', entryPort: 9000, protocol: 'http' }, [{ ...web, entryPort: 9000 }])).toBeNull();
  });
});

describe('publishedHostPort', () => {
  it('finds the host port a server publishes a container port on, for that protocol', () => {
    const ports = { '30001': '7777', '30002': '2456/udp', '30003': '27015/tcp+udp' };
    expect(publishedHostPort(ports, 7777, 'tcp')).toBe(30001);
    expect(publishedHostPort(ports, 7777, 'udp')).toBeNull();
    expect(publishedHostPort(ports, 2456, 'udp')).toBe(30002);
    expect(publishedHostPort(ports, 27015, 'udp')).toBe(30003);
    expect(publishedHostPort(undefined, 7777, 'tcp')).toBeNull();
  });
});

describe('entryPortBusy', () => {
  const on = (over: Partial<Parameters<typeof entryPortBusy>[1]> = {}) => ({ node: { id: 'node-a', name: 'home' }, facts: { forward: 8480, game: 25565, hostAddress: null, http: 8081, https: 8443 }, servers: new Map(), external: new Map(), ...over });
  it('takes a port nothing holds, whatever the node\'s range for servers', () => {
    expect(entryPortBusy(9000, on())).toBeNull();
  });
  it.each([
    [8081, /its HTTP port on home/],
    [8443, /its HTTPS port on home/],
    [8480, /its forwarding port on home/],
    [25565, /its Minecraft port on home/],
  ])('refuses %i, a port of the node\'s own proxy', (port, error) => {
    expect(entryPortBusy(port, on())).toMatch(error);
  });
  it('assumes 80 and 443 from an agent that did not say', () => {
    expect(entryPortBusy(80, on({ facts: undefined }))).toMatch(/HTTP port/);
  });
  it('lets a UDP port be one of the proxy\'s own TCP ports', () => {
    expect(entryPortBusy(8480, on(), 'udp')).toBeNull();
    expect(entryPortBusy(8480, on(), 'tcp')).toMatch(/forwarding port/);
  });
  it('refuses a port a server or another program publishes there, naming it', () => {
    expect(entryPortBusy(9000, on({ servers: new Map([[9000, 'shop']]) }))).toBe('port 9000 on home is published by shop');
    expect(entryPortBusy(9000, on({ external: new Map([[9000, 'earshot']]) }))).toMatch(/in use by earshot \(not managed by NexusInfra\)/);
  });
});

describe('parseProxyAddress', () => {
  it('takes one address, and clears with null or nothing', () => {
    expect(parseProxyAddress(' 192.168.0.50 ')).toEqual({ address: '192.168.0.50' });
    expect(parseProxyAddress('fd00::5')).toEqual({ address: 'fd00::5' });
    expect(parseProxyAddress(null)).toEqual({ address: null });
    expect(parseProxyAddress('')).toEqual({ address: null });
  });
  it.each(['box.lan', '192.168.0.0/24', '0.0.0.0', '::', 5])('refuses %j', (a) => {
    expect(parseProxyAddress(a)).toHaveProperty('error');
  });
});

const node = (over: Partial<NodeRecord> = {}): NodeRecord => ({
  id: 'node-a',
  name: 'node-a',
  location: null,
  ipAddress: null,
  agentUrl: 'http://agent-a:9100',
  lastHeartbeat: new Date().toISOString(),
  cpuPercent: null,
  cpuCores: null,
  ramUsedMb: null,
  ramTotalMb: null,
  diskUsedGb: null,
  diskTotalGb: null,
  maintenance: false,
  portRangeStart: null,
  portRangeEnd: null,
  connection: 'direct',
  proxyRole: 'entry',
  proxyAddress: '192.168.0.50',
  proxyLanRanges: null,
  ...over,
});

const routeRecord = (over: Partial<ProxyRouteRecord>): ProxyRouteRecord => ({
  id: 'r1',
  deploymentId: 'dep-1',
  domain: 'a.example.com',
  containerPort: 80,
  lanOnly: true,
  entryPort: 80,
  protocol: 'http',
  createdBy: 'admin',
  createdAt: new Date().toISOString(),
  ...over,
});

describe('where a node is reached', () => {
  it('takes the IP in an agent link, never a name or loopback', () => {
    expect(addressFromAgentUrl('http://192.168.0.50:9100')).toBe('192.168.0.50');
    expect(addressFromAgentUrl('http://[fd00::5]:9100')).toBe('fd00::5');
    for (const url of ['http://node-agent:9100', 'http://127.0.0.1:9100', 'not a url', null]) expect(addressFromAgentUrl(url)).toBeNull();
  });

  it('prefers a typed address, then the agent link, then what the machine says', () => {
    const facts = { forward: 8480, hostAddress: '192.168.0.229' };
    expect(nodeAddress({ proxyAddress: '10.0.0.9', agentUrl: 'http://192.168.0.50:9100' }, facts)).toEqual({ address: '10.0.0.9', source: 'set' });
    expect(nodeAddress({ proxyAddress: null, agentUrl: 'http://192.168.0.50:9100' }, facts)).toEqual({ address: '192.168.0.50', source: 'agent-link' });
    expect(nodeAddress({ proxyAddress: null, agentUrl: 'http://node-agent:9100' }, facts)).toEqual({ address: '192.168.0.229', source: 'machine' });
    expect(nodeAddress({ proxyAddress: null, agentUrl: 'http://node-agent:9100' })).toBeNull();
  });
});

describe('planCluster', () => {
  const entry = node();
  const inner = node({ id: 'node-b', name: 'gpu', proxyRole: 'internal', proxyAddress: '192.168.0.229' });
  const deployments = [
    { id: 'dep-1', nodeId: 'node-a' },
    { id: 'dep-2', nodeId: 'node-b' },
  ];
  const routes = [routeRecord({}), routeRecord({ id: 'r2', deploymentId: 'dep-2', domain: 'b.example.com', lanOnly: false })];
  const ports = new Map([
    ['node-a', { forward: 8480, hostAddress: null }],
    ['node-b', { forward: 9480, hostAddress: null }],
  ]);

  it('hands an entry node every domain: its own directly, the others to their node\'s forwarding port', () => {
    const { states } = planCluster([entry, inner], routes, deployments, ports);
    expect(states.get('node-a')).toEqual({
      role: 'entry',
      lanRanges: DEFAULT_LAN_RANGES,
      entryAddresses: ['192.168.0.50'],
      entryPorts: [],
      routes: [{ domain: 'a.example.com', deploymentId: 'dep-1', containerPort: 80, lanOnly: true, entryPort: 80, tls: false }],
      remoteRoutes: [{ domain: 'b.example.com', address: '192.168.0.229', port: 9480, lanOnly: false, entryPort: 80, tls: false }],
      gameRoutes: [],
      remoteGameRoutes: [],
      gamePorts: [],
      streamRoutes: [],
      remoteStreamRoutes: [],
    });
  });

  it('hands every proxy the extra ports the routes use, and each route its own port and protocol', () => {
    const onPorts = [
      routeRecord({ entryPort: 9443, protocol: 'https' }),
      routeRecord({ id: 'r2', deploymentId: 'dep-2', domain: 'a.example.com' }),
      routeRecord({ id: 'r3', deploymentId: 'dep-2', domain: 'b.example.com', entryPort: 9000, protocol: 'http' }),
    ];
    const { states } = planCluster([entry, inner], onPorts, deployments, ports);
    expect(states.get('node-a')!.entryPorts).toEqual([9000, 9443]);
    expect(states.get('node-b')!.entryPorts).toEqual([9000, 9443]);
    expect(states.get('node-a')!.routes).toEqual([expect.objectContaining({ domain: 'a.example.com', entryPort: 9443, tls: true })]);
    expect(states.get('node-a')!.remoteRoutes.map((r) => [r.domain, r.entryPort])).toEqual([['a.example.com', 80], ['b.example.com', 9000]]);
  });

  it('hands an internal node its own domains and who may forward to it', () => {
    const { states } = planCluster([entry, inner], routes, deployments, ports);
    expect(states.get('node-b')).toMatchObject({
      role: 'internal',
      entryAddresses: ['192.168.0.50'],
      routes: [{ domain: 'b.example.com', deploymentId: 'dep-2', containerPort: 80, lanOnly: false }],
      remoteRoutes: [],
    });
  });

  it('sends a domain from every entry node, whichever node its server is on', () => {
    const second = node({ id: 'node-c', name: 'nas', proxyAddress: '192.168.0.60' });
    const { states, reach } = planCluster([entry, inner, second], routes, deployments, new Map([...ports, ['node-c', { forward: 8480, hostAddress: null }]]));
    expect(states.get('node-c')!.remoteRoutes.map((r) => r.domain).sort()).toEqual(['a.example.com', 'b.example.com']);
    expect(states.get('node-b')!.entryAddresses).toEqual(['192.168.0.50', '192.168.0.60']);
    expect(reach.get('dep-1')).toEqual({ nodeId: 'node-a', entryNodeIds: ['node-a', 'node-c'], problem: null });
  });

  it('follows a server that moved', () => {
    const { states } = planCluster([entry, inner], routes, [{ id: 'dep-1', nodeId: 'node-b' }, deployments[1]], ports);
    expect(states.get('node-a')!.routes).toEqual([]);
    expect(states.get('node-a')!.remoteRoutes.map((r) => r.domain)).toEqual(['a.example.com', 'b.example.com']);
    expect(states.get('node-b')!.routes.map((r) => r.domain)).toEqual(['a.example.com', 'b.example.com']);
  });

  it('uses the node\'s own LAN ranges when it has them', () => {
    expect(planCluster([node({ proxyLanRanges: ['10.1.0.0/16'] })], routes, deployments, ports).states.get('node-a')!.lanRanges).toEqual(['10.1.0.0/16']);
  });

  it('never sends the route id, who made it or when', () => {
    expect(Object.keys(planCluster([entry], routes, deployments, ports).states.get('node-a')!.routes[0]).sort()).toEqual(['containerPort', 'deploymentId', 'domain', 'entryPort', 'lanOnly', 'tls']);
  });

  it.each([
    ['its proxy is off', { proxyRole: 'off' as const }, /reverse proxy is off on gpu/],
    ['it is behind NAT', { connection: 'outbound' as const }, /gpu is behind NAT/],
    ['no address can be found for it', { proxyAddress: null }, /no address could be found for gpu/],
  ])('keeps a domain but says why it is not reached when its node %s', (_why, over, problem) => {
    const { states, reach } = planCluster([entry, { ...inner, ...over }], routes, deployments, ports);
    expect(states.get('node-a')!.remoteRoutes).toEqual([]);
    expect(reach.get('dep-2')).toMatchObject({ nodeId: 'node-b', entryNodeIds: [], problem: expect.stringMatching(problem) });
  });

  it('waits for a node\'s forwarding port before sending there', () => {
    const { reach } = planCluster([entry, inner], routes, deployments, new Map([['node-a', { forward: 8480, hostAddress: null }]]));
    expect(reach.get('dep-2')!.problem).toMatch(/not reported its forwarding port/);
  });

  it('says when only the server\'s own node answers for it', () => {
    const second = node({ id: 'node-c', name: 'nas', proxyAddress: '192.168.0.60' });
    const { reach } = planCluster([node({ connection: 'outbound' }), second], routes, deployments, ports);
    expect(reach.get('dep-1')).toMatchObject({ entryNodeIds: ['node-a'], problem: expect.stringMatching(/^only node-a answers for it: node-a is behind NAT/) });
  });

  it('says when there is no entry node at all, or the server is not placed', () => {
    const { states, reach } = planCluster([inner], routes, [{ id: 'dep-1', nodeId: null }, deployments[1]], ports);
    expect(states.get('node-b')!.entryAddresses).toEqual([]);
    expect(reach.get('dep-2')!.problem).toMatch(/no node is an entry node/);
    expect(reach.get('dep-1')).toMatchObject({ nodeId: null, problem: expect.stringMatching(/not placed/) });
  });

  it('uses the address each machine reports when none is typed, and follows it when it changes', () => {
    const detected = (a: string, b: string) =>
      new Map([
        ['node-a', { forward: 8480, hostAddress: a }],
        ['node-b', { forward: 9480, hostAddress: b }],
      ]);
    const nodes = [{ ...entry, proxyAddress: null }, { ...inner, proxyAddress: null }];
    const before = planCluster(nodes, routes, deployments, detected('192.168.0.229', '192.168.0.50'));
    expect(before.states.get('node-a')!.remoteRoutes[0].address).toBe('192.168.0.50');
    expect(before.states.get('node-b')!.entryAddresses).toEqual(['192.168.0.229']);
    const after = planCluster(nodes, routes, deployments, detected('192.168.0.230', '192.168.0.51'));
    expect(after.states.get('node-a')!.remoteRoutes[0].address).toBe('192.168.0.51');
    expect(after.states.get('node-b')!.entryAddresses).toEqual(['192.168.0.230']);
  });

  describe('Minecraft servers', () => {
    const mc = [
      routeRecord({ domain: 'mc.example.com', deploymentId: 'dep-2', containerPort: 25565, entryPort: 25565, protocol: 'minecraft' }),
      routeRecord({ id: 'r2', domain: 'mc.example.com', deploymentId: 'dep-2', containerPort: 8123 }),
    ];
    const placed = [{ id: 'dep-2', nodeId: 'node-b', type: 'minecraft-java' }];
    const facts = (over: Record<string, unknown> = {}) =>
      new Map([
        ['node-a', { forward: 8480, hostAddress: null, game: 25565, ...over }],
        ['node-b', { forward: 9480, hostAddress: null, game: 25566 }],
      ]);

    it('go to the router for games, and a web map on the same name to the web proxy', () => {
      const { states, routeReach } = planCluster([entry, inner], mc, placed, facts());
      expect(states.get('node-b')).toMatchObject({ gameRoutes: [{ domain: 'mc.example.com', containerPort: 25565, entryPort: 25565 }], routes: [{ domain: 'mc.example.com', entryPort: 80 }] });
      expect(states.get('node-a')).toMatchObject({ remoteGameRoutes: [{ domain: 'mc.example.com', address: '192.168.0.229', port: 25566, entryPort: 25565 }], remoteRoutes: [{ domain: 'mc.example.com', port: 9480 }] });
      expect(routeReach.get('r1')).toEqual({ nodeId: 'node-b', entryNodeIds: ['node-a'], problem: null });
    });

    it('take another Minecraft entry port as one more port for the router, always to the other node\'s own', () => {
      const two = [...mc, routeRecord({ id: 'r3', domain: 'mc.example.com', deploymentId: 'dep-2', containerPort: 25565, entryPort: 25570, protocol: 'minecraft' })];
      const { states } = planCluster([entry, inner], two, placed, facts());
      expect(states.get('node-a')!.gamePorts).toEqual([25570]);
      expect(states.get('node-a')!.remoteGameRoutes.map((r) => [r.entryPort, r.port])).toEqual([[25565, 25566], [25570, 25566]]);
    });

    it('leave the router\'s port alone while a server publishes it, and say whose it is', () => {
      const onEntry = [{ ...placed[0], nodeId: 'node-a' }];
      const { states, routeReach, reach } = planCluster([entry], mc, onEntry, facts(), new Map([['node-a', 'Survival']]));
      expect(states.get('node-a')!.gameRoutes).toEqual([]);
      expect(routeReach.get('r1')).toMatchObject({ entryNodeIds: [], problem: expect.stringMatching(/port 25565 on node-a is published by Survival/) });
      expect(routeReach.get('r2')).toMatchObject({ entryNodeIds: ['node-a'], problem: null });
      expect(reach.get('dep-2')).toMatchObject({ entryNodeIds: [], problem: expect.stringMatching(/published by Survival/) });
    });

    it('keep being tried when the router could not start, and say why', () => {
      const { states, routeReach } = planCluster([entry, inner], mc, placed, facts({ gameProblem: 'port 25565 is still in use' }));
      expect(states.get('node-a')!.remoteGameRoutes).toHaveLength(1);
      expect(routeReach.get('r1')).toMatchObject({ entryNodeIds: [], problem: 'port 25565 is still in use' });
    });

    it('wait for an agent that has the router', () => {
      expect(planCluster([entry, inner], mc, placed, facts({ game: null })).routeReach.get('r1')!.problem).toMatch(/update it/);
    });
  });

  describe('TCP and UDP routes', () => {
    const streams = [
      routeRecord({ id: 't1', domain: 'terraria.example.com', containerPort: 7777, entryPort: 7777, protocol: 'tcp' }),
      routeRecord({ id: 't2', domain: 'valheim.example.com', deploymentId: 'dep-2', containerPort: 2456, entryPort: 2456, protocol: 'udp', lanOnly: false }),
    ];
    const placed = (ports?: Record<string, string>) => [{ id: 'dep-1', nodeId: 'node-a' }, { id: 'dep-2', nodeId: 'node-b', name: 'Valheim', ports }];

    it('go from an entry node straight to its own server, and to another node\'s at the host port it publishes', () => {
      const { states, routeReach } = planCluster([entry, inner], streams, placed({ '30002': '2456/udp' }), ports);
      expect(states.get('node-a')).toMatchObject({
        streamRoutes: [{ domain: 'terraria.example.com', deploymentId: 'dep-1', containerPort: 7777, lanOnly: true, entryPort: 7777, protocol: 'tcp' }],
        remoteStreamRoutes: [{ domain: 'valheim.example.com', address: '192.168.0.229', port: 30002, lanOnly: false, entryPort: 2456, protocol: 'udp' }],
        entryPorts: [],
      });
      // An internal node gets none: entry nodes reach its server at its published port.
      expect(states.get('node-b')).toMatchObject({ streamRoutes: [], remoteStreamRoutes: [] });
      expect(routeReach.get('t2')).toEqual({ nodeId: 'node-b', entryNodeIds: ['node-a'], problem: null });
    });

    it('say why a server on another node cannot be reached when it publishes no such port', () => {
      const { states, routeReach } = planCluster([entry, inner], streams, placed({ '30002': '2456' }), ports);
      expect(states.get('node-a')!.remoteStreamRoutes).toEqual([]);
      expect(routeReach.get('t2')!.problem).toMatch(/Valheim is on gpu, and publishes no UDP host port for 2456 there/);
    });
  });

  it('hands nothing to a node without a proxy', () => {
    expect(planCluster([entry, { ...inner, proxyRole: 'off' }], routes, deployments, ports).states.has('node-b')).toBe(false);
  });
});

// ── The routes, against the real deployment router and an in-memory repository ──

const ADMIN = { id: 'user-admin', email: 'admin@example.com', platformRole: 'admin' as const };
const OWNER = { id: 'user-owner', email: 'owner@example.com', platformRole: 'user' as const };
const OUTSIDER = { id: 'user-outsider', email: 'outsider@example.com', platformRole: 'user' as const };

interface AgentCall {
  url: string;
  method: string;
  body: unknown;
}

describe('proxy routes', () => {
  let repo: InMemoryRepository;
  let calls: AgentCall[];
  /** What a node's agent answers a PUT with, by node; anything not here answers 200. */
  let putAnswer: Record<string, { status: number; body: unknown }>;
  /** The machine's address each node's agent reports, by node. */
  let hostAddress: Record<string, string>;
  let deploymentId: string;
  let sync: ReturnType<typeof createProxySync>;
  /** Ports other containers publish, by node, as the agents' `/ports/in-use` would say. */
  let inUse: Record<string, Map<number, string>>;

  const nodeOfUrl = (url: string) => /agent-([^:]+):/.exec(url)?.[1] ?? '';
  const fakeAgentFetch = async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const answer =
      method === 'PUT'
        ? (putAnswer[nodeOfUrl(url)] ?? { status: 200, body: { running: true, role: 'entry', ports: { http: 80, https: 443, forward: 8480 }, routes: 1 } })
        : { status: 200, body: { running: true, role: 'entry', ports: null, routes: null, configuredPorts: { http: 80, https: 443, forward: 8480 }, problem: null, hostAddress: hostAddress[nodeOfUrl(url)] ?? null } };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
  };

  const appFor = (principal: { id: string; platformRole: 'owner' | 'admin' | 'user' }) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as express.Request & { principal?: unknown }).principal = principal;
      (req as express.Request & { userId?: string }).userId = principal.id;
      next();
    });
    app.use(
      createApiRouter({
        repo,
        checkQuota: async () => ({ allowed: true, limit: Infinity }),
        getEntitlements: async () => null,
        publish: async () => true,
        purgeDeploymentData: async () => undefined,
        onServerDeleted: () => void sync.syncCluster(),
      })
    );
    app.use(createProxyRouter({ repo, sync, hostPortsInUse: async (nodeId) => inUse[nodeId] ?? new Map() }));
    return app;
  };
  const admin = () => appFor(ADMIN);

  beforeEach(async () => {
    repo = new InMemoryRepository();
    calls = [];
    putAnswer = {};
    hostAddress = {};
    inUse = {};
    sync = createProxySync({ repo, agentUrlFor: async (id) => `http://agent-${id}:9100`, agentFetch: fakeAgentFetch });
    for (const u of [ADMIN, OWNER, OUTSIDER]) {
      await repo.createUser({ id: u.id, email: u.email, displayName: u.id, passwordHash: '!', platformRole: u.platformRole });
    }
    for (const id of ['node-a', 'node-b']) {
      await repo.upsertNode({ id, name: id, lastHeartbeat: new Date().toISOString(), cpuPercent: 5, ramUsedMb: 500, ramTotalMb: 8000 });
    }
    deploymentId = (await request(appFor(OWNER)).post('/deployments').send({ name: 'site', dockerImage: 'nginx' })).body.id;
    await repo.updateDeploymentStatus(deploymentId, { status: 'running', containerId: 'c1', nodeId: 'node-a' });
    calls = [];
  });

  const addRoute = (body: Record<string, unknown> = { domain: 'shop.example.com', containerPort: 80 }) => request(admin()).post(`/deployments/${deploymentId}/routes`).send(body);
  const puts = () => calls.filter((c) => c.method === 'PUT');
  const lastPutTo = (nodeId: string) => puts().filter((c) => nodeOfUrl(c.url) === nodeId).at(-1)?.body as Record<string, unknown> | undefined;
  const makeEntry = (nodeId = 'node-a', address = '192.168.0.50') => request(admin()).patch(`/nodes/${nodeId}/proxy`).send({ role: 'entry', address });

  describe('who may', () => {
    it('lets the server\'s own owner see none of it — domains are administrators\' for now', async () => {
      expect((await request(appFor(OWNER)).get(`/deployments/${deploymentId}/routes`)).status).toBe(403);
      expect((await request(appFor(OWNER)).post(`/deployments/${deploymentId}/routes`).send({ domain: 'x.example.com', containerPort: 80 })).status).toBe(403);
      expect((await request(appFor(OWNER)).get('/nodes/node-a/proxy')).status).toBe(403);
      expect((await request(appFor(OWNER)).patch('/nodes/node-a/proxy').send({ role: 'entry', address: '192.168.0.50' })).status).toBe(403);
    });

    it('answers 404 to someone without access to the server, as every server route does', async () => {
      expect((await request(appFor(OUTSIDER)).get(`/deployments/${deploymentId}/routes`)).status).toBe(404);
    });
  });

  describe('node settings', () => {
    it('makes a node an entry node and hands it its picture', async () => {
      const res = await makeEntry();
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ role: 'entry', address: '192.168.0.50', lanRangesAreDefault: true, sync: { ok: true, nodes: [{ id: 'node-a', ok: true }] } });
      expect(puts()).toEqual([
        {
          url: 'http://agent-node-a:9100/proxy',
          method: 'PUT',
          body: {
            role: 'entry',
            lanRanges: DEFAULT_LAN_RANGES,
            entryAddresses: ['192.168.0.50'],
            entryPorts: [],
            routes: [],
            remoteRoutes: [],
            gameRoutes: [],
            remoteGameRoutes: [],
            gamePorts: [],
            streamRoutes: [],
            remoteStreamRoutes: [],
          },
        },
      ]);
    });

    it('finds the node\'s address itself when none is typed', async () => {
      hostAddress['node-a'] = '192.168.0.229';
      const res = await request(admin()).patch('/nodes/node-a/proxy').send({ role: 'entry' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ role: 'entry', address: null, effectiveAddress: { address: '192.168.0.229', source: 'machine' } });
      expect(lastPutTo('node-a')).toMatchObject({ entryAddresses: ['192.168.0.229'] });
    });

    it('lets a typed address win, and clearing it go back to the detected one', async () => {
      hostAddress['node-a'] = '192.168.0.229';
      expect((await makeEntry()).body.effectiveAddress).toEqual({ address: '192.168.0.50', source: 'set' });
      expect((await request(admin()).patch('/nodes/node-a/proxy').send({ address: null })).body.effectiveAddress).toEqual({ address: '192.168.0.229', source: 'machine' });
    });

    it('will not give two nodes one typed address', async () => {
      await makeEntry();
      expect((await request(admin()).patch('/nodes/node-b/proxy').send({ role: 'internal', address: '192.168.0.50' })).status).toBe(409);
    });

    it('tells the node when it is switched off, so its Traefik goes', async () => {
      await makeEntry();
      const res = await request(admin()).patch('/nodes/node-a/proxy').send({ role: 'off' });
      expect(res.body.sync.nodes).toEqual([expect.objectContaining({ id: 'node-a', ok: true })]);
      expect(lastPutTo('node-a')).toMatchObject({ role: 'off', routes: [], remoteRoutes: [] });
    });

    it('leaves nodes that have no proxy alone', async () => {
      await request(admin()).patch('/nodes/node-a/proxy').send({ lanRanges: ['10.0.0.0/8'], address: '192.168.0.50' });
      expect(puts()).toHaveLength(0);
    });

    it('re-hands every proxy its picture when one node changes, as the entry nodes are on every node\'s allowlist', async () => {
      await request(admin()).patch('/nodes/node-b/proxy').send({ role: 'internal', address: '192.168.0.229' });
      calls = [];
      await makeEntry();
      expect(lastPutTo('node-b')).toMatchObject({ role: 'internal', entryAddresses: ['192.168.0.50'] });
      // The internal node first, so it forwards before the entry node sends.
      expect(puts().map((c) => nodeOfUrl(c.url))).toEqual(['node-b', 'node-a']);
    });

    it('stores the node\'s own LAN ranges and resets them with null', async () => {
      const set = await request(admin()).patch('/nodes/node-a/proxy').send({ role: 'entry', address: '192.168.0.50', lanRanges: ['10.0.0.0/8'] });
      expect(set.body).toMatchObject({ lanRanges: ['10.0.0.0/8'], lanRangesAreDefault: false });
      expect(lastPutTo('node-a')).toMatchObject({ lanRanges: ['10.0.0.0/8'] });
      const reset = await request(admin()).patch('/nodes/node-a/proxy').send({ lanRanges: null });
      expect(reset.body).toMatchObject({ lanRanges: DEFAULT_LAN_RANGES, lanRangesAreDefault: true });
    });

    it('refuses bad settings and changes nothing', async () => {
      expect((await request(admin()).patch('/nodes/node-a/proxy').send({ role: 'on', address: '192.168.0.50' })).status).toBe(400);
      expect((await request(admin()).patch('/nodes/node-a/proxy').send({ enabled: true, address: 'box.lan' })).status).toBe(400);
      expect((await request(admin()).patch('/nodes/node-a/proxy').send({ lanRanges: ['everyone'] })).status).toBe(400);
      expect((await repo.listNodes()).find((n) => n.id === 'node-a')).toMatchObject({ proxyRole: 'off', proxyAddress: null, proxyLanRanges: null });
    });

    it('says what the node answered when it cannot comply, and keeps the setting', async () => {
      putAnswer['node-a'] = { status: 409, body: { error: 'another program on this machine holds one of the proxy\'s ports' } };
      const res = await makeEntry();
      expect(res.body.sync).toEqual({ ok: false, nodes: [{ id: 'node-a', name: 'node-a', ok: false, error: 'another program on this machine holds one of the proxy\'s ports' }] });
      expect(res.body.role).toBe('entry');
    });

    it('names an agent too old to have a proxy', async () => {
      putAnswer['node-a'] = { status: 404, body: {} };
      expect((await makeEntry()).body.sync.nodes[0].error).toMatch(/too old/);
    });

    it('shows the settings, the routes on the node with their server, the entry nodes and the agent\'s view', async () => {
      await makeEntry();
      await addRoute();
      const res = await request(admin()).get('/nodes/node-a/proxy');
      expect(res.body).toMatchObject({
        role: 'entry',
        address: '192.168.0.50',
        routes: [
          { domain: 'shop.example.com', serverName: 'site', entryPort: 80 },
          { domain: 'shop.example.com', serverName: 'site', entryPort: 443 },
        ],
        entryNodes: [{ id: 'node-a', name: 'node-a', address: '192.168.0.50' }],
        agent: { reachable: true },
      });
    });

    it('answers 404 for a node that does not exist', async () => {
      expect((await request(admin()).get('/nodes/nope/proxy')).status).toBe(404);
      expect((await request(admin()).patch('/nodes/nope/proxy').send({ role: 'off' })).status).toBe(404);
    });
  });

  describe('the cluster overview', () => {
    it('lists every node\'s proxy and every domain with where it answers', async () => {
      await makeEntry();
      await addRoute();
      const other = (await request(admin()).post('/deployments').send({ name: 'other', dockerImage: 'nginx' })).body.id;
      await repo.updateDeploymentStatus(other, { status: 'running', containerId: 'c2', nodeId: 'node-b' });
      await request(admin()).post(`/deployments/${other}/routes`).send({ domain: 'a.example.com', containerPort: 80 });
      const res = await request(admin()).get('/proxy');
      expect(res.status).toBe(200);
      expect(res.body.nodes).toEqual([
        expect.objectContaining({ id: 'node-a', role: 'entry', address: '192.168.0.50', agent: expect.objectContaining({ reachable: true }) }),
        expect.objectContaining({ id: 'node-b', role: 'off', address: null }),
      ]);
      const a = { domain: 'a.example.com', serverName: 'other', node: { id: 'node-b', name: 'node-b' }, entryNodeIds: [], problem: 'the reverse proxy is off on node-b' };
      const shop = { domain: 'shop.example.com', serverName: 'site', node: { id: 'node-a', name: 'node-a' }, entryNodeIds: ['node-a'], problem: null };
      // By domain, then port: the panel groups them.
      expect(res.body.routes).toEqual([
        expect.objectContaining({ ...a, entryPort: 80, protocol: 'http' }),
        expect.objectContaining({ ...a, entryPort: 443, protocol: 'https' }),
        expect.objectContaining({ ...shop, entryPort: 80 }),
        expect.objectContaining({ ...shop, entryPort: 443 }),
      ]);
      expect(res.body.entryPorts).toEqual([]);
    });

    it('is administrators only', async () => {
      expect((await request(appFor(OWNER)).get('/proxy')).status).toBe(403);
    });
  });

  describe('a server\'s routes', () => {
    beforeEach(async () => {
      await makeEntry();
      calls = [];
    });

    it('adds a new domain as a route on 80 and one on 443, records who made it, and hands the node its routes', async () => {
      const res = await addRoute({ domain: 'Shop.Example.com', containerPort: 80, lanOnly: false });
      expect(res.status).toBe(201);
      expect(res.body.routes).toEqual([
        expect.objectContaining({ domain: 'shop.example.com', entryPort: 80, protocol: 'http', containerPort: 80, lanOnly: false, createdBy: ADMIN.id }),
        expect.objectContaining({ domain: 'shop.example.com', entryPort: 443, protocol: 'https', containerPort: 80, lanOnly: false, createdBy: ADMIN.id }),
      ]);
      expect(res.body.sync).toMatchObject({ ok: true });
      const r = { domain: 'shop.example.com', deploymentId, containerPort: 80, lanOnly: false };
      expect(lastPutTo('node-a')).toMatchObject({ routes: [{ ...r, entryPort: 80, tls: false }, { ...r, entryPort: 443, tls: true }] });
      const events = (await repo.getDeployment(deploymentId))!.events;
      expect(events.some((e) => e.message === 'shop.example.com on :80 HTTP and :443 HTTPS now goes to port 80')).toBe(true);
    });

    it('routes a game\'s own port as Minecraft, TCP or UDP, never as a website', async () => {
      const make = async (eggId: string, body = {}) => (await request(admin()).post('/deployments').send({ name: eggId, eggId, ...body })).body.id;
      const add = (id: string, containerPort: number, entry = {}) => request(admin()).post(`/deployments/${id}/routes`).send({ domain: `p${containerPort}.example.com`, containerPort, ...entry });
      const mc = await make('minecraft-java', { hostPort: 'none' });
      expect((await add(mc, 25565)).body.error).toMatch(/game port, which does not speak HTTP — route it as Minecraft/);
      expect((await add(mc, 25565, { entryPort: 25565 })).status).toBe(201);
      const valheim = await make('valheim');
      const refused = await add(valheim, 2456);
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatch(/route it as TCP or UDP/);
      // Its own published port is taken on the entry node; another entry port goes to it.
      expect((await add(valheim, 2456, { entryPort: 2456, protocol: 'udp' })).body.error).toMatch(/port 2456 on node-a is published by valheim/);
      expect((await add(valheim, 2456, { entryPort: 2500, protocol: 'udp' })).status).toBe(201);
      expect((await add(valheim, 8080)).status).toBe(201);
    });

    it('says so for a game-port domain made before that was refused', async () => {
      const game = (await request(admin()).post('/deployments').send({ name: 'v', eggId: 'valheim' })).body.id;
      await repo.createProxyRoute({ deploymentId: game, domain: 'v.example.com', containerPort: 2456, lanOnly: true, entryPort: 80, protocol: 'http', createdBy: 'u' });
      const own = await request(admin()).get(`/deployments/${game}/routes`);
      expect(own.body.routes[0].gamePortProblem).toMatch(/game port/);
      const all = await request(admin()).get('/proxy');
      expect(all.body.routes.find((r: { domain: string }) => r.domain === 'v.example.com')).toMatchObject({ entryNodeIds: [], problem: expect.stringMatching(/game port/) });
    });

    it('lists a server\'s routes with its node and the entry nodes that answer for them', async () => {
      await addRoute();
      const res = await request(admin()).get(`/deployments/${deploymentId}/routes`);
      expect(res.body).toEqual({
        routes: [expect.objectContaining({ domain: 'shop.example.com', lanOnly: true, entryPort: 80 }), expect.objectContaining({ domain: 'shop.example.com', lanOnly: true, entryPort: 443 })],
        elsewhere: [],
        node: { id: 'node-a', name: 'node-a', role: 'entry' },
        entryNodes: [{ id: 'node-a', name: 'node-a', address: '192.168.0.50', serves: true }],
        problem: null,
      });
    });

    it('sends a domain on another node through the entry node, after asking that node its forwarding port', async () => {
      await request(admin()).patch('/nodes/node-b/proxy').send({ role: 'internal', address: '192.168.0.229' });
      await repo.updateDeploymentStatus(deploymentId, { status: 'running', containerId: 'c1', nodeId: 'node-b' });
      calls = [];
      await addRoute();
      expect(lastPutTo('node-b')).toMatchObject({ role: 'internal', routes: [{ domain: 'shop.example.com', entryPort: 80 }, { domain: 'shop.example.com', entryPort: 443 }], entryAddresses: ['192.168.0.50'] });
      const remote = { domain: 'shop.example.com', address: '192.168.0.229', port: 8480, lanOnly: true };
      expect(lastPutTo('node-a')).toMatchObject({ routes: [], remoteRoutes: [{ ...remote, entryPort: 80 }, { ...remote, entryPort: 443, tls: true }] });
      const res = await request(admin()).get(`/deployments/${deploymentId}/routes`);
      expect(res.body).toMatchObject({ node: { id: 'node-b', role: 'internal' }, entryNodes: [{ id: 'node-a', serves: true }], problem: null });
    });

    it('says why a domain is not reached when its server\'s node has no proxy', async () => {
      await repo.updateDeploymentStatus(deploymentId, { status: 'running', containerId: 'c1', nodeId: 'node-b' });
      await addRoute();
      const res = await request(admin()).get(`/deployments/${deploymentId}/routes`);
      expect(res.body).toMatchObject({ entryNodes: [{ id: 'node-a', serves: false }], problem: 'the reverse proxy is off on node-b' });
      expect(lastPutTo('node-a')).toMatchObject({ remoteRoutes: [] });
    });

    it('refuses a domain already routed anywhere, whatever its case', async () => {
      await addRoute();
      const res = await addRoute({ domain: 'SHOP.example.com', containerPort: 8080 });
      expect(res.status).toBe(409);
      expect(await repo.listProxyRoutes()).toHaveLength(2);
    });

    it('refuses a bad route without storing it', async () => {
      expect((await addRoute({ domain: 'shop.example.com`) || Host(`evil.com', containerPort: 80 })).status).toBe(400);
      expect(await repo.listProxyRoutes()).toHaveLength(0);
    });

    it('stores a route even when the node cannot be told, and says so', async () => {
      putAnswer['node-a'] = { status: 502, body: { error: 'daemon gone' } };
      const res = await addRoute();
      expect(res.status).toBe(201);
      expect(res.body.sync).toEqual({ ok: false, nodes: [{ id: 'node-a', name: 'node-a', ok: false, error: 'daemon gone' }] });
    });

    it('removes one route of a domain and hands the node what is left', async () => {
      const id = (await addRoute()).body.route.id;
      const res = await request(admin()).delete(`/deployments/${deploymentId}/routes/${id}`);
      expect(res.status).toBe(200);
      expect(await repo.listProxyRoutes()).toEqual([expect.objectContaining({ entryPort: 443 })]);
      expect(lastPutTo('node-a')).toMatchObject({ routes: [{ domain: 'shop.example.com', entryPort: 443 }] });
      expect((await repo.getDeployment(deploymentId))!.events.some((e) => e.message === 'shop.example.com on :80 HTTP no longer goes to this server')).toBe(true);
    });

    it('changes a route\'s port and who may use it, logs it, and hands the node the new route', async () => {
      const id = (await addRoute()).body.route.id;
      calls = [];
      const res = await request(admin()).patch(`/deployments/${deploymentId}/routes/${id}`).send({ containerPort: 8080, lanOnly: false });
      expect(res.status).toBe(200);
      expect(res.body.route).toMatchObject({ id, domain: 'shop.example.com', containerPort: 8080, lanOnly: false });
      expect(res.body.sync).toMatchObject({ ok: true });
      // Only that route: the domain on 443 still goes where it did.
      expect(lastPutTo('node-a')).toMatchObject({ routes: [{ entryPort: 80, containerPort: 8080, lanOnly: false }, { entryPort: 443, containerPort: 80, lanOnly: true }] });
      const events = (await repo.getDeployment(deploymentId))!.events;
      expect(events.some((e) => e.message === 'shop.example.com on :80 HTTP: port 80 → 8080, now open to everyone')).toBe(true);
    });

    it('refuses a bad change, a new domain, another server\'s route, and anyone but an administrator', async () => {
      const id = (await addRoute()).body.route.id;
      const patch = (body: Record<string, unknown>, server = deploymentId, app = admin()) => request(app).patch(`/deployments/${server}/routes/${id}`).send(body);
      expect((await patch({ containerPort: 0 })).status).toBe(400);
      expect((await patch({ domain: 'other.example.com' })).status).toBe(400);
      const other = (await request(admin()).post('/deployments').send({ name: 'other', dockerImage: 'nginx' })).body.id;
      expect((await patch({ containerPort: 8080 }, other)).status).toBe(404);
      expect((await patch({ containerPort: 8080 }, deploymentId, appFor(OWNER))).status).toBe(403);
      expect((await repo.listProxyRoutes()).find((r) => r.id === id)).toMatchObject({ containerPort: 80, lanOnly: true });
    });

    it('will not move a game server\'s domain onto its game port', async () => {
      const valheim = (await request(admin()).post('/deployments').send({ name: 'v', eggId: 'valheim' })).body.id;
      const id = (await request(admin()).post(`/deployments/${valheim}/routes`).send({ domain: 'v.example.com', containerPort: 8080 })).body.route.id;
      const res = await request(admin()).patch(`/deployments/${valheim}/routes/${id}`).send({ containerPort: 2456 });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/game port/);
    });

    it('will not remove another server\'s route through this one', async () => {
      const id = (await addRoute()).body.route.id;
      const other = (await request(admin()).post('/deployments').send({ name: 'other', dockerImage: 'nginx' })).body.id;
      expect((await request(admin()).delete(`/deployments/${other}/routes/${id}`)).status).toBe(404);
      expect(await repo.listProxyRoutes()).toHaveLength(2);
    });

    it('drops a deleted server\'s routes and tells the proxies', async () => {
      await addRoute();
      calls = [];
      expect((await request(appFor(OWNER)).delete(`/deployments/${deploymentId}`)).status).toBe(204);
      expect(await repo.listProxyRoutes()).toHaveLength(0);
      await new Promise((r) => setTimeout(r, 10));
      expect(lastPutTo('node-a')).toMatchObject({ routes: [] });
    });

    it('keeps a route for a server that is not placed yet, and says so', async () => {
      await repo.updateDeploymentStatus(deploymentId, { status: 'pending', containerId: null, nodeId: null });
      expect((await addRoute()).status).toBe(201);
      expect((await request(admin()).get(`/deployments/${deploymentId}/routes`)).body).toMatchObject({ node: null, problem: 'this server is not placed on a node' });
    });
  });

  describe('entry ports', () => {
    let other: string;
    /** The + on a domain: one more route, on a port of its own. */
    const addOn = (server: string, body: Record<string, unknown>) => request(admin()).post(`/deployments/${server}/routes`).send({ domain: 'shop.example.com', containerPort: 3000, ...body });

    beforeEach(async () => {
      await makeEntry();
      other = (await request(appFor(OWNER)).post('/deployments').send({ name: 'api', dockerImage: 'nginx' })).body.id;
      await repo.updateDeploymentStatus(other, { status: 'running', containerId: 'c2', nodeId: 'node-a' });
      calls = [];
    });

    it('lets one domain go to one server on 80/443 and to another on any other port, opened on every proxy while it is used', async () => {
      expect((await addRoute()).status).toBe(201);
      const second = await addOn(other, { entryPort: 9000, tls: false });
      expect(second.status).toBe(201);
      expect(second.body.routes).toEqual([expect.objectContaining({ entryPort: 9000, protocol: 'http' })]);
      expect(lastPutTo('node-a')).toMatchObject({
        entryPorts: [9000],
        routes: [
          { domain: 'shop.example.com', deploymentId, containerPort: 80, entryPort: 80, tls: false },
          { domain: 'shop.example.com', deploymentId, containerPort: 80, entryPort: 443, tls: true },
          { domain: 'shop.example.com', deploymentId: other, containerPort: 3000, entryPort: 9000, tls: false },
        ],
      });
      const events = (await repo.getDeployment(other))!.events;
      expect(events.some((e) => e.message === 'shop.example.com on :9000 HTTP now goes to port 3000 (LAN only)')).toBe(true);
      expect((await request(admin()).get('/proxy')).body.entryPorts).toEqual(['9000']);
      // Gone when no route uses it any more.
      await request(admin()).delete(`/deployments/${other}/routes/${second.body.route.id}`);
      expect(lastPutTo('node-a')).toMatchObject({ entryPorts: [] });
    });

    it('lets two domains share an extra port, one HTTP and one HTTPS', async () => {
      expect((await addOn(other, { entryPort: 9000, tls: false })).status).toBe(201);
      expect((await addOn(deploymentId, { domain: 'api.example.com', entryPort: 9000, tls: true })).status).toBe(201);
      expect(lastPutTo('node-a')).toMatchObject({ entryPorts: [9000] });
    });

    it('says which of a server\'s domains\' ports other servers hold', async () => {
      await addRoute();
      await addOn(other, { entryPort: 9000, tls: false });
      const res = await request(admin()).get(`/deployments/${deploymentId}/routes`);
      expect(res.body.elsewhere).toEqual([{ domain: 'shop.example.com', entryPort: 9000, protocol: 'http', serverName: 'api' }]);
    });

    it('refuses a domain on a port it already has, naming where it goes', async () => {
      await addRoute();
      const taken = await addOn(other, { entryPort: 443 });
      expect(taken.status).toBe(409);
      expect(taken.body.error).toBe('shop.example.com already goes to site on port 443');
      // A new domain is both of its routes or neither.
      await addOn(other, { domain: 'b.example.com', entryPort: 443 });
      expect((await addRoute({ domain: 'b.example.com', containerPort: 80 })).status).toBe(409);
      expect((await repo.listProxyRoutes()).filter((r) => r.domain === 'b.example.com')).toHaveLength(1);
    });

    it('refuses a new port a server, another program or the proxy itself holds on an entry node, before anything changes', async () => {
      await repo.replacePortAllocations(deploymentId, 'node-a', [9000]);
      inUse['node-a'] = new Map([[9100, 'earshot']]);
      const byServer = await addOn(other, { entryPort: 9000, tls: false });
      expect(byServer.status).toBe(409);
      expect(byServer.body.error).toBe('port 9000 on node-a is published by site — every entry node opens the ports routes use');
      expect((await addOn(other, { entryPort: 9100, tls: false })).body.error).toMatch(/in use by earshot/);
      expect((await addOn(other, { entryPort: 8480, tls: false })).body.error).toMatch(/forwarding port on node-a/);
      expect(await repo.listProxyRoutes()).toEqual([]);
      expect(puts()).toEqual([]);
    });

    it('does not ask again about a port a route already opened, nor mind one held on a node that is not an entry node', async () => {
      await repo.replacePortAllocations(deploymentId, 'node-b', [9000]);
      expect((await addOn(other, { entryPort: 9000, tls: false })).status).toBe(201);
      // Our own proxy holds it now; that is no reason to refuse the next domain on it.
      inUse['node-a'] = new Map([[9000, 'nexusinfra-proxy']]);
      expect((await addOn(other, { domain: 'b.example.com', entryPort: 9000, tls: false })).status).toBe(201);
    });

    it('holds the cluster to its most extra ports', async () => {
      for (let i = 0; i < MAX_EXTRA_ENTRY_PORTS; i++) await repo.createProxyRoute({ deploymentId: other, domain: `d${i}.example.com`, containerPort: 80, lanOnly: true, entryPort: 9000 + i, protocol: 'http', createdBy: 'u' });
      const res = await addOn(other, { entryPort: 9500, tls: false });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/the most it opens/);
      expect((await addOn(other, { entryPort: 9000, tls: false })).status).toBe(201);
    });

    it('will not make a node an entry node while it holds a port the domains use', async () => {
      await addOn(other, { entryPort: 9000, tls: false });
      await repo.replacePortAllocations(other, 'node-b', [9000]);
      const res = await request(admin()).patch('/nodes/node-b/proxy').send({ role: 'entry', address: '192.168.0.229' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/port 9000 on node-b is published by api — an entry node opens every port the domains use/);
      expect((await request(admin()).patch('/nodes/node-b/proxy').send({ role: 'internal', address: '192.168.0.229' })).status).toBe(200);
    });

    it('moves a route to another port or protocol, logs it, and refuses a port another route of the domain has', async () => {
      await addRoute();
      const route = (await addOn(other, { entryPort: 9000, tls: false })).body.route;
      const moved = await request(admin()).patch(`/deployments/${other}/routes/${route.id}`).send({ entryPort: 9443, tls: true });
      expect(moved.status).toBe(200);
      expect(moved.body.route).toMatchObject({ entryPort: 9443, protocol: 'https' });
      expect(lastPutTo('node-a')).toMatchObject({ entryPorts: [9443] });
      expect((await repo.getDeployment(other))!.events.some((e) => e.message === 'shop.example.com on :9000 HTTP: :9000 HTTP → :9443 HTTPS')).toBe(true);
      const clash = await request(admin()).patch(`/deployments/${other}/routes/${route.id}`).send({ entryPort: 443 });
      expect(clash.status).toBe(409);
      expect((await repo.listProxyRoutes(other))[0]).toMatchObject({ entryPort: 9443, protocol: 'https' });
    });

    it('lets one name carry a website and a Minecraft server, like any other ports', async () => {
      const mc = (await request(admin()).post('/deployments').send({ name: 'mc', eggId: 'minecraft-java', hostPort: 'none' })).body.id;
      await repo.updateDeploymentStatus(mc, { status: 'running', containerId: 'c3', nodeId: 'node-a' });
      await addRoute({ domain: 'play.example.com', containerPort: 80 });
      const res = await request(admin()).post(`/deployments/${mc}/routes`).send({ domain: 'play.example.com', containerPort: 25565, entryPort: 25565 });
      expect(res.status).toBe(201);
      expect(res.body.routes).toEqual([expect.objectContaining({ entryPort: 25565, protocol: 'minecraft' })]);
      // Once per name on a Minecraft port, as on a web one; a second Minecraft port opens on the router.
      expect((await request(admin()).post(`/deployments/${mc}/routes`).send({ domain: 'play.example.com', containerPort: 25565, entryPort: 25565 })).status).toBe(409);
      expect((await request(admin()).post(`/deployments/${mc}/routes`).send({ domain: 'play.example.com', containerPort: 25565, entryPort: 25570, protocol: 'minecraft' })).status).toBe(201);
      expect(lastPutTo('node-a')).toMatchObject({ entryPorts: [], gamePorts: [25570] });
      // A Minecraft port is not also a web one.
      expect((await addOn(other, { domain: 'x.example.com', entryPort: 25570, protocol: 'http' })).body.error).toMatch(/already a Minecraft port/);
    });

    it('gives a TCP or UDP port to one server for every name, and both to one server in one go', async () => {
      const both = await addOn(other, { domain: 'terraria.example.com', containerPort: 7777, entryPort: 7777, protocol: 'tcp+udp' });
      expect(both.status).toBe(201);
      expect(both.body.routes).toEqual([
        expect.objectContaining({ entryPort: 7777, protocol: 'tcp', lanOnly: false }),
        expect.objectContaining({ entryPort: 7777, protocol: 'udp', lanOnly: false }),
      ]);
      expect(lastPutTo('node-a')).toMatchObject({
        entryPorts: [],
        streamRoutes: [
          { domain: 'terraria.example.com', deploymentId: other, containerPort: 7777, entryPort: 7777, protocol: 'tcp', lanOnly: false },
          { domain: 'terraria.example.com', deploymentId: other, containerPort: 7777, entryPort: 7777, protocol: 'udp', lanOnly: false },
        ],
      });
      expect((await request(admin()).get('/proxy')).body.entryPorts).toEqual(['7777', '7777/udp']);
      const taken = await addOn(deploymentId, { domain: 'other.example.com', containerPort: 7777, entryPort: 7777, protocol: 'udp' });
      expect(taken.status).toBe(409);
      expect(taken.body.error).toMatch(/port 7777 UDP already goes to api \(as terraria.example.com\)/);
      // The other server sees the port is taken.
      expect((await request(admin()).get(`/deployments/${deploymentId}/routes`)).body.elsewhere).toEqual(
        expect.arrayContaining([{ domain: 'terraria.example.com', entryPort: 7777, protocol: 'udp', serverName: 'api' }])
      );
      expect((await addOn(other, { domain: 'v.example.com', entryPort: 2456, protocol: 'udp', lanOnly: true })).status).toBe(400);
    });

    it('lets a UDP port be one the proxy itself uses for TCP', async () => {
      expect((await addOn(other, { entryPort: 8480, protocol: 'tcp' })).body.error).toMatch(/forwarding port on node-a/);
      expect((await addOn(other, { entryPort: 8480, protocol: 'udp' })).status).toBe(201);
    });
  });

  describe('syncCluster', () => {
    it('hands every node with a proxy its picture, and only those', async () => {
      await repo.registerNode({ id: 'node-a', proxyRole: 'entry', proxyAddress: '192.168.0.50' });
      await sync.syncCluster();
      expect(puts().map((c) => c.url)).toEqual(['http://agent-node-a:9100/proxy']);
    });

    it('asks every proxy again on a refresh, and follows a changed machine address', async () => {
      hostAddress['node-a'] = '192.168.0.229';
      await repo.registerNode({ id: 'node-a', proxyRole: 'entry' });
      await sync.syncCluster();
      expect(lastPutTo('node-a')).toMatchObject({ entryAddresses: ['192.168.0.229'] });
      hostAddress['node-a'] = '192.168.0.77';
      await sync.syncCluster();
      expect(lastPutTo('node-a')).toMatchObject({ entryAddresses: ['192.168.0.229'] });
      await sync.syncCluster({ refresh: true });
      expect(lastPutTo('node-a')).toMatchObject({ entryAddresses: ['192.168.0.77'] });
    });

    it('asks a node its forwarding port once, and again after its agent restarts', async () => {
      await repo.registerNode({ id: 'node-a', proxyRole: 'entry', proxyAddress: '192.168.0.50' });
      await sync.syncCluster();
      await sync.syncCluster();
      expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
      sync.forget('node-a');
      await sync.syncCluster();
      expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2);
    });
  });
});
