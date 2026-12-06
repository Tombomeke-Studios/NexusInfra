import { describe, it, expect } from 'vitest';
import {
  canBeLanOnly,
  containerPortsOf,
  dnsTargets,
  entryPortProblem,
  entryPortUrl,
  entryText,
  fixedProtocol,
  groupByDomain,
  normalizeDomain,
  parseRangesText,
  isNameRouted,
  opensNewPort,
  portsAroundProxy,
  proxyStatusLine,
  routeLabel,
  routerPortsText,
  suggestEntryPort,
  syncProblem,
  routeLines,
} from './proxyView';

describe('entry ports', () => {
  it('fixes what 80, 443 and 25565 speak, and leaves any other port to the line', () => {
    expect(fixedProtocol(80)).toBe('http');
    expect(fixedProtocol(443)).toBe('https');
    expect(fixedProtocol(25565)).toBe('minecraft');
    expect(fixedProtocol(9000)).toBeNull();
  });
  it('says a route\'s port and protocol', () => {
    expect(entryText({ entryPort: 443, protocol: 'https' })).toBe(':443 HTTPS');
    expect(entryText({ entryPort: 7777, protocol: 'tcp+udp' })).toBe(':7777 TCP + UDP');
  });
  it('knows which protocols go by name and which can be held to the LAN', () => {
    expect(isNameRouted('minecraft')).toBe(true);
    expect(isNameRouted('tcp')).toBe(false);
    expect(canBeLanOnly('tcp')).toBe(true);
    expect(canBeLanOnly('udp')).toBe(false);
    expect(canBeLanOnly('tcp+udp')).toBe(false);
  });
  it('lists the ports a router forwards, in order: 80, 443, 25565 with Minecraft, and the extra ones', () => {
    expect(routerPortsText(['9443', '9000'])).toBe('80, 443, 9000 and 9443');
    expect(routerPortsText(['7777/udp', '7777/tcp', '2500/udp'], true)).toBe('80, 443, 25565, 2500/udp, 7777/tcp and 7777/udp');
    expect(routerPortsText([])).toBe('80 and 443');
    expect(routerPortsText(undefined)).toBe('80 and 443');
  });
  it('groups routes by domain, keeping their order', () => {
    const a = { id: '1', domain: 'a.example.com' };
    const b = { id: '2', domain: 'b.example.com' };
    const a2 = { id: '3', domain: 'a.example.com' };
    expect(groupByDomain([a, a2, b])).toEqual([{ domain: 'a.example.com', routes: [a, a2] }, { domain: 'b.example.com', routes: [b] }]);
  });

  const known = [
    { id: '1', domain: 'a.example.com', entryPort: 80, protocol: 'http' as const, serverName: 'site' },
    { id: '2', domain: 'a.example.com', entryPort: 443, protocol: 'https' as const, serverName: 'site' },
    { id: '3', domain: 'a.example.com', entryPort: 25565, protocol: 'minecraft' as const, serverName: 'mc' },
    { id: '4', domain: 'b.example.com', entryPort: 7777, protocol: 'tcp' as const, serverName: 'terraria' },
  ];
  it('checks a typed entry port: a number, the protocol a fixed port speaks, and the API\'s port rules', () => {
    expect(entryPortProblem('', 'http', 'a.example.com', [])).toMatch(/1 to 65535/);
    expect(entryPortProblem('70000', 'tcp', 'a.example.com', [])).toMatch(/1 to 65535/);
    expect(entryPortProblem('80.5', 'http', 'a.example.com', [])).toMatch(/1 to 65535/);
    expect(entryPortProblem('80', 'tcp', 'a.example.com', [])).toBe(':80 is always HTTP');
    expect(entryPortProblem('25565', 'tcp+udp', 'a.example.com', [])).toBe(':25565 is always Minecraft');
    // A name once per web or Minecraft port; other names share it.
    expect(entryPortProblem('443', 'https', ' A.example.com ', known)).toBe('a.example.com on :443 already goes to site');
    expect(entryPortProblem('443', 'https', 'c.example.com', known)).toBeNull();
    expect(entryPortProblem('25565', 'minecraft', 'c.example.com', known)).toBeNull();
    // A TCP port reaches one server, whatever the name; UDP on the same number is its own socket.
    expect(entryPortProblem('7777', 'tcp', 'c.example.com', known)).toMatch(/^:7777 TCP already goes to terraria \(as b\.example\.com\)/);
    expect(entryPortProblem('7777', 'udp', 'c.example.com', known)).toBeNull();
    expect(entryPortProblem('7777', 'tcp+udp', 'c.example.com', known)).toMatch(/already goes to terraria/);
    // One kind per port.
    expect(entryPortProblem('7777', 'http', 'c.example.com', known)).toBe(':7777 is already a TCP port (b.example.com)');
    // The routes being changed don't count.
    expect(entryPortProblem('7777', 'tcp', 'b.example.com', known, ['4'])).toBeNull();
    expect(entryPortProblem('443', 'https', 'a.example.com', known, ['2'])).toBeNull();
  });
  it('suggests a free port for the next line of that protocol', () => {
    expect(suggestEntryPort('http', 'c.example.com', known)).toBe(80);
    expect(suggestEntryPort('http', 'a.example.com', known)).toBe(8080);
    expect(suggestEntryPort('minecraft', 'a.example.com', known)).toBe(25566);
    expect(suggestEntryPort('tcp', 'c.example.com', known, 7777)).toBe(9001);
    expect(suggestEntryPort('udp', 'c.example.com', known, 7777)).toBe(7777);
    expect(suggestEntryPort('tcp', 'c.example.com', known, 2456)).toBe(2456);
  });
  it('knows when a port is new to the entry nodes', () => {
    expect(opensNewPort('80', 'http', [])).toBe(false);
    expect(opensNewPort('7777', 'tcp', known)).toBe(false);
    expect(opensNewPort('7777', 'tcp+udp', known)).toBe(true);
    expect(opensNewPort('9000', 'http', known)).toBe(true);
    expect(opensNewPort('x', 'http', known)).toBe(false);
  });
});

