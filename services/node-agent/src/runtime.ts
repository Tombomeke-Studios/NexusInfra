import os from 'os';
import { access, statfs } from 'fs/promises';
import Docker from 'dockerode';
import { Writable } from 'stream';
import { groupNetworkFor, type NodeResources, type ResourceLimits, type RunOptions } from 'shared';
import { lineSplitter } from './logs.js';
import { limitsOf, parseDockerStats, type ContainerLimits, type ContainerStats } from './stats.js';
import { resourceLimitsToHostConfig } from './limits.js';
import { logConfigFor, type LogConfig } from './logConfig.js';
import { detectCgroupSupport, withCgroupSupport, type CgroupSupport } from './cgroupSupport.js';
import { buildTarball, extractSingleFile, normalizeContainerPath, parseLsOutput, type FileEntry } from './files.js';
import { restoreTargetFor } from './backups.js';
import { collectDisk, resolveDiskPath, type DiskPathChoice } from './disk.js';
import { publishPorts } from './ports.js';
import { digestOf, type ImageFacts } from './images.js';
import { hostPortsInUse, type HostPortUse } from './hostPorts.js';
import { DEPLOYMENT_LABEL, pathsToPersist, volumeMounts, volumeNameFor, type VolumeMount } from './volumes.js';
import { DATABASE_LABEL, serverNetworkFor, type DatabaseSpec } from './databases.js';
import {
  PROXY_CONFIG_DIR,
  PROXY_CONFIG_FILE,
  PROXY_CONFIG_VOLUME,
  PROXY_CONTAINER,
  PROXY_INSTANCE_LABEL,
  PROXY_LABEL,
  PROXY_SPEC_LABEL,
  PROXY_SETTLE_MS,
  TRAEFIK_IMAGE,
  proxyAliasFor,
  proxyNetworkFor,
  routedDeployments,
  streamPorts,
  traefikContainerSpec,
  traefikDynamicConfig,
  type ProxyPorts,
  type ProxyRole,
  type ProxyState,
  type StreamProtocol,
} from './proxy.js';
import {
  GAME_CONFIG_DIR,
  GAME_CONFIG_FILE,
  GAME_CONFIG_VOLUME,
  GAME_ROUTER_CONTAINER,
  gameListenPorts,
  gameQueryCommand,
  gameRouterConfig,
  gameRouterContainerSpec,
} from './gameRouter.js';
import { ownImage } from './hostAddress.js';
import { GROUP_LABEL, dockerRunConfig, healthFromAction, type GroupRuntime } from './groups.js';
import type { TerminalSession } from './terminal.js';
import type { ContainerEvent } from './agent.js';
import { createCpuSampler } from './cpuLoad.js';
import { createGpuReader } from './gpu.js';

// NodeResources is the shared event-payload type (shared/src/events.ts) — the
// host snapshot reported to the Control Room via the node heartbeat.
export type { NodeResources };

/** Marks a container as one this platform started, so we never touch anyone else's. */
export const MANAGED_LABEL = 'nexusinfra.managed';

/** Where a volume is mounted in the transfer carrier; export and import agree on it (#234). */
const VOLUME_TRANSFER_MOUNT = '/nexus-volume';

export interface StartSpec {
  dockerImage: string;
  containerName?: string;
  env?: Record<string, string>;
  // hostPort -> containerPort (both as strings, e.g. { "8080": "80" })
  ports?: Record<string, string>;
  // Resource caps / runtime behaviour enforced on the container (#107).
  resourceLimits?: ResourceLimits;
  /**
   * An existing host directory to mount as the server's data directory (#268).
   * Already resolved and containment-checked by the caller — the runtime only
   * turns it into a bind.
   */
  dataMount?: { hostPath: string; containerPath: string };
  /** The server this container belongs to — names and labels its data volumes (#324). */
  deploymentId?: string;
  /** Container directories to keep in the server's named volumes across restarts (#324). */
  persistPaths?: string[];
  /**
   * Seconds the server gets to shut down when stopped, set as the container's
   * `StopTimeout` (shared `stopTimeout.ts`); absent = Docker's 10 s.
   */
  stopTimeoutSec?: number;
  /** Command, entrypoint, user, working directory, healthcheck — already checked (shared `runOptions.ts`). */
  run?: RunOptions;
  /** The container group it joins, under its service name (groups.ts). */
  group?: { id: string; alias: string };
}

/** A registry login for one pull, as Docker takes it (`X-Registry-Auth`). */
export interface RegistryAuth {
  username: string;
  password: string;
  serveraddress: string;
}

/**
 * The container runtime the Node Agent drives. The agent depends only on this
 * interface so its command-handling logic is unit-testable with a fake, while
 * production uses DockerodeRuntime against the real Docker daemon.
 */
export interface ContainerRuntime {
  start(spec: StartSpec): Promise<string>; // resolves to the container id
  stop(containerId: string): Promise<void>;
  /** Force-terminate (SIGKILL) a container that will not stop gracefully (#253). */
  kill(containerId: string): Promise<void>;
  /** Every container this agent manages, running or not — for reconciliation (#244). */
  listManaged(): Promise<{ containerId: string; running: boolean }[]>;
  restart(containerId: string): Promise<void>;
  /**
   * Remove every container and data volume labelled as one server's (#324) — for a
   * deleted server. Never touches a bind-mounted host directory.
   */
  purgeDeployment(deploymentId: string): Promise<{ containers: number; volumes: number }>;
  // ── Managed databases (#109, #490) ───────────────────────────────────────────
  /**
   * Start a database on its server's private network (created on first use), with
   * its data in a named volume, and connect the server's container to it.
   */
  startDatabase(spec: DatabaseSpec): Promise<string>;
  /**
   * Remove a database container and its data; the server's network goes with its
   * last database. `not-a-database` for any other container, which is left alone.
   */
  removeDatabase(containerId: string): Promise<'removed' | 'not-a-database'>;
  // ── Migration (#234) — a server's volumes, moved as tar streams ────────────
  /** The data volumes this node holds for one server. */
  listDeploymentVolumes(deploymentId: string): Promise<{ name: string; path: string }[]>;
  /** One volume's contents as a tar stream (entries under `nexus-volume/`). */
  exportVolume(deploymentId: string, path: string, image: string): Promise<NodeJS.ReadableStream>;
  /** Create the volume and fill it from an export. Refuses (code EEXIST) if it already exists. */
  importVolume(deploymentId: string, path: string, image: string, tar: NodeJS.ReadableStream): Promise<void>;
  /** Remove one of a server's volumes — only to undo an import. */
  removeDeploymentVolume(deploymentId: string, path: string): Promise<void>;
  // ── Watching (#332) — containers that stop or start without being asked ─────
  /** Follow Docker's die/start events for managed containers. Reconnects on its own; returns an unsubscribe. */
  watchContainers(onEvent: (event: ContainerEvent) => void): () => void;
  /** A container's state, or null when it no longer exists. */
  inspectContainer(containerId: string): Promise<{ running: boolean; exitCode: number; oomKilled: boolean } | null>;
  /**
   * Pull an image even when a copy exists — how a tag picks up a new version (#239).
   * `auth` is a registry login for this one pull (pullRoutes.ts): handed to Docker
   * in memory, never written down or logged.
   */
  pullImage(image: string, auth?: RegistryAuth): Promise<{ imageId: string; digest: string | null }>;
  /** What the registry, this node and a container each say an image is (#239); `auth` asks a private registry. */
  imageFacts(image: string, containerId?: string, auth?: RegistryAuth): Promise<ImageFacts>;
  collectResources(): Promise<NodeResources>;
  /** Follow a container's logs, invoking `onLine` per line. Returns an unsubscribe. */
  logs(containerId: string, onLine: (line: string) => void): () => void;
  /** Follow a container's resource stats, invoking `onStats` per sample. Returns an unsubscribe. */
  stats(containerId: string, onStats: (stats: ContainerStats) => void): () => void;
  /** One stats reading of every running server on this node, for resource history. */
  sampleServers(): Promise<{ deploymentId: string; stats: ContainerStats }[]>;

