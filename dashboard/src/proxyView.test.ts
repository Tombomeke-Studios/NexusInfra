import { describe, it, expect } from 'vitest';
import {
  dnsTargets,
  entryPortProblem,
  entryPortUrl,
  entryText,
  fixedTls,
  groupByDomain,
  normalizeDomain,
  parseRangesText,
  portsTaken,
  proxyStatusLine,
  routeLabel,
  routerPortsText,
  suggestEntryPort,
  syncProblem,
  tcpContainerPorts,
} from './proxyView';

describe('entry ports', () => {
  it('fixes what 80 and 443 speak, and leaves any other port to the row', () => {
    expect(fixedTls(80)).toBe(false);
    expect(fixedTls(443)).toBe(true);
    expect(fixedTls(9000)).toBeNull();
  });
  it('says a route\'s port and protocol', () => {
    expect(entryText({ entryPort: 443, tls: true })).toBe(':443 HTTPS');
    expect(entryText({ entryPort: 9000, tls: false })).toBe(':9000 HTTP');
  });
  it('lists the ports a router forwards: 80, 443 and the ones the routes use', () => {
    expect(routerPortsText([9443, 9000])).toBe('80, 443, 9000 and 9443');
    expect(routerPortsText([])).toBe('80 and 443');
    expect(routerPortsText(undefined)).toBe('80 and 443');
  });
  it('groups routes by domain, keeping their order', () => {
    const a = { id: '1', domain: 'a.example.com' };
    const b = { id: '2', domain: 'b.example.com' };
    const a2 = { id: '3', domain: 'a.example.com' };
    expect(groupByDomain([a, a2, b])).toEqual([{ domain: 'a.example.com', routes: [a, a2] }, { domain: 'b.example.com', routes: [b] }]);
  });
  it('knows which ports a domain already goes somewhere on, apart from the route being changed', () => {
    const routes = [
      { id: '1', domain: 'a.example.com', entryPort: 443 },
      { id: '2', domain: 'a.example.com', entryPort: 80 },
      { id: '3', domain: 'a.example.com', entryPort: 9000 },
      { domain: 'a.example.com', entryPort: 9000 },
      { id: '4', domain: 'b.example.com', entryPort: 80 },
    ];
    expect(portsTaken(routes, ' A.example.com ')).toEqual([80, 443, 9000]);
    expect(portsTaken(routes, 'a.example.com', '1')).toEqual([80, 9000]);
    expect(portsTaken(routes, 'c.example.com')).toEqual([]);
  });
  it('checks a typed entry port: a port number this domain is not on yet', () => {
    expect(entryPortProblem('9000', [80, 443])).toBeNull();
    expect(entryPortProblem('443', [80, 443])).toBe('This domain already answers on :443');
    expect(entryPortProblem('', [])).toMatch(/1 to 65535/);
    expect(entryPortProblem('70000', [])).toMatch(/1 to 65535/);
    expect(entryPortProblem('80.5', [])).toMatch(/1 to 65535/);
  });
  it('suggests a free port for the next row', () => {
    expect(suggestEntryPort([80, 443])).toBe(8080);
    expect(suggestEntryPort([80, 443, 8080])).toBe(8443);
    expect(suggestEntryPort([8080, 8443, 9000, 9443, 9001])).toBe(9002);
  });
});

describe('tcpContainerPorts', () => {
  it('lists the container side of TCP mappings, once each, in order', () => {
    expect(tcpContainerPorts({ '8000': '80', '8443': '443', '9000': '80' })).toEqual([80, 443]);
  });
  it('keeps tcp+udp and drops UDP-only ports', () => {
    expect(tcpContainerPorts({ '27015': '27015/tcp+udp', '2456': '2456/udp', '3000': '3000/tcp' })).toEqual([3000, 27015]);
  });
  it('ignores what is not a port, and no mappings at all', () => {
    expect(tcpContainerPorts({ a: 'x', b: '70000' })).toEqual([]);
    expect(tcpContainerPorts(undefined)).toEqual([]);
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
    expect(proxyStatusLine({ role: 'entry', agent: { reachable: true, status: status({ ports: { http: 80, https: 443, forward: 8480, extra: [9000, 9443] } }) } }).text).toBe(
      'Running on ports 80 (HTTP) and 443 (HTTPS), and 9000, 9443 · forwarding on 8480'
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
  it('names a website route by its domain and entry port, a Minecraft one by its domain', () => {
    expect(routeLabel({ domain: 'a.example.com', entryPort: 443, tls: true })).toBe('a.example.com on :443 HTTPS');
    expect(routeLabel({ domain: 'mc.example.com', entryPort: 80, tls: false, game: true })).toBe('mc.example.com');
  });
  it('links to each entry port, without the port where the scheme implies it', () => {
    expect(entryPortUrl('a.example.com', 80, false)).toBe('http://a.example.com/');
    expect(entryPortUrl('a.example.com', 443, true)).toBe('https://a.example.com/');
    expect(entryPortUrl('a.example.com', 9000, false)).toBe('http://a.example.com:9000/');
    expect(entryPortUrl('a.example.com', 9443, true)).toBe('https://a.example.com:9443/');
  });
});
