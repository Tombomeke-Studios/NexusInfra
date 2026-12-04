import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import net from 'net';
import { fileURLToPath } from 'url';
import { readVarInt } from './query.js';
import { PROXY_LABEL, PROXY_SPEC_LABEL, proxyAliasFor, type ProxyState } from './proxy.js';

// Minecraft Java servers by domain: one port for all of them.
//
// A Minecraft client says which name it was told to connect to in its very
// first packet, before anything is encrypted. This reads that packet, finds the
// server the name belongs to, and from then on only passes bytes along. Traefik
// cannot: it routes TCP on a TLS name, which Minecraft does not send. No other
// game here sends a name at all, so those keep a port of their own.
//
// It runs as a container of its own from the agent's image (runtime.ts
// applyProxy), so players stay connected while the agent is updated. Its
// configuration is a file the agent writes, as Traefik's is. Like Traefik it
// shares a network with each server it serves and nothing else.
//
// An entry node takes players, and sends a server on another node to that
// node's router with a PROXY line in front (HAProxy's PROXY protocol v1). Only
// entry nodes may send that line. A connection that has it was already checked
// for LAN only, and is never sent on a second time, so two nodes with an old
// picture cannot pass it back and forth.

export const GAME_ROUTER_CONTAINER = 'nexusinfra-games';
export const GAME_CONFIG_VOLUME = 'nexusinfra-games-config';
export const GAME_CONFIG_DIR = '/games';
export const GAME_CONFIG_FILE = 'routes.json';
/** Inside the container. */
export const GAME_PORT = 25565;

/** The first packet is a name, a port and two numbers; more than this is not a Minecraft client. */
const MAX_HANDSHAKE = 2048;
/** How long a client may take to say where it is going. */
const HANDSHAKE_MS = 5_000;
const DIAL_MS = 10_000;
const MAX_CONNECTIONS = 4_096;

interface Target {
  host: string;
  port: number;
  lanOnly: boolean;
}

export interface GameRouterConfig {
  entry: boolean;
  lanRanges: string[];
  entryAddresses: string[];
  /** Domain → a server on this node. */
  local: Record<string, Target>;
  /** Domain → another node's router. */
  remote: Record<string, Target>;
}

export const EMPTY_CONFIG: GameRouterConfig = { entry: false, lanRanges: [], entryAddresses: [], local: {}, remote: {} };

export function gameRouterConfig(state: ProxyState): GameRouterConfig {
  return {
    entry: state.role === 'entry',
    lanRanges: state.lanRanges,
    entryAddresses: state.entryAddresses,
    local: Object.fromEntries(state.gameRoutes.map((r) => [r.domain, { host: proxyAliasFor(r.deploymentId), port: r.containerPort, lanOnly: r.lanOnly }])),
    remote: Object.fromEntries(state.remoteGameRoutes.map((r) => [r.domain, { host: r.address, port: r.port, lanOnly: r.lanOnly }])),
  };
}

/** `::ffff:192.168.0.5`, how a dual-stack socket names an IPv4 client, as the plain address. */
export function plainAddress(address: string | undefined): string {
  return (address ?? '').replace(/^::ffff:(?=\d+\.)/i, '');
}