  // ── File management (#108) — CRUD over a container's filesystem ──────────────
  /** List a directory's immediate entries (dirs first, then files). */
  listFiles(containerId: string, path: string): Promise<FileEntry[]>;
  /** Read a text file's contents. */
  readFile(containerId: string, path: string): Promise<string>;
  /** Create or overwrite a text file. */
  writeFile(containerId: string, path: string, content: string): Promise<void>;
  /** Create or overwrite a file from raw bytes — the binary-safe upload path (#263). */
  writeFileBytes(containerId: string, path: string, data: Buffer): Promise<void>;
  /** Read a file's raw bytes (#235) — `readFile` is text, which loses anything that is not UTF-8. */
  readFileBytes(containerId: string, path: string, maxBytes: number): Promise<Buffer>;
  /** Create a directory (and any missing parents). */
  makeDir(containerId: string, path: string): Promise<void>;
  /** Move/rename a file or directory. */
  renamePath(containerId: string, from: string, to: string): Promise<void>;
  /** Delete a file or directory (recursively). */
  deletePath(containerId: string, path: string): Promise<void>;
  /**
   * Unpack a tar into a directory (made when missing), emptied first when `clear`.
   * The tar is streamed — the caller checks it (archive.ts) on the way.
   */
  extractArchive(containerId: string, path: string, tar: NodeJS.ReadableStream, opts: { clear: boolean }): Promise<void>;

  // ── Backups (#110) — tar snapshot/restore of a container path ────────────────
  /** Snapshot a container path to a tar buffer. */
  snapshotPath(containerId: string, path: string): Promise<Buffer>;
  /** Restore a tar buffer into a container path. */
  restoreArchive(containerId: string, path: string, tar: Buffer): Promise<void>;

  // ── Console (#68) — run a one-shot command in the container ───────────────────
  /** Run a command (argv) in the container, returning its output + exit code. */
  execCommand(containerId: string, cmd: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }>;

  // ── Interactive terminal (#71) — a TTY shell in the container ─────────────────
  /** Open an interactive shell (TTY) in the container; returns a bidirectional session. */
  execInteractive(containerId: string, opts: { cols?: number; rows?: number }): TerminalSession;

  // ── Console input — a line to the server process itself ───────────────────────
  /**
   * Write `line` to the container's main process on stdin, the way a game
   * server's own console is typed into (`op someone`, `say …`). `no-stdin` when
   * the container was created without stdin open — every container created
   * before console input existed; a stop and start recreates it with it.
   */
  sendInput(containerId: string, line: string): Promise<'sent' | 'no-stdin'>;
}

/** What the node's reverse proxy is doing (proxy.ts). */
export interface ProxyStatus {
  /** Traefik's container is running. */
  running: boolean;
  /** The role its container was made for; off when there is none. */
  role: ProxyRole;
  /** The host ports it is published on, when it exists. An internal node publishes only `forward`. */
  ports: PublishedProxyPorts | null;
  /** Routes in the config this agent last wrote; null before its first since it started. */
  routes: number | null;
  /** Why Minecraft domains do not work on this node, when they are asked for; null when nothing is wrong. */
  gameProblem?: string | null;
}

/**
 * The built-in reverse proxy (proxy.ts). Apart from ContainerRuntime so the
 * runtime's many test fakes need not grow it.
 */
export interface ProxyRuntime {
  /** Make the node's Traefik, its networks and its routes match `state`. Idempotent. */
  applyProxy(state: ProxyState, ports: ProxyPorts): Promise<ProxyStatus>;
  proxyStatus(): Promise<ProxyStatus>;
  /** Ask a Minecraft server for its status over the proxy's network, so it needs no published port. Null when the router does not serve it. */
  queryThroughProxy(deploymentId: string, containerPort: number): Promise<unknown>;
}

/** Traefik could not take its host ports — something else on the machine holds one. */
export class ProxyPortTakenError extends Error {}

/** `extra`: the cluster's extra web entry ports this entry node publishes; `streams`: its TCP and UDP ones. */
export type PublishedProxyPorts = { forward: number; http?: number; https?: number; extra?: number[]; streams?: { port: number; protocol: StreamProtocol }[] };

/** The ports a proxy in this role actually publishes: an internal node only its forwarding port. */
function publishedPorts(role: ProxyRole, ports: Omit<ProxyPorts, 'game'>, extra: number[] = [], streams: { port: number; protocol: StreamProtocol }[] = []): PublishedProxyPorts {
  return role === 'entry' ? { http: ports.http, https: ports.https, forward: ports.forward, extra, streams } : { forward: ports.forward };
}

/**
 * Real Docker runtime via dockerode. On Windows this talks to Docker Desktop's
 * named pipe; on Linux/macOS the default unix socket — dockerode auto-detects.
 */
export class DockerodeRuntime implements ContainerRuntime, ProxyRuntime, GroupRuntime {
  private docker: Docker;
  /** The routes file this process last wrote, so an unchanged sync writes nothing. */
  private proxyConfigWritten: { content: string; routes: number } | null = null;
  private gameConfigWritten: string | null = null;
  private gameProblem: string | null = null;
  /** Names of this agent's proxy: its containers, config volumes, and the instance its networks are labelled with. */
  private readonly proxy: { instance: string; container: string; volume: string; games: string; gamesVolume: string };
  /** Probed once on first start and reused; the kernel does not change under us. */
  private cgroupSupport?: CgroupSupport;

  /**
   * `proxyInstance` gives this agent's proxy names of its own, so two agents
   * can share one Docker daemon — the real-Docker test of a two-node cluster.
   * Never set in production: one node, one daemon, one proxy.
   */
  constructor(docker?: Docker, options: { proxyInstance?: string } = {}) {
    this.docker = docker ?? new Docker();
    const instance = options.proxyInstance ?? '';
    if (instance && !/^[a-z0-9]{1,16}$/.test(instance)) throw new Error('proxyInstance must be 1-16 lower-case letters or digits');
    this.proxy = {
      instance,
      container: instance ? `${PROXY_CONTAINER}-${instance}` : PROXY_CONTAINER,
      volume: instance ? `${PROXY_CONFIG_VOLUME}-${instance}` : PROXY_CONFIG_VOLUME,
      games: instance ? `${GAME_ROUTER_CONTAINER}-${instance}` : GAME_ROUTER_CONTAINER,
      gamesVolume: instance ? `${GAME_CONFIG_VOLUME}-${instance}` : GAME_CONFIG_VOLUME,
    };
  }

  private logConfig?: Promise<LogConfig | undefined>;

  /** The log cap for server containers, from the daemon's default driver; asked once. */
  private gameLogConfig(): Promise<LogConfig | undefined> {
    this.logConfig ??= (async () => {
      try {
        return logConfigFor(((await this.docker.info()) as { LoggingDriver?: string }).LoggingDriver);
      } catch {
        return logConfigFor(undefined);
      }
    })();
    return this.logConfig;
  }

  private async support(): Promise<CgroupSupport> {
    if (!this.cgroupSupport) {
      this.cgroupSupport = await detectCgroupSupport(async (p) => {
        try {
          await access(p);
          return true;
        } catch {
          return false;
        }
      });
      if (!this.cgroupSupport.ioWeight) {
        // Said out loud: the server starts, but not with the IO priority asked
        // for, and a silently ignored setting is worse than a missing one.
        console.warn('[node-agent] this host has no cgroup io.weight — IO priority will be ignored (#288)');
      }
    }
    return this.cgroupSupport;
  }

