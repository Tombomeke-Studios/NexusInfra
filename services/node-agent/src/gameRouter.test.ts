import { afterEach, describe, expect, it } from 'vitest';
import net from 'net';
import type { AddressInfo } from 'net';
import { createGameRouter, EMPTY_CONFIG, gameListenPorts, gameRouterConfig, gameRouterContainerSpec, handshakeName, inRanges, plainAddress, stripProxyLine, targetFor, type GameRouterConfig } from './gameRouter.js';
import { GAME_ENTRY } from './proxy.js';
import { encodeVarInt, minecraftStatusRequest } from './query.js';

const hello = (name: string) => minecraftStatusRequest(name, 25565);

describe('handshakeName', () => {
  it('reads the name, whatever the case, a mod loader\'s marks or a trailing dot', () => {
    expect(handshakeName(hello('MC.Example.com'))).toBe('mc.example.com');
    expect(handshakeName(hello('mc.example.com\0FML3\0'))).toBe('mc.example.com');
    expect(handshakeName(hello('mc.example.com.'))).toBe('mc.example.com');
  });

  it('waits for a handshake that is still arriving', () => {
    const whole = hello('mc.example.com');
    for (let i = 0; i < 20; i++) expect(handshakeName(whole.subarray(0, i))).toBeNull();
  });

  it('refuses anything else', () => {
    expect(() => handshakeName(Buffer.from('GET / HTTP/1.1\r\nHost: mc.example.com\r\n\r\n'.padEnd(200)))).toThrow();
    // A name that claims to be longer than its packet.
    expect(() => handshakeName(Buffer.concat([encodeVarInt(4), Buffer.from([0, 5, 100, 65])]))).toThrow();
  });
});

describe('who goes where', () => {
  const config: GameRouterConfig = {
    entry: true,
    lanRanges: ['192.168.0.0/16', 'fd00::/8'],
    entryAddresses: ['192.168.0.10'],
    local: { 'a.example.com': { host: 'a', port: 1, lanOnly: true }, 'b.example.com': { host: 'b', port: 1, lanOnly: false } },
    remote: { 'c.example.com': { host: 'c', port: 1, lanOnly: true } },
  };

  it('holds a LAN-only server to the LAN, on this node or another', () => {
    expect(targetFor(config, 'a.example.com', '192.168.0.5', false)).toMatchObject({ host: 'a', remote: false });
    expect(targetFor(config, 'a.example.com', '8.8.8.8', false)).toBeNull();
    expect(targetFor(config, 'c.example.com', '192.168.0.5', false)).toMatchObject({ host: 'c', remote: true });
    expect(targetFor(config, 'c.example.com', '8.8.8.8', false)).toBeNull();
    expect(targetFor(config, 'b.example.com', '8.8.8.8', false)).toMatchObject({ host: 'b' });
  });

  it('refuses a bare address, an unknown name and an object\'s own words', () => {
    for (const name of ['192.168.0.229', 'x.example.com', '', 'constructor', '__proto__']) expect(targetFor(config, name, '192.168.0.5', false)).toBeNull();
  });

  it('never sends a forwarded connection on again', () => {
    expect(targetFor(config, 'a.example.com', '192.168.0.10', true)).toMatchObject({ host: 'a' });
    expect(targetFor(config, 'c.example.com', '192.168.0.10', true)).toBeNull();
  });

  it('routes a name per entry port', () => {
    const multi: GameRouterConfig = { ...config, ports: { '25566': { local: { 'a.example.com': { host: 'a2', port: 1, lanOnly: false } }, remote: {} } } };
    expect(targetFor(multi, 'a.example.com', '8.8.8.8', false, 25566)).toMatchObject({ host: 'a2' });
    expect(targetFor(multi, 'b.example.com', '8.8.8.8', false, 25566)).toBeNull();
    expect(targetFor(multi, 'a.example.com', '8.8.8.8', false, 25599)).toBeNull();
    expect(targetFor(multi, 'a.example.com', '192.168.0.10', true, 25566)).toMatchObject({ host: 'a2' });
  });

  it('reads the entry port from a PROXY line\'s destination port', () => {
    expect(stripProxyLine(Buffer.from('PROXY TCP4 1.2.3.4 10.0.0.1 5000 25566\r\nxy'))).toEqual({ rest: Buffer.from('xy'), entryPort: 25566 });
    expect(stripProxyLine(Buffer.from('PROXY UNKNOWN\r\n'))?.entryPort).toBe(GAME_ENTRY);
    expect(stripProxyLine(Buffer.from('PROXY TCP4 1.2.3.4'))).toBeNull();
  });

  it('takes players on an entry node only', () => {
    expect(targetFor({ ...config, entry: false }, 'b.example.com', '192.168.0.5', false)).toBeNull();
    expect(targetFor({ ...config, entry: false }, 'b.example.com', '192.168.0.10', true)).not.toBeNull();
  });

  it('knows an IPv4 client on a dual-stack socket', () => {
    expect(plainAddress('::ffff:192.168.0.5')).toBe('192.168.0.5');
    expect(inRanges('fd00::1', config.lanRanges)).toBe(true);
    expect(inRanges('192.168.0.5', ['192.168.0.5'])).toBe(true);
    expect(inRanges('', config.lanRanges)).toBe(false);
  });
});

