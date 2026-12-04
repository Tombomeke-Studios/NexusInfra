import { describe, it, expect } from 'vitest';
import { dnsTargets, normalizeDomain, parseRangesText, proxyStatusLine, syncProblem, tcpContainerPorts } from './proxyView';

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
