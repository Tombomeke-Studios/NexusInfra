import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createHostPortsRouter, hostPortsInUse } from './hostPorts.js';

const LABEL = 'nexusinfra.deployment';

describe('hostPortsInUse', () => {
  it('lists what other containers publish, once per port and protocol', () => {
    const used = hostPortsInUse(
      [
        { Names: ['/earshot-api-1'], Labels: {}, Ports: [{ PublicPort: 8000, Type: 'tcp', IP: '192.168.0.229' }, { PublicPort: 8000, Type: 'tcp', IP: '::' }] },
        { Names: ['/traefik'], Ports: [{ PublicPort: 443, Type: 'tcp' }, { PublicPort: 443, Type: 'udp' }, { Type: 'tcp' }] },
      ],
      LABEL
    );
    expect(used).toEqual([
      { port: 443, protocol: 'tcp', container: 'traefik' },
      { port: 443, protocol: 'udp', container: 'traefik' },
      { port: 8000, protocol: 'tcp', container: 'earshot-api-1' },
    ]);
  });

  it('leaves out the panel’s own servers, which the orchestrator already tracks', () => {
    expect(hostPortsInUse([{ Names: ['/nexus-site'], Labels: { [LABEL]: 'd1' }, Ports: [{ PublicPort: 8081, Type: 'tcp' }] }], LABEL)).toEqual([]);
  });
});

describe('GET /ports/in-use', () => {
  it('answers the list, or 502 when Docker cannot be asked', async () => {
    const ok = express().use(createHostPortsRouter(async () => [{ port: 8000, protocol: 'tcp', container: 'earshot-api-1' }]));
    expect((await request(ok).get('/ports/in-use')).body).toEqual([{ port: 8000, protocol: 'tcp', container: 'earshot-api-1' }]);
    const down = express().use(createHostPortsRouter(async () => { throw new Error('docker down'); }));
    expect((await request(down).get('/ports/in-use')).status).toBe(502);
  });
});