describe('the router itself', () => {
  const open: net.Server[] = [];
  const sockets: net.Socket[] = [];
  afterEach(() => {
    sockets.splice(0).forEach((s) => s.destroy());
    open.splice(0).forEach((s) => s.close());
  });
  const listen = async (server: net.Server) => {
    open.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return (server.address() as AddressInfo).port;
  };
  /** A "game server" that answers with its name and everything it was sent. */
  const game = (name: string) => listen(net.createServer((s) => { sockets.push(s); s.on('error', () => undefined); s.on('data', (d) => s.write(Buffer.concat([Buffer.from(`${name}:`), d]))); }));
  const router = (config: Partial<GameRouterConfig>) => listen(createGameRouter(() => ({ ...EMPTY_CONFIG, entry: true, lanRanges: ['127.0.0.0/8'], ...config })));
  const send = (port: number, parts: Buffer[]) =>
    new Promise<string>((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      sockets.push(s);
      s.on('error', () => resolve('closed'));
      s.on('close', () => resolve('closed'));
      s.on('data', (d) => resolve(d.toString('latin1')));
      s.on('connect', async () => {
        for (const p of parts) {
          s.write(p);
          await new Promise((r) => setTimeout(r, 15));
        }
      });
    });
  const to = (port: number, lanOnly = true) => ({ host: '127.0.0.1', port, lanOnly });

  it('sends each name to its own server, with the handshake untouched', async () => {
    const port = await router({ local: { 'a.example.com': to(await game('A')), 'b.example.com': to(await game('B')) } });
    expect(await send(port, [hello('a.example.com')])).toBe(`A:${hello('a.example.com').toString('latin1')}`);
    expect(await send(port, [hello('b.example.com')])).toMatch(/^B:/);
    expect(await send(port, [hello('127.0.0.1')])).toBe('closed');
  });

  it('reads a handshake that arrives in pieces', async () => {
    const port = await router({ local: { 'a.example.com': to(await game('A')) } });
    const h = hello('a.example.com');
    expect(await send(port, [h.subarray(0, 1), h.subarray(1, 9), h.subarray(9)])).toMatch(/^A:/);
  });

  it('reaches a server on another node through that node\'s router', async () => {
    const inner = await router({ entry: false, entryAddresses: ['127.0.0.1'], local: { 'a.example.com': to(await game('A')) } });
    const outer = await router({ remote: { 'a.example.com': to(inner) } });
    expect(await send(outer, [hello('a.example.com')])).toBe(`A:${hello('a.example.com').toString('latin1')}`);
    // Directly, without an entry node: refused.
    expect(await send(inner, [hello('a.example.com')])).toBe('closed');
  });

  it('keeps the entry port when it sends a player on, so one name can be two servers', async () => {
    const extra = { '25566': { local: { 'a.example.com': to(await game('A2')) }, remote: {} } };
    const inner = await router({ entry: false, entryAddresses: ['127.0.0.1'], local: { 'a.example.com': to(await game('A1')) }, ports: extra });
    const remoteOn = (port: number) => ({ '25566': { local: {}, remote: { 'a.example.com': to(port) } } });
    const outer = await listen(createGameRouter(() => ({ ...EMPTY_CONFIG, entry: true, lanRanges: ['127.0.0.0/8'], remote: { 'a.example.com': to(inner) }, ports: remoteOn(inner) }), 25566));
    expect(await send(outer, [hello('a.example.com')])).toMatch(/^A2:/);
  });

  it('believes a forwarded connection from entry nodes only', async () => {
    const line = Buffer.from('PROXY TCP4 192.168.0.5 192.168.0.1 5 25565\r\n');
    const port = await router({ entry: false, entryAddresses: ['10.0.0.1'], local: { 'a.example.com': to(await game('A')) } });
    expect(await send(port, [line, hello('a.example.com')])).toBe('closed');
  });
});