describe('routeLines', () => {
  const r = (id: string, protocol: 'tcp' | 'udp' | 'http', over = {}) => ({ id, domain: 'g.example.com', deploymentId: 'd1', entryPort: 7777, containerPort: 7777, lanOnly: false, protocol, ...over });
  it('shows a TCP and a UDP route that differ in nothing else as one TCP + UDP line', () => {
    const lines = routeLines([r('u', 'udp'), r('t', 'tcp')]);
    expect(lines).toHaveLength(1);
    expect(lines[0].protocol).toBe('tcp+udp');
    expect(lines[0].members.map((m) => m.id)).toEqual(['t', 'u']);
  });
  it('keeps them apart when they go to other servers or container ports', () => {
    expect(routeLines([r('t', 'tcp'), r('u', 'udp', { deploymentId: 'd2' })]).map((l) => l.protocol)).toEqual(['tcp', 'udp']);
    expect(routeLines([r('t', 'tcp'), r('u', 'udp', { containerPort: 7778 })])).toHaveLength(2);
    expect(routeLines([r('h', 'http', { entryPort: 80 })])[0].members).toHaveLength(1);
  });
});

describe('container ports', () => {
  it('lists the container side of every mapping, once each, in order', () => {
    expect(containerPortsOf({ '8000': '80', '8443': '443', '9000': '80' })).toEqual([80, 443]);
    expect(containerPortsOf({ '27015': '27015/tcp+udp', '2456': '2456/udp', '3000': '3000/tcp' })).toEqual([2456, 3000, 27015]);
  });
  it('ignores what is not a port, and no mappings at all', () => {
    expect(containerPortsOf({ a: 'x', b: '70000' })).toEqual([]);
    expect(containerPortsOf(undefined)).toEqual([]);
  });
  it('finds the host ports that reach a routed port around the proxy, over the transport it uses', () => {
    const ports = { '8000': '80', '2456': '2456/udp', '27015': '27015/tcp+udp' };
    expect(portsAroundProxy(ports, [{ containerPort: 80, protocol: 'http' }])).toEqual(['8000']);
    expect(portsAroundProxy(ports, [{ containerPort: 2456, protocol: 'tcp' }])).toEqual([]);
    expect(portsAroundProxy(ports, [{ containerPort: 2456, protocol: 'udp' }, { containerPort: 27015, protocol: 'udp' }])).toEqual(['2456', '27015']);
  });
});

describe('normalizeDomain', () => {
  it('is what the API stores', () => {
    expect(normalizeDomain('  Shop.Example.COM. ')).toBe('shop.example.com');
  });
});

describe('parseRangesText', () => {
  it('takes ranges one per line, or separated by commas or spaces', () => {
    expect(parseRangesText('10.0.0.0/8\n192.168.0.0/16, fd00::/8  127.0.0.1\n\n')).toEqual(['10.0.0.0/8', '192.168.0.0/16', 'fd00::/8', '127.0.0.1']);
  });
});

