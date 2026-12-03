import { describe, it, expect } from 'vitest';
import { normalizeDomain, parseRangesText, proxyStatusLine, syncProblem, tcpContainerPorts } from './proxyView';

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
  const status = (over = {}) => ({ running: true, ports: { http: 80, https: 443 }, routes: 2, configuredPorts: { http: 80, https: 443 }, problem: null, ...over });

  it('says where a running proxy listens', () => {
    expect(proxyStatusLine({ enabled: true, agent: { reachable: true, status: status() } })).toEqual({ tone: 'ok', text: 'Running on ports 80 (HTTP) and 443 (HTTPS)' });
  });
  it('warns when switched on but not running', () => {
    expect(proxyStatusLine({ enabled: true, agent: { reachable: true, status: status({ running: false, ports: null }) } }).tone).toBe('warn');
  });
  it('says off plainly', () => {
    expect(proxyStatusLine({ enabled: false, agent: { reachable: true, status: status({ running: false, ports: null }) } })).toEqual({ tone: 'off', text: 'Off' });
  });
  it('names a node that cannot be asked, and wrong port settings', () => {
    expect(proxyStatusLine({ enabled: true, agent: { reachable: false, error: 'timeout' } }).text).toMatch(/could not be asked: timeout/);
    expect(proxyStatusLine({ enabled: true, agent: { reachable: true, status: status({ problem: 'PROXY_HTTP_PORT must be a port number' }) } }).text).toMatch(/PROXY_HTTP_PORT/);
  });
});

describe('syncProblem', () => {
  it('is nothing when the node took it, or there was no node to tell', () => {
    expect(syncProblem({ ok: true })).toBeNull();
    expect(syncProblem({ ok: true, skipped: true })).toBeNull();
  });
  it('says the save kept, and what the node said', () => {
    expect(syncProblem({ ok: false, error: 'port 80 is taken' })).toMatch(/^Saved, but the node did not take it: port 80 is taken/);
  });
});
