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
    return { running: state.enabled, ports: state.enabled ? ports : null, routes: state.routes.length };
  }
  async proxyStatus(): Promise<ProxyStatus> {
    return { running: true, ports: { http: 80, https: 443 }, routes: 1 };
  }
}

const route = { domain: 'shop.example.com', deploymentId: 'dep-1', containerPort: 80, lanOnly: true };

describe('proxy router', () => {
  let runtime: FakeProxy;
  const appWith = (ports: ProxyPorts | { problem: string } = { http: 80, https: 443 }) => {
    const app = express();
    app.use(express.json());
    app.use(createProxyRouter(runtime, { ports }));
    return app;
  };

  beforeEach(() => {
    runtime = new FakeProxy();
  });

  it('applies the whole state and answers what the proxy is doing', async () => {
    const res = await request(appWith()).put('/proxy').send({ enabled: true, routes: [route] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ running: true, ports: { http: 80, https: 443 }, routes: 1 });
    expect(runtime.applied[0].routes).toEqual([route]);
  });

  it('refuses a malformed request without touching Docker', async () => {
    const res = await request(appWith()).put('/proxy').send({ enabled: true, routes: [{ ...route, domain: 'x`y.com' }] });
    expect(res.status).toBe(400);
    expect(runtime.applied).toHaveLength(0);
  });

  it('refuses to switch on with wrong port settings, but can still switch off', async () => {
    const app = appWith({ problem: 'PROXY_HTTP_PORT must be a port number' });
    expect((await request(app).put('/proxy').send({ enabled: true, routes: [] })).status).toBe(409);
    expect((await request(app).put('/proxy').send({ enabled: false, routes: [] })).status).toBe(200);
  });

  it('answers 409 when another program holds a port', async () => {
    runtime.failWith = new ProxyPortTakenError('another program on this machine holds one of the proxy\'s ports');
    const res = await request(appWith()).put('/proxy').send({ enabled: true, routes: [] });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/holds one of the proxy's ports/);
  });

  it('answers 502 for any other Docker failure', async () => {
    runtime.failWith = new Error('daemon gone');
    expect((await request(appWith()).put('/proxy').send({ enabled: true, routes: [] })).status).toBe(502);
  });

  it('applies one request at a time', async () => {
    const app = appWith();
    await Promise.all([1, 2, 3].map(() => request(app).put('/proxy').send({ enabled: true, routes: [route] })));
    expect(runtime.applied).toHaveLength(3);
    expect(runtime.maxInFlight).toBe(1);
  });

  it('reports its status and the ports it is configured with', async () => {
    const res = await request(appWith({ http: 8081, https: 8443 })).get('/proxy');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ running: true, configuredPorts: { http: 8081, https: 8443 }, problem: null });
  });
});