  async start(spec: StartSpec): Promise<string> {
    await this.ensureImage(spec.dockerImage);

    // Remove any leftover container with the same name so start is idempotent and
    // resilient to earlier containers that outlived their deployment.
    if (spec.containerName) await this.removeByName(spec.containerName);

    const env = spec.env ? Object.entries(spec.env).map(([k, v]) => `${k}=${v}`) : undefined;

    // The protocol used to be hardcoded to tcp here, which published nothing at
    // all for a UDP game — and three of the four eggs are UDP games (#313).
    const { exposedPorts, portBindings } = publishPorts(spec.ports);

    // Enforce the server's resource caps / restart policy at start (#107),
    // converting the host-relative percentages against this node's capacity.
    const limits = withCgroupSupport(
      resourceLimitsToHostConfig(spec.resourceLimits, {
        totalMemBytes: os.totalmem(),
        cpuCount: os.cpus().length,
      }),
      await this.support()
    );

    // The server's data outlives this container (#324): every directory it keeps
    // is a named volume owned by the deployment, which the next container mounts
    // again. Without this, stop — which removes the container — deleted the data.
    const mounts = spec.deploymentId ? await this.dataVolumes(spec) : [];
    const logConfig = await this.gameLogConfig();

    const container = await this.docker.createContainer({
      Image: spec.dockerImage,
      name: spec.containerName,
      Env: env,
      ExposedPorts: exposedPorts,
      // Labelled so a returning agent can tell its own containers from anything
      // else on the host, rather than guessing from names (#244), and so a deleted
      // server's leftovers can be found by id (#324).
      Labels: { [MANAGED_LABEL]: 'true', ...(spec.deploymentId ? { [DEPLOYMENT_LABEL]: spec.deploymentId } : {}) },
      // Stdin open, so the console can type into the server process the way its
      // own terminal would (sendInput). StdinOnce false: it stays open between
      // lines. No TTY — logs stay plain lines, not terminal escape sequences.
      OpenStdin: true,
      StdinOnce: false,
      Tty: false,
      // Every `docker stop` / restart of this container waits this long before
      // the kill — the stop button, an update's recreate and a move alike.
      ...(spec.stopTimeoutSec ? { StopTimeout: spec.stopTimeoutSec } : {}),
      // Command, entrypoint, user, working directory, healthcheck: only what was asked.
      ...dockerRunConfig(spec.run),
      HostConfig: {
        PortBindings: portBindings,
        ...limits,
        // Read-write: the point of importing a server directory is that the
        // server keeps using it, world saves and all.
        ...(spec.dataMount ? { Binds: [`${spec.dataMount.hostPath}:${spec.dataMount.containerPath}`] } : {}),
        ...(mounts.length ? { Mounts: mounts } : {}),
        // Capped, so a server's log cannot grow without limit (logConfig.ts).
        ...(logConfig ? { LogConfig: logConfig } : {}),
      },
    });

    // A server with databases shares a private network with them (#490). Joined
    // before it starts, so the first thing it does can already reach them.
    if (spec.deploymentId) await this.joinServerNetwork(container.id, spec.deploymentId);
    // A routed server is reached by the node's proxy over a network of its own;
    // a new container joins it the same way.
    if (spec.deploymentId) await this.joinNetworkIfPresent(container.id, proxyNetworkFor(spec.deploymentId, this.proxy.instance), [proxyAliasFor(spec.deploymentId)], 'proxy');
    // A group member reaches the others by their service names (groups.ts).
    // Joined before it starts, like the database network.
    if (spec.group) {
      await this.ensureGroupNetwork(spec.group.id);
      await this.joinNetworkIfPresent(container.id, groupNetworkFor(spec.group.id), [spec.group.alias], 'group');
    }

    await container.start();
    return container.id;
  }

  // ── Container groups (groups.ts) ────────────────────────────────────────────