describe('its container', () => {
  it('has no rights, no environment and only its own port', () => {
    const spec = gameRouterContainerSpec({ name: 'g', volume: 'v', image: 'sha256:x', port: 25565 });
    expect(spec).toMatchObject({ User: '65534:65534', Env: [], HostConfig: { ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], PortBindings: { '25565/tcp': [{ HostIp: '0.0.0.0', HostPort: '25565' }] } } });
    expect(spec.HostConfig.Mounts.map((m) => m.Source)).toEqual(['v']);
    expect(Object.keys(spec.Labels)).not.toContain('nexusinfra.managed');
  });

  it('is told its routes by the proxy state', () => {
    const config = gameRouterConfig({
      role: 'entry', lanRanges: ['10.0.0.0/8'], entryAddresses: ['10.0.0.1'], entryPorts: [], routes: [], remoteRoutes: [],
      gamePorts: [25566], streamRoutes: [], remoteStreamRoutes: [],
      gameRoutes: [
        { domain: 'a.example.com', deploymentId: 'd1', containerPort: 25565, lanOnly: true, entryPort: GAME_ENTRY, tls: false },
        { domain: 'a.example.com', deploymentId: 'd2', containerPort: 25565, lanOnly: false, entryPort: 25566, tls: false },
      ],
      remoteGameRoutes: [{ domain: 'b.example.com', address: '10.0.0.2', port: 25565, lanOnly: false, entryPort: GAME_ENTRY, tls: false }],
    });
    expect(config.local['a.example.com']).toEqual({ host: 'nexusinfra-route-d1', port: 25565, lanOnly: true });
    expect(config.remote['b.example.com']).toEqual({ host: '10.0.0.2', port: 25565, lanOnly: false });
    expect(config.ports).toEqual({ '25566': { local: { 'a.example.com': { host: 'nexusinfra-route-d2', port: 25565, lanOnly: false } }, remote: {} } });
  });

  it('opens the extra Minecraft entry ports on an entry node only, and is made again when they change', () => {
    expect(gameListenPorts({ role: 'entry', gamePorts: [25567, 25566] })).toEqual([25566, 25567]);
    expect(gameListenPorts({ role: 'internal', gamePorts: [25566] })).toEqual([]);
    const plain = gameRouterContainerSpec({ name: 'g', volume: 'v', image: 'sha256:x', port: 25565 });
    const spec = gameRouterContainerSpec({ name: 'g', volume: 'v', image: 'sha256:x', port: 25565, extraPorts: [25566] });
    expect(spec.HostConfig.PortBindings['30000/tcp']).toEqual([{ HostIp: '0.0.0.0', HostPort: '25566' }]);
    expect(spec.Cmd.slice(-1)).toEqual(['30000=25566']);
    expect(spec.Labels).not.toEqual(plain.Labels);
  });
});