export function inRanges(address: string, ranges: string[]): boolean {
  const family = net.isIP(address);
  if (!family) return false;
  const list = new net.BlockList();
  for (const range of ranges) {
    const [base, bits] = range.split('/');
    const type = net.isIP(base) === 6 ? 'ipv6' : 'ipv4';
    if (bits === undefined) list.addAddress(base, type);
    else list.addSubnet(base, Number(bits), type);
  }
  return list.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * The name a client connects to, from its handshake. Null while there is more
 * to come; throws for anything that is not a handshake. Mod loaders add their
 * own marks after a NUL, and a name looked up in DNS may end in a dot.
 */
export function handshakeName(buf: Buffer): string | null {
  const length = readVarInt(buf, 0);
  if (!length) return null;
  if (length.value < 1 || length.value > MAX_HANDSHAKE) throw new Error('not a handshake');
  const end = length.size + length.value;
  if (buf.length < end) return null;
  const packet = buf.subarray(length.size, end);
  let offset = 0;
  const next = () => {
    const v = readVarInt(packet, offset);
    if (!v) throw new Error('truncated handshake');
    offset += v.size;
    return v.value;
  };
  if (next() !== 0) throw new Error('not a handshake');
  next(); // the client's protocol version
  const size = next();
  if (size < 0 || offset + size > packet.length) throw new Error('truncated handshake');
  return packet.toString('utf8', offset, offset + size).split('\0')[0].toLowerCase().replace(/\.$/, '');
}

/** A PROXY protocol v1 line at the start, and what follows it. Null while the line is incomplete. */
export function stripProxyLine(buf: Buffer): Buffer | null {
  const end = buf.indexOf('\r\n');
  if (end === -1) {
    if (buf.length > 107) throw new Error('no end to the PROXY line');
    return null;
  }
  return buf.subarray(end + 2);
}

// A handshake's second or third byte is its packet id, 0, so it never starts like this.
const PROXY_START = Buffer.from('PROXY ');
const startsLikeProxy = (buf: Buffer) => buf.subarray(0, PROXY_START.length).equals(PROXY_START.subarray(0, Math.min(buf.length, PROXY_START.length)));

/** Where a connection for `name` goes, or null to refuse it. */
export function targetFor(config: GameRouterConfig, name: string, source: string, forwarded: boolean): (Target & { remote: boolean }) | null {
  const own = (set: Record<string, Target>) => (Object.hasOwn(set, name) ? set[name] : undefined);
  const local = own(config.local);
  if (forwarded) return local ? { ...local, remote: false } : null;
  if (!config.entry) return null;
  const target = local ?? own(config.remote);
  if (!target || (target.lanOnly && !inRanges(source, config.lanRanges))) return null;
  return { ...target, remote: !local };
}

export function createGameRouter(config: () => GameRouterConfig): net.Server {
  const server = net.createServer({ noDelay: true, keepAlive: true }, (client) => {
    const source = plainAddress(client.remoteAddress);
    let received: Buffer = Buffer.alloc(0);
    let forwarded = false;
    // For the whole handshake, not per packet: a byte now and then does not hold it open.
    const deadline = setTimeout(() => client.destroy(), HANDSHAKE_MS);
    client.on('error', () => client.destroy());
    client.on('close', () => clearTimeout(deadline));

    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      // One byte does not tell a handshake of 80 bytes from the P of PROXY.
      if (received.length < 2) return;
      let name: string | null;
      try {
        if (!forwarded && startsLikeProxy(received)) {
          if (!config().entryAddresses.includes(source)) throw new Error('only an entry node may forward');
          const rest = received.length < PROXY_START.length ? null : stripProxyLine(received);
          if (!rest) return;
          received = rest;
          forwarded = true;
        }
        name = handshakeName(received);
        if (name === null) {
          if (received.length > MAX_HANDSHAKE + 5) throw new Error('not a handshake');
          return;
        }
      } catch {
        client.destroy();
        return;
      }
      client.off('data', onData);
      client.pause();
      clearTimeout(deadline);
      const target = targetFor(config(), name, source, forwarded);
      if (!target) {
        client.destroy();
        return;
      }

      const upstream = net.connect({ host: target.host, port: target.port, noDelay: true, keepAlive: true });
      const dial = setTimeout(() => upstream.destroy(), DIAL_MS);
      upstream.on('connect', () => {
        clearTimeout(dial);
        if (target.remote) upstream.write(`PROXY ${net.isIP(source) === 6 ? 'TCP6' : 'TCP4'} ${source} ${plainAddress(client.localAddress)} ${client.remotePort} ${client.localPort}\r\n`);
        upstream.write(received);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => upstream.destroy());
      upstream.on('close', () => {
        clearTimeout(dial);
        client.destroy();
      });
      client.on('close', () => upstream.destroy());
    };
    client.on('data', onData);
  });
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}

const MAIN = fileURLToPath(new URL('./gameRouterMain.js', import.meta.url));

/** The command that asks a server for its status from inside the router's container. */
export const gameQueryCommand = (host: string, port: number) => ['node', MAIN, 'query', host, String(port)];

/** Changes when the router's own code does, and not with every other release of the agent: making it again disconnects players. */
function codeVersion(): string {
  const hash = createHash('sha256');
  for (const file of ['gameRouter.js', 'gameRouterMain.js', 'query.js']) {
    try {
      hash.update(readFileSync(new URL(`./${file}`, import.meta.url)));
    } catch {
      // Run from source (tests): there is no built file.
    }
  }
  return hash.digest('hex').slice(0, 16);
}

/** What the router's container is, apart from running it. Pure but for its code's hash. */
export function gameRouterContainerSpec(opts: { name: string; volume: string; image: string; port: number }) {
  const port = `${GAME_PORT}/tcp`;
  return {
    // The agent's own image: nothing to pull, and node is in it.
    Image: opts.image,
    name: opts.name,
    Labels: { [PROXY_LABEL]: 'games', [PROXY_SPEC_LABEL]: `${codeVersion()}-${opts.port}` },
    Entrypoint: ['node'],
    Cmd: [MAIN, 'serve', `${GAME_CONFIG_DIR}/${GAME_CONFIG_FILE}`],
    User: '65534:65534',
    // None of the agent's environment is passed on, its tokens least of all.
    Env: [],
    ExposedPorts: { [port]: {} },
    HostConfig: {
      PortBindings: { [port]: [{ HostPort: String(opts.port) }] },
      RestartPolicy: { Name: 'unless-stopped' },
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Memory: 256 * 1024 * 1024,
      Mounts: [{ Type: 'volume' as const, Source: opts.volume, Target: GAME_CONFIG_DIR, ReadOnly: false }],
    },
  };
}