describe('proxyStatusLine', () => {
  const status = (over = {}) => ({
    running: true,
    role: 'entry' as const,
    ports: { http: 80, https: 443, forward: 8480 },
    routes: 2,
    configuredPorts: { http: 80, https: 443, forward: 8480 },
    problem: null,
    ...over,
  });

  it('says where a running entry node listens', () => {
    expect(proxyStatusLine({ role: 'entry', agent: { reachable: true, status: status() } })).toEqual({ tone: 'ok', text: 'Running on ports 80 (HTTP) and 443 (HTTPS) · forwarding on 8480' });
    expect(proxyStatusLine({ role: 'entry', agent: { reachable: true, status: status({ ports: { http: 80, https: 443, forward: 8480, extra: [9000, 9443], streams: [{ port: 7777, protocol: 'udp' }] } }) } }).text).toBe(
      'Running on ports 80 (HTTP) and 443 (HTTPS), and 9000, 9443, 7777/udp · forwarding on 8480'
    );
  });
  it('gives an internal node only its forwarding port', () => {
    expect(proxyStatusLine({ role: 'internal', agent: { reachable: true, status: status({ role: 'internal', ports: { forward: 8480 } }) } })).toEqual({ tone: 'ok', text: 'Running · forwarding on 8480' });
  });
  it('warns when set but not running, or still in its old role', () => {
    expect(proxyStatusLine({ role: 'entry', agent: { reachable: true, status: status({ running: false, ports: null }) } }).tone).toBe('warn');
    expect(proxyStatusLine({ role: 'internal', agent: { reachable: true, status: status() } }).text).toMatch(/Still running as an entry node/);
  });
  it('says off plainly', () => {
    expect(proxyStatusLine({ role: 'off', agent: { reachable: true, status: status({ running: false, ports: null }) } })).toEqual({ tone: 'off', text: 'Off' });
  });
  it('names a node that cannot be asked, and wrong port settings', () => {
    expect(proxyStatusLine({ role: 'entry', agent: { reachable: false, error: 'timeout' } }).text).toMatch(/could not be asked: timeout/);
    expect(proxyStatusLine({ role: 'entry', agent: { reachable: true, status: status({ problem: 'PROXY_HTTP_PORT must be a port number' }) } }).text).toMatch(/PROXY_HTTP_PORT/);
  });
});

describe('dnsTargets', () => {
  it('lists the entry nodes that answer, by address', () => {
    expect(dnsTargets([{ address: '192.168.0.50', serves: true }, { address: '192.168.0.60', serves: true }])).toBe('192.168.0.50 or 192.168.0.60');
    expect(dnsTargets([{ address: '192.168.0.50', serves: true }, { address: '192.168.0.60', serves: false }])).toBe('192.168.0.50');
  });
  it('is nothing with no entry node to point at', () => {
    expect(dnsTargets([])).toBeNull();
    expect(dnsTargets([{ address: null }])).toBeNull();
  });
});

describe('syncProblem', () => {
  it('is nothing when every node took it, or there was no node to tell', () => {
    expect(syncProblem({ ok: true, nodes: [{ id: 'a', name: 'box', ok: true }] })).toBeNull();
    expect(syncProblem({ ok: true, nodes: [] })).toBeNull();
    expect(syncProblem(undefined)).toBeNull();
  });
  it('says the save kept, and what each node that failed said', () => {
    expect(
      syncProblem({
        ok: false,
        nodes: [
          { id: 'a', name: 'box', ok: false, error: 'port 80 is taken' },
          { id: 'b', name: 'gpu', ok: true },
          { id: 'c', name: 'nas', ok: false, error: 'timeout' },
        ],
      })
    ).toBe('Saved, but box did not take it: port 80 is taken; nas did not take it: timeout. It is tried again within five minutes.');
  });
});

describe('route names and links', () => {
  it('names a route by its domain, entry port and protocol', () => {
    expect(routeLabel({ domain: 'a.example.com', entryPort: 443, protocol: 'https' })).toBe('a.example.com on :443 HTTPS');
    expect(routeLabel({ domain: 'mc.example.com', entryPort: 25565, protocol: 'minecraft' })).toBe('mc.example.com on :25565 Minecraft');
  });
  it('links to a website at each entry port, without the port where the scheme implies it, and to nothing else', () => {
    expect(entryPortUrl('a.example.com', 80, 'http')).toBe('http://a.example.com/');
    expect(entryPortUrl('a.example.com', 443, 'https')).toBe('https://a.example.com/');
    expect(entryPortUrl('a.example.com', 9000, 'http')).toBe('http://a.example.com:9000/');
    expect(entryPortUrl('a.example.com', 9443, 'https')).toBe('https://a.example.com:9443/');
    expect(entryPortUrl('a.example.com', 25565, 'minecraft')).toBeNull();
    expect(entryPortUrl('a.example.com', 7777, 'tcp')).toBeNull();
  });
});
