import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createProxyRouter } from './proxyRoutes.js';
import { ProxyPortTakenError, type ProxyRuntime, type ProxyStatus } from './runtime.js';
import type { ProxyPorts, ProxyState } from './proxy.js';

class FakeProxy implements ProxyRuntime {
  applied: ProxyState[] = [];
  failWith: Error | null = null;
  inFlight = 0;
  maxInFlight = 0;
  async applyProxy(state: ProxyState, ports: ProxyPorts): Promise<ProxyStatus> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await new Promise((r) => setTimeout(r, 5));
    this.inFlight--;
    if (this.failWith) throw this.failWith;
    this.applied.push(state);
    const on = state.role !== 'off';
    return { running: on, role: state.role, ports: on ? { http: ports.http, https: ports.https, forward: ports.forward } : null, routes: state.routes.length };
  }
  async proxyStatus(): Promise<ProxyStatus> {
    return { running: true, role: 'entry', ports: { http: 80, https: 443, forward: 8480 }, routes: 1 };
  }
  async queryThroughProxy() {
    return null;
  }
}

const route = { domain: 'shop.example.com', deploymentId: 'dep-1', containerPort: 80, lanOnly: true };

describe('proxy router', () => {
  let runtime: FakeProxy;
  const appWith = (ports: ProxyPorts | { problem: string } = { http: 80, https: 443, forward: 8480, game: 25565 }) => {
    const app = express();
    app.use(express.json());
    app.use(createProxyRouter(runtime, { ports }));
    return app;
  };

  beforeEach(() => {
    runtime = new FakeProxy();
  });

  it('applies the whole state and answers what the proxy is doing', async () => {
    const res = await request(appWith()).put('/proxy').send({ role: 'entry', routes: [route] });
    expect(res.status).toBe(200);
    // A route from an orchestrator before entry ports is one on 80 and one on 443.
    expect(res.body).toEqual({ running: true, role: 'entry', ports: { http: 80, https: 443, forward: 8480 }, routes: 2 });
    expect(runtime.applied[0].routes).toEqual([{ ...route, entryPort: 80, tls: false }, { ...route, entryPort: 443, tls: true }]);
  });

  it('refuses an extra entry port this node\'s proxy already uses, before anything changes', async () => {
    const app = appWith({ http: 8081, https: 443, forward: 8480, game: 25565 });
    const res = await request(app).put('/proxy').send({ role: 'entry', entryPorts: [8081], routes: [] });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/PROXY_HTTP_PORT/);
    expect(runtime.applied).toHaveLength(0);
    // An internal node opens no extra entry port, so there is nothing to clash.
    expect((await request(app).put('/proxy').send({ role: 'internal', entryPorts: [8081], routes: [] })).status).toBe(200);
  });

  it('refuses a malformed request without touching Docker', async () => {
    const res = await request(appWith()).put('/proxy').send({ role: 'entry', routes: [{ ...route, domain: 'x`y.com' }] });
    expect(res.status).toBe(400);
    expect(runtime.applied).toHaveLength(0);
  });

  it('refuses a proxy with wrong port settings, but can still switch it off', async () => {
    const app = appWith({ problem: 'PROXY_HTTP_PORT must be a port number' });
    expect((await request(app).put('/proxy').send({ role: 'entry', routes: [] })).status).toBe(409);
    expect((await request(app).put('/proxy').send({ role: 'off', routes: [] })).status).toBe(200);
  });

  it('answers 409 when another program holds a port', async () => {
    runtime.failWith = new ProxyPortTakenError('another program on this machine holds one of the proxy\'s ports');
    const res = await request(appWith()).put('/proxy').send({ role: 'entry', routes: [] });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/holds one of the proxy's ports/);
  });

  it('answers 502 for any other Docker failure', async () => {
    runtime.failWith = new Error('daemon gone');
    expect((await request(appWith()).put('/proxy').send({ role: 'entry', routes: [] })).status).toBe(502);
  });

  it('applies one request at a time', async () => {
    const app = appWith();
    await Promise.all([1, 2, 3].map(() => request(app).put('/proxy').send({ role: 'entry', routes: [route] })));
    expect(runtime.applied).toHaveLength(3);
    expect(runtime.maxInFlight).toBe(1);
  });

  it('reports the machine\'s own address when it has a way to find it', async () => {
    const app = express();
    app.use(express.json());
    app.use(createProxyRouter(runtime, { ports: { http: 80, https: 443, forward: 8480, game: 25565 }, hostAddress: { current: async () => '192.168.0.229' } }));
    expect((await request(app).get('/proxy')).body.hostAddress).toBe('192.168.0.229');
    expect((await request(appWith()).get('/proxy')).body.hostAddress).toBeNull();
  });

  it('reports its status and the ports it is configured with', async () => {
    const res = await request(appWith({ http: 8081, https: 8443, forward: 9480, game: 25565 })).get('/proxy');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ running: true, configuredPorts: { http: 8081, https: 8443, forward: 9480, game: 25565 }, problem: null });
  });
});
