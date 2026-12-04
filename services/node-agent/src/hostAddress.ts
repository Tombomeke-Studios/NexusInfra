import { existsSync } from 'fs';
import os from 'os';
import { createSocket } from 'dgram';
import type Docker from 'dockerode';
import { isNodeAddress } from './proxy.js';

// The machine's own address on its network, for the reverse proxy: the address
// the entry nodes send to and recognise this node by (proxy.ts). Worked out
// again and again rather than written down once, because a machine's address
// changes over its lifetime; an administrator's typed address still wins
// (orchestrator proxyRoutes.ts).
//
// "Its address" = the source address the machine uses for its default route,
// found by connecting a UDP socket towards a public address: connecting sends
// nothing, it only picks the route. On a machine with several networks (a LAN
// and a VPN) that is the one the default route takes — normally the LAN.
//
// The agent usually runs in a container on a bridge network, where it would
// see its container's address. So there it asks a short-lived helper on the
// host's network: its own image (node is in it, nothing to pull), nobody, no
// capabilities, read-only, no mounts, removed after.

/** Prints the default route's source address. Plain node, no packages. */
const PROBE = "const s=require('dgram').createSocket('udp4');s.on('error',()=>process.exit(1));s.connect(53,'192.0.2.1',()=>{console.log(s.address().address);s.close()})";

/** An address this node can be reached at by others: a concrete IP, not loopback or link-local. */
export function usableHostAddress(raw: string | null | undefined): string | null {
  const address = (raw ?? '').trim();
  if (!isNodeAddress(address)) return null;
  if (/^127\./.test(address) || /^169\.254\./.test(address) || address === '::1') return null;
  return address;
}

/** The default route's source address of the network this process is on. */
export function routeAddress(): Promise<string | null> {
  return new Promise((resolve) => {
    const s = createSocket('udp4');
    const done = (value: string | null) => {
      s.close();
      resolve(value);
    };
    s.on('error', () => done(null));
    // TEST-NET-1: never answered, never reached — connect only chooses a route.
    s.connect(53, '192.0.2.1', () => done(usableHostAddress(s.address().address)));
  });
}

/** The container this process runs in, by its hostname (Docker's default: the container id), or null. */
export async function ownImage(docker: Docker): Promise<string | null> {
  const info = await docker.getContainer(os.hostname()).inspect().catch(() => null);
  return info?.Image ?? null;
}

/** What a run of the helper container looks like. Pure, so its hardening is tested. */
export function probeContainerSpec(image: string) {
  return {
    Image: image,
    Entrypoint: ['node'],
    Cmd: ['-e', PROBE],
    User: '65534:65534',
    Labels: { 'nexusinfra.probe': 'host-address' },
    HostConfig: {
      NetworkMode: 'host',
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Memory: 64 * 1024 * 1024,
    },
  };
}

/** The host's address, from inside a container: a helper on the host's network says. */
async function probeFromContainer(docker: Docker): Promise<string | null> {
  const image = await ownImage(docker);
  if (!image) return null;
  const container = await docker.createContainer(probeContainerSpec(image));
  try {
    await container.start();
    await Promise.race([container.wait(), new Promise((r) => setTimeout(r, 10_000))]);
    const logs = (await container.logs({ stdout: true, stderr: false })) as unknown as Buffer;
    // Docker frames non-TTY output with an 8-byte header per chunk; the address is plain ASCII after it.
    const text = Buffer.from(logs.map((b) => (b < 0x20 ? 0x20 : b))).toString('latin1');
    const match = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(text);
    return usableHostAddress(match?.[1]);
  } finally {
    // `v`: the agent's image declares a volume (its backups), so each container
    // made from it gets an anonymous one that would otherwise stay behind.
    await container.remove({ force: true, v: true }).catch(() => undefined);
  }
}

export interface HostAddressWatcher {
  /** The latest address found, null when none could be. Asks again when the last answer is older than `maxAgeMs`. */
  current(): Promise<string | null>;
}

/**
 * Detects on demand and keeps the answer for a while: only asked when the
 * orchestrator wants it (a node with a proxy, or the panel's Proxy tab), so a
 * node without a proxy never starts a helper.
 */
export function createHostAddressWatcher(docker: Docker, opts: { maxAgeMs?: number; inContainer?: boolean; detect?: () => Promise<string | null> } = {}): HostAddressWatcher {
  const maxAgeMs = opts.maxAgeMs ?? 4 * 60 * 1000;
  const inContainer = opts.inContainer ?? existsSync('/.dockerenv');
  const detect = opts.detect ?? (() => (inContainer ? probeFromContainer(docker) : routeAddress()));
  let last: { at: number; address: string | null } | null = null;
  let running: Promise<string | null> | null = null;

  const refresh = () => {
    running ??= Promise.resolve()
      .then(detect)
      .catch(() => null)
      .then((address) => {
        last = { at: Date.now(), address };
        running = null;
        return address;
      });
    return running;
  };

  return {
    async current() {
      if (last && Date.now() - last.at < maxAgeMs) return last.address;
      // A stale answer is given at once and refreshed behind it; only the very first waits.
      if (last) {
        void refresh();
        return last.address;
      }
      return refresh();
    },
  };
}