  /** A group's network, made on first use; a member starting at the same time making it too is fine. */
  private async ensureGroupNetwork(groupId: string): Promise<void> {
    const name = groupNetworkFor(groupId);
    if (await this.docker.getNetwork(name).inspect().catch(() => null)) return;
    try {
      await this.docker.createNetwork({ Name: name, Driver: 'bridge', Labels: { [GROUP_LABEL]: groupId } });
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 409) throw err;
    }
  }

  async joinGroup(groupId: string, containerId: string, alias: string): Promise<'joined' | 'no-container'> {
    const info = await this.docker.getContainer(containerId).inspect().catch(() => null);
    if (!info) return 'no-container';
    await this.ensureGroupNetwork(groupId);
    const network = this.docker.getNetwork(groupNetworkFor(groupId));
    // Connected already, perhaps under an old name: connect again under this one.
    if (info.NetworkSettings?.Networks?.[groupNetworkFor(groupId)]) await network.disconnect({ Container: containerId, Force: true }).catch(() => undefined);
    await network.connect({ Container: containerId, EndpointConfig: { Aliases: [alias] } });
    return 'joined';
  }

  async leaveGroup(groupId: string, containerId: string): Promise<void> {
    await this.docker.getNetwork(groupNetworkFor(groupId)).disconnect({ Container: containerId, Force: true }).catch(() => undefined);
  }

  async removeGroup(groupId: string): Promise<void> {
    const network = this.docker.getNetwork(groupNetworkFor(groupId));
    const info = await network.inspect().catch(() => null);
    // Only a network labelled as this group's: a name is not proof.
    if (!info || info.Labels?.[GROUP_LABEL] !== groupId) return;
    for (const id of Object.keys(info.Containers ?? {})) await network.disconnect({ Container: id, Force: true }).catch(() => undefined);
    await network.remove().catch(() => undefined);
  }

  /** Connect a server's container to its database network, when it has one. */
  private async joinServerNetwork(containerId: string, deploymentId: string): Promise<void> {
    await this.joinNetworkIfPresent(containerId, serverNetworkFor(deploymentId), [], 'database');
  }

  /** Connect a container to a network that exists, under these aliases; a missing network is not an error. */
  private async joinNetworkIfPresent(containerId: string, name: string, aliases: string[], purpose: string): Promise<void> {
    const network = this.docker.getNetwork(name);
    // Asked first, not inferred from connect's 404: Docker accepts a connect to a
    // missing network for a container that is created but not started, and the
    // start then fails — every server without a database would not start.
    if (!(await network.inspect().catch(() => null))) return;
    try {
      await network.connect({ Container: containerId, ...(aliases.length ? { EndpointConfig: { Aliases: aliases } } : {}) });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      // 404: the network went in the meantime. 403/409: already connected.
      if (status === 404 || status === 403 || status === 409) return;
      // Said, not thrown: the server itself is fine, only what is on that network is out of reach.
      console.warn(`[node-agent] could not connect ${containerId.slice(0, 12)} to its ${purpose} network: ${(err as Error).message}`);
    }
  }

  // ── The built-in reverse proxy (proxy.ts) ──────────────────────────────────

  async applyProxy(state: ProxyState, ports: ProxyPorts): Promise<ProxyStatus> {
    const { instance, container: containerName, volume } = this.proxy;
    const networks = (await this.docker.listNetworks({ filters: { label: [`${PROXY_LABEL}=network`] } })).filter(
      (n) => (n.Labels?.[PROXY_INSTANCE_LABEL] ?? '') === instance
    );
    if (state.role === 'off') {
      await this.removeByName(containerName);
      await this.removeGameRouter();
      for (const n of networks) await this.removeNetworkWithMembers(n.Name);
      this.proxyConfigWritten = null;
      return { running: false, role: 'off', ports: null, routes: null };
    }

    await this.ensureImage(TRAEFIK_IMAGE);
    await this.docker.createVolume({ Name: volume, Labels: { [PROXY_LABEL]: 'config' } });
    const streams = streamPorts([...state.streamRoutes, ...state.remoteStreamRoutes]);
    const traefik = await this.ensureTraefik(state.role, ports, state.entryAddresses, state.entryPorts, streams);

    // Each routed server's own network, holding that server and what carries its
    // domains: Traefik for web, TCP and UDP ones, the game router for Minecraft ones.
    const web = new Set(routedDeployments([...state.routes, ...state.streamRoutes]));
    const wanted = routedDeployments([...state.routes, ...state.streamRoutes, ...state.gameRoutes]);
    const have = new Set(networks.map((n) => n.Name));
    for (const deploymentId of wanted) {
      const name = proxyNetworkFor(deploymentId, instance);
      if (!have.has(name)) {
        await this.docker.createNetwork({
          Name: name,
          Driver: 'bridge',
          Labels: { [PROXY_LABEL]: 'network', [PROXY_INSTANCE_LABEL]: instance, 'nexusinfra.proxy.deployment': deploymentId },
        });
      }
      if (web.has(deploymentId)) await this.joinNetworkIfPresent(traefik, name, [], 'proxy');
      // Running ones only: stop removes a server's container, and the next one joins in start().
      const servers = await this.docker.listContainers({ filters: { status: ['running'], label: [`${DEPLOYMENT_LABEL}=${deploymentId}`, MANAGED_LABEL] } });
      for (const s of servers) {
        if (!s.NetworkSettings?.Networks?.[name]) await this.joinNetworkIfPresent(s.Id, name, [proxyAliasFor(deploymentId)], 'proxy');
      }
    }

    // The routes, once their networks exist. Traefik notices the file change itself.
    const content = traefikDynamicConfig(state);
    const routes = state.routes.length + state.remoteRoutes.length + state.streamRoutes.length + state.remoteStreamRoutes.length;
    if (this.proxyConfigWritten?.content !== content) {
      await this.docker.getContainer(traefik).putArchive(buildTarball(PROXY_CONFIG_FILE, content), { path: PROXY_CONFIG_DIR });
      this.proxyConfigWritten = { content, routes };
    }

    // On its own: a game port somebody else holds is no reason for websites to go without.
    this.gameProblem = await this.applyGameRouter(state, ports.game).catch((err: Error) => err.message);

    // Networks of servers that no longer have a route here — once Traefik has
    // read the new file, or a request still routed there would hang.
    const stale = networks.filter((n) => !wanted.includes(n.Labels?.['nexusinfra.proxy.deployment'] ?? ''));
    if (stale.length) {
      await new Promise((resolve) => setTimeout(resolve, PROXY_SETTLE_MS));
      for (const n of stale) await this.removeNetworkWithMembers(n.Name);
    }
    return { running: true, role: state.role, ports: publishedPorts(state.role, ports, state.entryPorts, streams), routes, gameProblem: this.gameProblem };
  }

  /** The router for Minecraft domains, there only while a domain needs it. Why it cannot run, or null. */
  private async applyGameRouter(state: ProxyState, port: number): Promise<string | null> {
    if (state.gameRoutes.length + state.remoteGameRoutes.length === 0) {
      await this.removeGameRouter();
      return null;
    }
    const { games, gamesVolume, instance } = this.proxy;
    const info = await this.docker.getContainer(games).inspect().catch(() => null);
    const image = await ownImage(this.docker);
    if (!image) return 'Minecraft domains need the node agent to run in a container';
    const extraPorts = gameListenPorts(state);
    const spec = gameRouterContainerSpec({ name: games, volume: gamesVolume, image, port, extraPorts });
    let id: string;
    if (info?.State?.Running && info.Config?.Labels?.[PROXY_SPEC_LABEL] === spec.Labels[PROXY_SPEC_LABEL]) {
      id = info.Id;
    } else {
      await this.removeGameRouter();
      await this.docker.createVolume({ Name: gamesVolume, Labels: { [PROXY_LABEL]: 'config' } });
      const logConfig = await this.gameLogConfig();
      const container = await this.docker.createContainer({ ...spec, HostConfig: { ...spec.HostConfig, ...(logConfig ? { LogConfig: logConfig } : {}) } });
      try {
        await container.start();
      } catch (err) {
        await container.remove({ force: true, v: true }).catch(() => undefined);
        if (/port is already allocated|address already in use/i.test((err as Error).message)) {
          return `port ${[port, ...extraPorts].join(' or ')} is still in use on this machine — a server that published it keeps it until it is stopped and started`;
        }
        throw err;
      }
      id = container.id;
    }
    for (const deploymentId of routedDeployments(state.gameRoutes)) await this.joinNetworkIfPresent(id, proxyNetworkFor(deploymentId, instance), [], 'proxy');
    const content = JSON.stringify(gameRouterConfig(state));
    if (this.gameConfigWritten !== content) {
      await this.docker.getContainer(id).putArchive(buildTarball(GAME_CONFIG_FILE, content), { path: GAME_CONFIG_DIR });
      this.gameConfigWritten = content;
    }
    return null;
  }

  private async removeGameRouter(): Promise<void> {
    this.gameConfigWritten = null;
    this.gameProblem = null;
    // `v`: with the anonymous volume the agent's image declares.
    await this.docker.getContainer(this.proxy.games).remove({ force: true, v: true }).catch((err: { statusCode?: number }) => {
      if (err.statusCode !== 404) throw err;
    });
  }

  async queryThroughProxy(deploymentId: string, containerPort: number): Promise<unknown> {
    const info = await this.docker.getContainer(this.proxy.games).inspect().catch(() => null);
    if (!info?.State?.Running || !info.NetworkSettings?.Networks?.[proxyNetworkFor(deploymentId, this.proxy.instance)]) return null;
    const { stdout } = await this.exec(info.Id, gameQueryCommand(proxyAliasFor(deploymentId), containerPort));
    return JSON.parse(stdout);
  }

  async proxyStatus(): Promise<ProxyStatus> {
    const info = await this.docker.getContainer(this.proxy.container).inspect().catch(() => null);
    if (!info) return { running: false, role: 'off', ports: null, routes: null };
    const labels = info.Config?.Labels ?? {};
    const role: ProxyRole = labels['nexusinfra.proxy.role'] === 'internal' ? 'internal' : 'entry';
    const [http, https, forward] = (labels['nexusinfra.proxy.ports'] ?? '').split(',').map(Number);
    const extras = (labels['nexusinfra.proxy.entry-ports'] ?? '').split(',').filter((x) => /^[0-9]{1,5}$/.test(x)).map(Number);
    const streams = (labels['nexusinfra.proxy.stream-ports'] ?? '')
      .split(',')
      .map((x) => /^([0-9]{1,5})\/(tcp|udp)$/.exec(x))
      .filter((m): m is RegExpExecArray => Boolean(m))
      .map((m) => ({ port: Number(m[1]), protocol: m[2] as StreamProtocol }));
    return {
      running: Boolean(info.State?.Running),
      role,
      ports: http && https && forward ? publishedPorts(role, { http, https, forward }, extras, streams) : null,
      routes: this.proxyConfigWritten?.routes ?? null,
      gameProblem: this.gameProblem,
    };
  }

  /** Traefik's container as the role, ports and pinned image say it should be, running. Its id. */
  private async ensureTraefik(
    role: Exclude<ProxyRole, 'off'>,
    ports: ProxyPorts,
    entryAddresses: string[],
    entryPorts: number[],
    streamPorts: { port: number; protocol: StreamProtocol }[]
  ): Promise<string> {
    const spec = traefikContainerSpec({ name: this.proxy.container, volume: this.proxy.volume, role, ports, entryAddresses, entryPorts, streamPorts });
    const info = await this.docker.getContainer(this.proxy.container).inspect().catch(() => null);
    // The spec label covers the image, the command and the ports: a change in
    // any of them (a role, an entry node added) means a container made again.
    const current = info && info.Config?.Labels?.[PROXY_SPEC_LABEL] === spec.Labels[PROXY_SPEC_LABEL];
    if (info && current) {
      if (!info.State?.Running) await this.startTraefik(this.docker.getContainer(info.Id));
      return info.Id;
    }
    // Made again. Its routes are on the volume, and its networks are joined
    // again by the caller.
    if (info) await this.docker.getContainer(info.Id).remove({ force: true });
    this.proxyConfigWritten = null;
    const logConfig = await this.gameLogConfig();
    const container = await this.docker.createContainer({ ...spec, HostConfig: { ...spec.HostConfig, ...(logConfig ? { LogConfig: logConfig } : {}) } });
    await this.startTraefik(container);
    return container.id;
  }

  private async startTraefik(container: Docker.Container): Promise<void> {
    try {
      await container.start();
    } catch (err) {
      const message = (err as Error).message;
      if (/port is already allocated|address already in use/i.test(message)) {
        // Removed, so the next try (other ports, or the port freed) starts clean.
        await container.remove({ force: true }).catch(() => undefined);
        throw new ProxyPortTakenError(`another program on this machine holds one of the proxy's ports: ${message}`);
      }
      throw err;
    }
  }

  /** Disconnect everything from a network, then remove it. */
  private async removeNetworkWithMembers(name: string): Promise<void> {
    const network = this.docker.getNetwork(name);
    const info = await network.inspect().catch(() => null);
    if (!info) return;
    for (const id of Object.keys(info.Containers ?? {})) await network.disconnect({ Container: id, Force: true }).catch(() => undefined);
    await network.remove().catch(() => undefined);
  }

  async startDatabase(spec: DatabaseSpec): Promise<string> {
    await this.ensureImage(spec.image);
    const labels = { [MANAGED_LABEL]: 'true', [DATABASE_LABEL]: spec.deploymentId };

    const existingNetwork = await this.docker.getNetwork(spec.network).inspect().catch(() => null);
    if (!existingNetwork) await this.docker.createNetwork({ Name: spec.network, Driver: 'bridge', Labels: labels });
    // Docker hands back the existing volume for a name it already has, which is
    // how a re-provisioned database finds its data.
    await this.docker.createVolume({ Name: spec.volume, Labels: labels });

    // Its own leftover only: the name carries the server id (#490).
    await this.removeByName(spec.containerName);
    const port = `${spec.containerPort}/tcp`;
    const logConfig = await this.gameLogConfig();
    const container = await this.docker.createContainer({
      Image: spec.image,
      name: spec.containerName,
      Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
      Labels: labels,
      ...(spec.expose ? { ExposedPorts: { [port]: {} } } : {}),
      HostConfig: {
        NetworkMode: spec.network,
        RestartPolicy: { Name: 'unless-stopped' },
        Mounts: [{ Type: 'volume', Source: spec.volume, Target: spec.dataDir }],
        // Exposed on the one address the node allows, never on every interface.
        ...(spec.expose ? { PortBindings: { [port]: [{ HostIp: spec.expose.address, HostPort: String(spec.expose.hostPort) }] } } : {}),
        ...(logConfig ? { LogConfig: logConfig } : {}),
      },
      NetworkingConfig: { EndpointsConfig: { [spec.network]: { Aliases: [spec.alias] } } },
    });
    try {
      await container.start();
    } catch (err) {
      await container.remove({ force: true }).catch(() => undefined);
      throw err;
    }

    // A server that is already running joins now; one started later joins in start().
    const servers = await this.docker.listContainers({ all: true, filters: { label: [`${DEPLOYMENT_LABEL}=${spec.deploymentId}`] } });
    for (const s of servers) {
      if (!s.NetworkSettings?.Networks?.[spec.network]) await this.joinServerNetwork(s.Id, spec.deploymentId);
    }
    return container.id;
  }

  async removeDatabase(containerId: string): Promise<'removed' | 'not-a-database'> {
    const info = await this.docker.getContainer(containerId).inspect().catch((err: { statusCode?: number }) => {
      if (err.statusCode === 404) return null;
      throw err;
    });
    // Already gone counts as removed: the orchestrator is only dropping its record.
    if (!info) return 'removed';
    const labels = info.Config?.Labels ?? {};
    const deploymentId = labels[DATABASE_LABEL];
    // A database from before #490 has no database label, only the managed label and its name.
    const legacy = !deploymentId && labels[MANAGED_LABEL] === 'true' && info.Name?.startsWith('/nexusinfra-db-');
    if (!deploymentId && !legacy) return 'not-a-database';

    const volumes = (info.Mounts ?? []).filter((m) => m.Type === 'volume' && m.Name).map((m) => m.Name as string);
    await this.docker.getContainer(containerId).remove({ force: true });
    for (const v of volumes) await this.docker.getVolume(v).remove().catch(() => undefined);
    if (deploymentId) await this.removeServerNetworkIfUnused(deploymentId);
    return 'removed';
  }

  /** Drop a server's database network once it holds no database. */
  private async removeServerNetworkIfUnused(deploymentId: string): Promise<void> {
    const left = await this.docker.listContainers({ all: true, filters: { label: [`${DATABASE_LABEL}=${deploymentId}`] } });
    if (left.length) return;
    const network = this.docker.getNetwork(serverNetworkFor(deploymentId));
    const info = await network.inspect().catch(() => null);
    if (!info) return;
    for (const id of Object.keys(info.Containers ?? {})) await network.disconnect({ Container: id, Force: true }).catch(() => undefined);
    await network.remove().catch(() => undefined);
  }

  /**
   * Create (or find) the named volumes for a server's data directories (#324).
   *
   * Includes every `VOLUME` the image declares: left alone, Docker gives those an
   * anonymous volume that the next container does not reuse — the same loss, plus
   * a leaked volume per restart.
   */
  private async dataVolumes(spec: StartSpec): Promise<VolumeMount[]> {
    const deploymentId = spec.deploymentId!;
    const info = (await this.docker.getImage(spec.dockerImage).inspect()) as { Config?: { Volumes?: Record<string, unknown> | null } };
    const paths = pathsToPersist({
      requested: spec.persistPaths ?? [],
      imageVolumes: Object.keys(info.Config?.Volumes ?? {}),
      dataMountPath: spec.dataMount?.containerPath,
    });
    for (const path of paths) {
      // Idempotent: asking for a volume that exists returns it untouched.
      await this.docker.createVolume({
        Name: volumeNameFor(deploymentId, path),
        Labels: { [MANAGED_LABEL]: 'true', [DEPLOYMENT_LABEL]: deploymentId, 'nexusinfra.path': path },
      });
    }
    return volumeMounts(deploymentId, paths);
  }

  /**
   * A container that is created and never started, with one of a server's
   * volumes mounted — so Docker's archive API can read or write the volume with
   * no helper image to pull (#234). It uses the server's own image, which the
   * node has or can fetch, and it is not labelled as managed, so reconciliation
   * never mistakes it for a server.
   */
  private async volumeCarrier(volume: string, image: string): Promise<Docker.Container> {
    await this.ensureImage(image);
    return this.docker.createContainer({
      Image: image,
      Labels: { 'nexusinfra.helper': 'volume-transfer' },
      HostConfig: { Mounts: [{ Type: 'volume', Source: volume, Target: VOLUME_TRANSFER_MOUNT }] },
    });
  }

  watchContainers(onEvent: (event: ContainerEvent) => void): () => void {
    let stopped = false;
    let stream: NodeJS.ReadableStream | null = null;
    const reconnect = () => {
      if (!stopped) setTimeout(() => void connect(), 2000).unref?.();
    };
    const connect = async () => {
      try {
        stream = (await this.docker.getEvents({
          filters: { type: ['container'], event: ['die', 'start', 'health_status'], label: [`${MANAGED_LABEL}=true`] },
        })) as NodeJS.ReadableStream;
      } catch {
        return reconnect();
      }
      let buffered = '';
      stream.on('data', (chunk: Buffer) => {
        buffered += chunk.toString();
        const lines = buffered.split('\n');
        buffered = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const e = JSON.parse(line) as { Action?: string; status?: string; id?: string; Actor?: { ID?: string; Attributes?: Record<string, string> } };
            const action = e.Action ?? e.status;
            const containerId = e.Actor?.ID ?? e.id;
            const health = healthFromAction(action);
            if ((action !== 'die' && action !== 'start' && !health) || !containerId) continue;
            const attrs = e.Actor?.Attributes ?? {};
            // A database is not a server: its stopping is not the server crashing.
            if (attrs[DATABASE_LABEL]) continue;
            if (health) {
              onEvent({ action: 'health', containerId, deploymentId: attrs[DEPLOYMENT_LABEL] ?? null, health });
              continue;
            }
            onEvent({
              action: action as 'die' | 'start',
              containerId,
              deploymentId: attrs[DEPLOYMENT_LABEL] ?? null,
              ...(attrs.exitCode !== undefined ? { exitCode: Number(attrs.exitCode) } : {}),
            });
          } catch {
            // A line that is not an event is not one to act on.
          }
        }
      });
      // Docker restarting ends the stream; a watcher that stopped then would be
      // the silence this exists to end.
      stream.on('end', reconnect);
      stream.on('error', reconnect);
    };
    void connect();
    return () => {
      stopped = true;
      (stream as unknown as { destroy?: () => void } | null)?.destroy?.();
    };
  }

  async inspectContainer(containerId: string): Promise<{ running: boolean; exitCode: number; oomKilled: boolean } | null> {
    try {
      const info = await this.docker.getContainer(containerId).inspect();
      return { running: Boolean(info.State.Running || info.State.Restarting), exitCode: info.State.ExitCode, oomKilled: Boolean(info.State.OOMKilled) };
    } catch {
      return null;
    }
  }

  /** Docker's disk accounting (#347) — walks every volume, so callers cache it. */
  async systemDf(): Promise<import('./diskUsage.js').DockerDf> {
    return (await this.docker.df()) as import('./diskUsage.js').DockerDf;
  }

  async listDeploymentVolumes(deploymentId: string): Promise<{ name: string; path: string }[]> {
    const { Volumes } = await this.docker.listVolumes({ filters: { label: [`${DEPLOYMENT_LABEL}=${deploymentId}`] } });
    return (Volumes ?? []).map((v) => ({ name: v.Name, path: v.Labels?.['nexusinfra.path'] ?? '' })).filter((v) => v.path);
  }

  async exportVolume(deploymentId: string, path: string, image: string): Promise<NodeJS.ReadableStream> {
    const carrier = await this.volumeCarrier(volumeNameFor(deploymentId, path), image);
    const tar = await carrier.getArchive({ path: VOLUME_TRANSFER_MOUNT });
    const cleanup = () => void carrier.remove({ force: true }).catch(() => undefined);
    tar.on('end', cleanup);
    tar.on('error', cleanup);
    tar.on('close', cleanup);
    return tar;
  }

  async importVolume(deploymentId: string, path: string, image: string, tar: NodeJS.ReadableStream): Promise<void> {
    const name = volumeNameFor(deploymentId, path);
    // Never over an existing volume: two agents on one daemon share volumes, and
    // an import "into" the source followed by the source's clean-up would delete
    // the only copy.
    const existing = await this.docker.getVolume(name).inspect().catch(() => null);
    if (existing) throw Object.assign(new Error(`this node already holds ${name}`), { code: 'EEXIST' });

    await this.docker.createVolume({ Name: name, Labels: { [MANAGED_LABEL]: 'true', [DEPLOYMENT_LABEL]: deploymentId, 'nexusinfra.path': path } });
    const carrier = await this.volumeCarrier(name, image);
    try {
      // The export's entries are `nexus-volume/…`, so extracting at the root lands
      // them in the mounted volume.
      await carrier.putArchive(tar, { path: '/' });
    } finally {
      await carrier.remove({ force: true }).catch(() => undefined);
    }
  }

  async removeDeploymentVolume(deploymentId: string, path: string): Promise<void> {
    await this.docker.getVolume(volumeNameFor(deploymentId, path)).remove();
  }

  async purgeDeployment(deploymentId: string): Promise<{ containers: number; volumes: number }> {
    const filter = `${DEPLOYMENT_LABEL}=${deploymentId}`;
    // Containers first: a volume that is still mounted cannot be removed.
    const containers = await this.docker.listContainers({ all: true, filters: { label: [filter] } });
    for (const c of containers) await this.docker.getContainer(c.Id).remove({ force: true });

    // Its databases and their network too (#490). The orchestrator removes each
    // database first; this catches any it could not.
    const dbFilter = `${DATABASE_LABEL}=${deploymentId}`;
    const databases = await this.docker.listContainers({ all: true, filters: { label: [dbFilter] } });
    for (const c of databases) await this.docker.getContainer(c.Id).remove({ force: true });
    await this.removeServerNetworkIfUnused(deploymentId);

    const { Volumes } = await this.docker.listVolumes({ filters: { label: [filter] } });
    const { Volumes: dbVolumes } = await this.docker.listVolumes({ filters: { label: [dbFilter] } });
    const all = [...(Volumes ?? []), ...(dbVolumes ?? [])];
    for (const v of all) await this.docker.getVolume(v.Name).remove();
    return { containers: containers.length + databases.length, volumes: all.length };
  }

  async listManaged(): Promise<{ containerId: string; running: boolean }[]> {
    const containers = await this.docker.listContainers({ all: true, filters: { label: [`${MANAGED_LABEL}=true`] } });
    return containers.map((c) => ({ containerId: c.Id, running: c.State === 'running' }));
  }

  async stop(containerId: string): Promise<void> {
    // Stop and remove the container so its name and host ports are freed — this
    // lets the same deployment be started again without a name/port conflict.
    const container = this.docker.getContainer(containerId);
    try {
      await container.stop();
    } catch {
      // Already stopped — fall through to removal.
    }
    await container.remove({ force: true });
  }

  async kill(containerId: string): Promise<void> {
    // SIGKILL, then remove — same cleanup as stop() so the name and host ports
    // are freed and the deployment can be started again.
    const container = this.docker.getContainer(containerId);
    try {
      await container.kill();
    } catch {
      // Already dead — fall through to removal.
    }
    await container.remove({ force: true });
  }

  async restart(containerId: string): Promise<void> {
    await this.docker.getContainer(containerId).restart();
  }

  logs(containerId: string, onLine: (line: string) => void): () => void {
    const container = this.docker.getContainer(containerId);
    let stopped = false;
    let stream: NodeJS.ReadableStream | null = null;
    const out = lineSplitter(onLine);
    const err = lineSplitter(onLine);
    container
      .logs({ follow: true, stdout: true, stderr: true, tail: 200 })
      .then((s) => {
        if (stopped) {
          (s as unknown as { destroy?: () => void }).destroy?.();
          return;
        }
        stream = s as unknown as NodeJS.ReadableStream;
        // Non-TTY containers multiplex stdout/stderr; demux into the splitters.
        this.docker.modem.demuxStream(stream, out, err);
        stream.on('error', () => {});
      })
      .catch(() => {});
    return () => {
      stopped = true;
      (stream as unknown as { destroy?: () => void } | null)?.destroy?.();
    };
  }

  stats(containerId: string, onStats: (stats: ContainerStats) => void): () => void {
    const container = this.docker.getContainer(containerId);
    let stopped = false;
    let stream: NodeJS.ReadableStream | null = null;
    // Docker's stats stream is newline-delimited JSON, one sample ~every second.
    // The caps are read once per stream: changing them recreates the container,
    // which ends this stream. Unknown (inspect failed) leaves them out of the sample.
    let limits: ContainerLimits | undefined;
    const splitter = lineSplitter((line) => {
      try {
        onStats(parseDockerStats(JSON.parse(line), limits));
      } catch {
        // Ignore a partial or non-JSON line — the next complete sample follows.
      }
    });
    container
      .inspect()
      .then((info) => {
        limits = limitsOf(info.HostConfig);
      })
      .catch(() => {})
      .then(() => container.stats({ stream: true }))
      .then((s) => {
        if (stopped) {
          (s as unknown as { destroy?: () => void }).destroy?.();
          return;
        }
        stream = s as unknown as NodeJS.ReadableStream;
        stream.pipe(splitter);
        stream.on('error', () => {});
      })
      .catch(() => {});
    return () => {
      stopped = true;
      (stream as unknown as { destroy?: () => void } | null)?.destroy?.();
    };
  }

  async sampleServers(): Promise<{ deploymentId: string; stats: ContainerStats }[]> {
    const containers = await this.docker.listContainers({ filters: { status: ['running'], label: [`${MANAGED_LABEL}=true`, DEPLOYMENT_LABEL] } });
    // One reading each, side by side: Docker takes about a second per container
    // to have a CPU delta, so doing them in turn would take that many seconds.
    const readings = await Promise.all(
      containers.map(async (c) => {
        try {
          const container = this.docker.getContainer(c.Id);
          const [info, sample] = await Promise.all([container.inspect(), container.stats({ stream: false })]);
          const stats = parseDockerStats(sample as unknown as Parameters<typeof parseDockerStats>[0], limitsOf(info.HostConfig));
          return { deploymentId: c.Labels[DEPLOYMENT_LABEL], stats };
        } catch {
          return null; // gone between the list and the reading — a gap, not a zero
        }
      })
    );
    return readings.filter((r): r is { deploymentId: string; stats: ContainerStats } => r !== null);
  }

  // ── File management (#108) ───────────────────────────────────────────────────
  // All paths are normalised to a traversal-safe absolute form first, then handed
  // to commands as argv arrays (no shell), so a container path can't inject.

  async listFiles(containerId: string, path: string): Promise<FileEntry[]> {
    const dir = normalizeContainerPath(path);
    const { stdout, stderr, exitCode } = await this.exec(containerId, ['ls', '-lAp', dir]);
    if (exitCode !== 0) throw new Error(stderr.trim() || `cannot list ${dir}`);
    return parseLsOutput(stdout);
  }

  async readFileBytes(containerId: string, path: string, maxBytes: number): Promise<Buffer> {
    const file = normalizeContainerPath(path);
    const stream = await this.docker.getContainer(containerId).getArchive({ path: file });
    const chunks: Buffer[] = [];
    let total = 0;
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (c: Buffer) => {
        total += c.length;
        // The whole file is held in memory, so it is capped like an upload is.
        if (total > maxBytes + 64 * 1024) {
          (stream as unknown as { destroy(): void }).destroy();
          reject(new Error(`${file} is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB a single transfer may be`));
          return;
        }
        chunks.push(Buffer.from(c));
      });
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
    return extractSingleFile(Buffer.concat(chunks));
  }

  async readFile(containerId: string, path: string): Promise<string> {
    const file = normalizeContainerPath(path);
    const { stdout, stderr, exitCode } = await this.exec(containerId, ['cat', file]);
    if (exitCode !== 0) throw new Error(stderr.trim() || `cannot read ${file}`);
    return stdout;
  }

  async writeFile(containerId: string, path: string, content: string): Promise<void> {
    return this.putFile(containerId, path, content);
  }

  async writeFileBytes(containerId: string, path: string, data: Buffer): Promise<void> {
    return this.putFile(containerId, path, data);
  }

  private async putFile(containerId: string, path: string, content: string | Buffer): Promise<void> {
    const file = normalizeContainerPath(path);
    const slash = file.lastIndexOf('/');
    const dir = slash > 0 ? file.slice(0, slash) : '/';
    const base = file.slice(slash + 1);
    if (!base) throw new Error('a file name is required');
    await this.docker.getContainer(containerId).putArchive(buildTarball(base, content), { path: dir });
  }

  async makeDir(containerId: string, path: string): Promise<void> {
    const dir = normalizeContainerPath(path);
    const { stderr, exitCode } = await this.exec(containerId, ['mkdir', '-p', dir]);
    if (exitCode !== 0) throw new Error(stderr.trim() || `cannot create ${dir}`);
  }

  async renamePath(containerId: string, from: string, to: string): Promise<void> {
    const src = normalizeContainerPath(from);
    const dst = normalizeContainerPath(to);
    const { stderr, exitCode } = await this.exec(containerId, ['mv', src, dst]);
    if (exitCode !== 0) throw new Error(stderr.trim() || `cannot move ${src}`);
  }

  async deletePath(containerId: string, path: string): Promise<void> {
    const target = normalizeContainerPath(path);
    if (target === '/') throw new Error('refusing to delete the container root');
    const { stderr, exitCode } = await this.exec(containerId, ['rm', '-rf', target]);
    if (exitCode !== 0) throw new Error(stderr.trim() || `cannot delete ${target}`);
  }

  async extractArchive(containerId: string, path: string, tar: NodeJS.ReadableStream, opts: { clear: boolean }): Promise<void> {
    const dir = normalizeContainerPath(path);
    if (opts.clear && dir === '/') throw new Error('refusing to empty the container root');
    await this.makeDir(containerId, dir);
    if (opts.clear) {
      // What is in it, not the directory itself: it may be a volume's mount point.
      const { stderr, exitCode } = await this.exec(containerId, ['find', dir, '-mindepth', '1', '-delete']);
      if (exitCode !== 0) throw new Error(stderr.trim() || `cannot empty ${dir}`);
    }
    // A stream that fails (a refused entry, a client gone) aborts Docker's
    // request. It may already have failed while the directory was being made —
    // then Docker would wait for a body that never comes — so it is watched
    // from here rather than left to the request.
    const stream = tar as NodeJS.ReadableStream & { errored?: Error | null; destroyed?: boolean; readableEnded?: boolean };
    const abort = new AbortController();
    let failure: Error | null = stream.errored ?? (stream.destroyed && !stream.readableEnded ? new Error('the upload ended early') : null);
    const onError = (err: Error) => {
      failure ??= err;
      abort.abort();
    };
    const onClose = () => {
      if (!stream.readableEnded) onError(new Error('the upload ended early'));
    };
    if (failure) throw failure;
    stream.on('error', onError);
    stream.on('close', onClose);
    try {
      await this.docker.getContainer(containerId).putArchive(tar, { path: dir, abortSignal: abort.signal });
    } catch (err) {
      throw failure ?? err;
    } finally {
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    }
    if (failure) throw failure;
  }

  async snapshotPath(containerId: string, path: string): Promise<Buffer> {
    const stream = await this.docker.getContainer(containerId).getArchive({ path: normalizeContainerPath(path) });
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
    return Buffer.concat(chunks);
  }

  async restoreArchive(containerId: string, path: string, tar: Buffer): Promise<void> {
    // The archive names the directory itself, so it is extracted into the
    // parent (#327) — into `path`, it nested rather than replaced.
    await this.docker.getContainer(containerId).putArchive(tar, { path: restoreTargetFor(normalizeContainerPath(path)) });
  }

  // Run a command in the container, collecting demuxed stdout/stderr and the exit
  // code. Cmd is an argv array — never a shell string — so paths can't inject.
  // Public wrapper for the console (#68): the user runs commands in their own
  // container, so a shell string (sh -c) is the intent — no injection concern here.
  /** Host ports running containers other than the panel's servers publish (hostPorts.ts). */
  async hostPortsInUse(): Promise<HostPortUse[]> {
    return hostPortsInUse(await this.docker.listContainers(), DEPLOYMENT_LABEL);
  }

  execCommand(containerId: string, cmd: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return this.exec(containerId, cmd);
  }

  // Interactive shell (#71). With Tty:true the hijacked duplex stream is the raw
  // terminal — no stdout/stderr demuxing. Docker exec is set up asynchronously; a
  // small outbound queue holds keystrokes typed before the stream is ready.
  async sendInput(containerId: string, line: string): Promise<'sent' | 'no-stdin'> {
    const container = this.docker.getContainer(containerId);
    const info = (await container.inspect()) as { Config?: { OpenStdin?: boolean } };
    if (!info.Config?.OpenStdin) return 'no-stdin';
    // Attach to stdin only, write the line, detach. The container keeps its stdin
    // open after we let go (StdinOnce is false), so the next line can follow.
    const stream = (await container.attach({ stream: true, stdin: true, hijack: true })) as NodeJS.ReadWriteStream;
    await new Promise<void>((resolve, reject) => {
      stream.once('error', reject);
      stream.write(`${line}\n`, (err) => (err ? reject(err) : resolve()));
    });
    stream.end();
    return 'sent';
  }

  execInteractive(containerId: string, opts: { cols?: number; rows?: number }): TerminalSession {
    const dataCbs: ((data: string) => void)[] = [];
    const exitCbs: (() => void)[] = [];
    let stream: NodeJS.ReadWriteStream | null = null;
    let execRef: Docker.Exec | null = null;
    const pending: string[] = [];
    let closed = false;

    const exit = () => { if (!exitCbs.length) return; exitCbs.forEach((cb) => cb()); };

    void (async () => {
      try {
        const exec = await this.docker.getContainer(containerId).exec({
          Cmd: ['sh'],
          Tty: true,
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
        });
        execRef = exec;
        const s = (await exec.start({ hijack: true, stdin: true, Tty: true } as Docker.ExecStartOptions)) as unknown as NodeJS.ReadWriteStream;
        stream = s;
        if (opts.cols && opts.rows) void exec.resize({ w: opts.cols, h: opts.rows }).catch(() => {});
        for (const chunk of pending) s.write(chunk);
        pending.length = 0;
        s.on('data', (chunk: Buffer) => dataCbs.forEach((cb) => cb(chunk.toString('utf8'))));
        s.on('end', exit);
        s.on('error', exit);
      } catch {
        exit();
      }
    })();

    return {
      write(data: string) {
        if (stream) stream.write(data);
        else pending.push(data);
      },
      resize(cols: number, rows: number) {
        void execRef?.resize({ w: cols, h: rows }).catch(() => {});
      },
      onData(cb) { dataCbs.push(cb); },
      onExit(cb) { exitCbs.push(cb); },
      close() {
        if (closed) return;
        closed = true;
        try { stream?.end(); } catch { /* already closed */ }
      },
    };
  }

  private async exec(containerId: string, cmd: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const exec = await this.docker.getContainer(containerId).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({});
    let stdout = '';
    let stderr = '';
    const out = new Writable({ write: (c, _e, cb) => { stdout += c.toString('utf8'); cb(); } });
    const err = new Writable({ write: (c, _e, cb) => { stderr += c.toString('utf8'); cb(); } });
    this.docker.modem.demuxStream(stream as unknown as NodeJS.ReadableStream, out, err);
    await new Promise<void>((resolve) => (stream as unknown as NodeJS.ReadableStream).on('end', resolve));
    const info = await exec.inspect();
    return { stdout, stderr, exitCode: info.ExitCode ?? 0 };
  }

  /** The node's NVIDIA GPUs; stops asking for good on a host without `nvidia-smi` (gpu.ts). */
  private readGpus = createGpuReader();

  async collectResources(): Promise<NodeResources> {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const gpus = await this.readGpus();
    return {
      cpuPercent: cpuPercent(),
      // The real core count, so the panel stops inferring one from RAM (#261).
      cpuCores: os.cpus().length,
      ramUsedMb: Math.round((totalMem - freeMem) / 1024 / 1024),
      ramTotalMb: Math.round(totalMem / 1024 / 1024),
      // Real figures, or none at all (#276). Reporting 0 made a full disk look
      // identical to an empty one, beside meters that were genuine.
      ...((await collectDisk((p) => statfs(p), (await this.diskTarget()).path)) ?? {}),
      // Only when there is a card to report: no GPU is no field, never an empty list.
      ...(gpus ? { gpus } : {}),
    };
  }

  /**
   * Which filesystem this node reports, worked out once (#276).
   *
   * Nobody should have to configure this, so it is derived rather than asked for:
   * an explicit DISK_PATH wins, else Docker's own data root when it is readable
   * from here, else the agent's root — which under overlay2 already reports the
   * filesystem the Docker data lives on. Resolved lazily because it needs a call
   * to the daemon, and cached because the answer cannot change while we run.
   */
  private diskChoice: Promise<DiskPathChoice> | null = null;

  private diskTarget(): Promise<DiskPathChoice> {
    this.diskChoice ??= (async () => {
      let dockerRootDir: string | undefined;
      try {
        dockerRootDir = ((await this.docker.info()) as { DockerRootDir?: string }).DockerRootDir;
      } catch {
        // An old daemon or a restricted socket; the fallback still works.
      }
      const choice = await resolveDiskPath({ dockerRootDir, statfs: (p) => statfs(p) });
      // Said once, so "why does the panel show that disk" has an answer that does
      // not require reading this file.
      console.log(`[node-agent] reporting disk usage for ${choice.path} (${choice.reason})`);
      return choice;
    })();
    return this.diskChoice;
  }

  // Remove any container whose name exactly matches (Docker prefixes names with
  // "/"). Used before create so a leftover doesn't cause a 409 name conflict.
  private async removeByName(name: string): Promise<void> {
    const existing = await this.docker.listContainers({ all: true, filters: { name: [name] } });
    for (const c of existing) {
      if (c.Names?.some((n) => n === `/${name}`)) {
        await this.docker.getContainer(c.Id).remove({ force: true });
      }
    }
  }

  // Pull the image if it isn't present locally, so start() doesn't fail on a
  // fresh host. No-op when the image already exists.
  async pullImage(image: string, auth?: RegistryAuth): Promise<{ imageId: string; digest: string | null }> {
    await new Promise<void>((resolve, reject) => {
      this.docker.pull(image, auth ? { authconfig: auth } : {}, (err: unknown, stream?: NodeJS.ReadableStream) => {
        if (err || !stream) return reject((err as Error) ?? new Error('the pull gave no progress stream'));
        this.docker.modem.followProgress(stream, (doneErr: unknown) => (doneErr ? reject(doneErr as Error) : resolve()));
      });
    });
    const info = await this.docker.getImage(image).inspect();
    return { imageId: info.Id, digest: (info.RepoDigests ?? []).map(digestOf).find(Boolean) ?? null };
  }

  async imageFacts(image: string, containerId?: string, auth?: RegistryAuth): Promise<ImageFacts> {
    let localImageId: string | null = null;
    let localRepoDigests: string[] = [];
    try {
      const info = await this.docker.getImage(image).inspect();
      localImageId = info.Id;
      localRepoDigests = info.RepoDigests ?? [];
    } catch {
      // Never pulled on this node.
    }

    let remoteDigest: string | null = null;
    try {
      const dist = (await this.docker.getImage(image).distribution(auth ? { authconfig: auth } : {})) as { Descriptor?: { digest?: string } };
      remoteDigest = dist.Descriptor?.digest ?? null;
    } catch {
      // Registry unreachable, rate limited, or a private image without credentials:
      // reported as unknown rather than guessed.
    }

    let containerImageId: string | null = null;
    if (containerId) {
      try {
        containerImageId = (await this.docker.getContainer(containerId).inspect()).Image;
      } catch {
        // The container is gone; judge by the local image alone.
      }
    }
    return { image, remoteDigest, localRepoDigests, localImageId, containerImageId };
  }

  private async ensureImage(image: string): Promise<void> {
    const images = await this.docker.listImages({ filters: { reference: [image] } });
    if (images.length > 0) return;

    await new Promise<void>((resolve, reject) => {
      this.docker.pull(image, (err: unknown, stream: NodeJS.ReadableStream) => {
        if (err) return reject(err as Error);
        this.docker.modem.followProgress(stream, (doneErr: unknown) =>
          doneErr ? reject(doneErr as Error) : resolve()
        );
      });
    });
  }
}

// The node's CPU load since the previous heartbeat, across all cores (cpuLoad.ts).
const cpuPercent = createCpuSampler(() => os.cpus());
