# Architecture

System design as built. The conceptual design lives in
[`../../CONCEPTS/infrastructure-platform/architecture.md`](../../CONCEPTS/infrastructure-platform/architecture.md);
this doc tracks the implemented reality and is updated with every change to services, endpoints,
event contracts, or infra topology.

---

## Services

| Service | Status | Role |
|---|---|---|
| `shared` (library) | ✅ Built | Event contract + RabbitMQ helpers, wire-compatible with FinVault |
| `services/control-room` | ✅ Built | Heartbeat monitoring, status thresholds, uptime % + status transitions, HTTP status/uptime API |
| `services/node-agent` | ✅ Built | Docker container lifecycle (with resource-limit/restart enforcement) + node heartbeat/resource reporting + the node's part in the cluster's reverse proxy (a Traefik it runs and writes the routes for — an entry node's for every domain on the entry port each route names — 80, 443 or another, HTTP or HTTPS per route — forwarding to other nodes' proxies with the entry port in a header; the orchestrator hands it the whole picture over internal `PUT /proxy`) |
| `services/orchestrator` | ✅ Built | Node registry, deployment API + least-loaded node selection, lifecycle events; an SFTP server over the agents' file API when `SFTP_PORT` is set (#235) |
| `dashboard` | ✅ Built (MVP) | React/Vite panel: login, overview, deployment form, live server list + stop |
| `services/billing-bridge` | ✅ Built (hosted) | Runtime tracking, credit wallet + ledger, FinVault top-up flow, plan quotas — inert in community edition (#146) |
| `services/gateway` | ✅ Built | Single entry point: CORS, per-client rate limiting, token validation (JWT verified, API tokens passed to the orchestrator), streaming reverse proxy to the orchestrator (#20), and a WebSocket upgrade proxy for the terminal (#69). Request bodies are read whole (10 MB) except a folder upload's tar, which is piped on as it arrives (`streamsRequestBody`) |
| `nexusfleet-runner` (NexusFleet's, optional) | 🧪 Prototype (#522) | Not part of this repo: NexusFleet's container (profile `fleet`) that installs a machine as a node over SSH. The orchestrator starts and follows its jobs (`/nodes/install`, `FLEET_RUNNER_URL`) with a short-lived API token of the administrator who asked; it never runs ssh itself |
| Live container console | ✅ Logs + stats (SSE) + terminal (WS) | Orchestrator proxies the agent's `/logs` + `/stats` SSE and the `/terminal` WebSocket (interactive xterm.js shell, JWT-authenticated) to the dashboard (#68/#71) |

## Editions (open-core)

One codebase, two editions via `NEXUS_EDITION=community|hosted` (default `community`; anything
unrecognised falls back to community). **Community** is the standalone self-hosted manager with no
billing/FinVault dependency; **hosted** turns on usage-based billing for the multi-tenant
hosting-provider scenario. Services resolve their edition from `shared`'s `getEdition()`; the
dashboard reads it from the Orchestrator's public `GET /config` (`{ edition }`) and renders billing
UI only in hosted. Full design: [billing.md](billing.md).

## Event bus

Single durable **topic exchange `finvault.events`** shared with FinVault, plus fanout DLX
`finvault.events.dlx` → queue `finvault.events.dlq`. Consumers bind their own durable queue with the
DLX attached and `nack` without requeue on processing errors.

Envelope: `{ eventId, timestamp, source, event: { type, payload } }`. Payloads are AES-256-GCM
encrypted when `FINVAULT_MESSAGE_KEY` is set; the `type` stays plaintext for routing. Read payloads
via `readPayload()` only.

**Publish durability (#167).** Durable queues protect a message once the broker has *accepted* it —
they do nothing for a publish that never landed. Events that carry state (the Node Agent's
`server.started/stopped/crashed` reports) therefore go through a `PublishOutbox`: a failed publish is
held and replayed **in FIFO order** when the broker returns, so a brief outage can't leave a deployment
stuck in the wrong status. The outbox is bounded (drop-oldest, with a reported `droppedCount`) and
in-memory, so it survives a broker blip but not a process restart. Heartbeats deliberately bypass it —
they're ephemeral, and replaying a stale pulse is worse than losing it. The Node Agent's `/health`
exposes `pendingEvents` / `droppedEvents`.

For the same reason heartbeats are published **non-persistent with a 10 s expiry** (`publishOptions`
in `shared/src/rabbitmq.ts`): kept in the broker's memory, never written to its disk, and dropped by a
queue nobody reads instead of piling up. Persistent, they were ~110 MB/hour of broker disk writes for
messages that are worthless seconds later. Every other event stays persistent.

**Reconnecting (#448).** Every service notices when its broker connection or channel closes and opens a
new one — after 1 s, doubling to at most 30 s between tries, for as long as it takes — and sets every
queue it consumes up again on the new channel. Until #448 the connection was opened once and cached
forever: after a broker restart (a host reboot, `docker compose restart`, a broker update) consumers
stopped without a log line, nodes went offline in the panel and server status froze until each service
was restarted by hand. A consumer whose broker is not reachable at start is kept and set up once it is.
While disconnected a publish answers `false` immediately rather than waiting, which is what the outbox
above is for.

### Routing keys in use

| Routing key | Publisher | Consumer |
|---|---|---|
| `monitoring.heartbeat.service.{name}` | every service (1s) | control-room |
| `monitoring.heartbeat.node.{id}` | node-agent (1s pulse, resources every 5s) | control-room |
| `infra.server.start` / `infra.server.stop` / `infra.server.kill` / `infra.server.restart` / `infra.server.update` (#239), each `.{nodeId}` (#604) | orchestrator | that node's agent |
| `infra.server.started` / `infra.server.stopped` / `infra.server.crashed` | node-agent | orchestrator **and** billing-bridge (runtime intervals, hosted) |
| `infra.node.inventory` (#244) | node-agent, once at startup | orchestrator |
| `infra.server.image-updated` / `infra.server.update-failed` (#239) | node-agent | orchestrator (audit trail) |
| `infra.server.health` (container groups) | node-agent (Docker's healthcheck said something new) | orchestrator (the server's health; a group's ordered start waits on it) |
| `infra.deployment.created` | orchestrator | billing-bridge (learns owner + limits for tracking, hosted) |
| `infra.deployment.updated` | orchestrator | billing-bridge (a resize changes what the server is charged at, #364) |
| `bank.payment.request` | billing-bridge | FinVault (credit top-up charge) |
| `bank.payment.confirmed` / `bank.payment.failed` | FinVault | billing-bridge (add/mark-failed credit) |
| `events.payment.confirmed` / `events.payment.failed` | FinVault's gateway (it routes every event as `events.<type>`) | billing-bridge — the same handlers; FinVault's own P2P confirmations share the key and are ignored by reference (#298) |
| `billing.server.suspend` | billing-bridge (cycle runner) | orchestrator (stops the named servers) |
| `billing.credit.low` | billing-bridge (every `SETTLE_INTERVAL_MS`) | orchestrator (a `credit.low` notification to the account, #379) |
| `invoice.generate` | billing-bridge (cycle runner) | FinVault (monthly invoice record) |
| `monitoring.heartbeat.node.{id}` | node-agent | control-room **and** orchestrator (node registry, and the per-minute node history; the node's GPUs, when it has any, ride on the resources and are kept in memory only) |
| `monitoring.stats.node.{id}` | node-agent, once a minute (`stats.servers`, non-persistent, 2-minute expiry) | orchestrator (resource history of the node's servers) |

Node Agents each bind their own queue `nexusinfra.node-commands.{nodeId}` to the `infra.server.*` command keys with
their node id at the end (#604), and, when their broker user may, `nexusinfra.node-agent.{nodeId}` to the same keys
without it, for an orchestrator from before that. Reports carry the reporting node's id the same way with
`REPORT_KEYS=node`; consumers bind `infra.server.started.#`, which matches both forms
([security.md](security.md#what-an-agent-needs-from-the-broker-583)). The Orchestrator binds one
queue `nexusinfra.orchestrator` to the node heartbeat topic (to maintain its node registry), the
node stats topic (resource history) and the
three `infra.server.*` report keys (to update deployment state). In the hosted edition the Billing
Bridge binds queue `nexusinfra.billing-bridge` to `infra.deployment.created`, the three
`infra.server.*` report keys, `bank.payment.confirmed`/`.failed`, and `events.payment.confirmed`/`.failed`
(#298).

Every publish and consume is logged by event type, **except heartbeats** (`logsTraffic` in
`shared/src/rabbitmq.ts`, #395): at one a second per service and per node they made the logs
unreadable, and a missing heartbeat already shows as a status change in the Control Room. A failed
publish or consume is logged for every event, heartbeats included.

The monthly cycle runner (billing-bridge, hosted) publishes `billing.server.suspend` — the Orchestrator
consumes it and stops the named deployments — and `invoice.generate` (→ FinVault). These are
NexusInfra-only routing keys added in #145; the envelope/encryption contract is unchanged, and the
payment `type`s stay wire-compatible with FinVault. In the hosted edition the Orchestrator also
enforces the plan's `maxServers`/`maxDatabases` at create-time by asking the Billing Bridge
(`GET /billing/:userId/quota`), failing open if it's unreachable so a billing outage never blocks
deploys. See the [CONCEPTS routing-key table](../../CONCEPTS/integration/rabbitmq-architecture.md)
and [billing.md](billing.md).

What one node agent declares, publishes and consumes — and the per-node broker permissions that follow — is in
[security.md](security.md#what-an-agent-needs-from-the-broker-583).

## Metrics (#246)

Every service answers `GET /metrics` in the Prometheus text format, from a small dependency-free
registry in `shared/src/metrics.ts`. Common to all: `nexusinfra_http_requests_total` and
`nexusinfra_http_request_duration_seconds` labelled by **route pattern** (`/deployments/:id`, never
the raw path, so ids cannot mint series), `nexusinfra_build_info`, and process memory/uptime.
Gauges are read at scrape time, and a gauge that cannot be read is left out of that scrape and
counted in `nexusinfra_metric_errors_total` rather than reported as zero.

| Service | Its own metrics |
|---|---|
| orchestrator | `nexusinfra_deployments{status}`, `nexusinfra_nodes{health}` (+ `maintenance`), `nexusinfra_events_published_total{routing_key,outcome}` (a failed publish is an event the broker never took), `nexusinfra_lifecycle_reports_total{type}`, `nexusinfra_notifications_total{outcome,kind}` |
| node-agent | `nexusinfra_agent_containers{state}`, `nexusinfra_agent_commands_total{type}`, `nexusinfra_agent_container_events_total{action}` (#332), `nexusinfra_outbox_pending`, `nexusinfra_outbox_dropped` (#167) |
| control-room | `nexusinfra_monitored_sources{status}`, `nexusinfra_dead_letters` (#243; absent when the broker cannot be asked) |
| gateway | `nexusinfra_gateway_requests_total{route,outcome,status}` — `route` is the routing-table prefix; outcomes `proxied`, `upgraded` (WebSocket handshakes), `rate_limited`, `unauthorized`, `no_route`, `upstream_error` |
| billing-bridge | the common set |

## Heartbeat / status model

1s pulse per source. Control Room derives status from last-seen age: **healthy** < 3s ≤ **degraded**
< 10s ≤ **offline**.

It also tracks **uptime % and status transitions** per source (#165): elapsed time is attributed by
splitting each span exactly at the healthy threshold, so uptime stays accurate even when evaluation is
coarse or irregular. Transitions are kept in a per-source capped ring buffer. State is still
**in-memory** — it resets on restart; persisting history (and alerting on it) is a later phase.

## Persistence

Prisma + SQLite per service (FinVault pattern), PostgreSQL-ready via Prisma. The Orchestrator holds
the first database: nodes (maintained from heartbeats), server configs, deployments, and an
append-only deployment-event audit trail. SQLite runs in **WAL mode** (`useWriteAheadLog` in
`services/orchestrator/src/db.ts`, set at start): each change is written once instead of twice, so
the database sits beside `-wal` and `-shm` files in its volume.

**Node heartbeats are not written per beat.** A node beats every second; each beat used to upsert its
row (~126 MB/hour of writes on one node). The registry keeps the latest beat in memory (`LiveNodes`,
`services/orchestrator/src/liveNodes.ts`) and writes the row on first sight, when the agent's address,
connection or capacity changes, and otherwise once a minute. The repository is wrapped
(`withLiveNodes`) so every `listNodes()` sees the live values — health still turns over at 3 s/10 s.
This assumes one orchestrator per database. Schema source of truth: the service's
`prisma/migrations` directory — never documented here.

**Migrations (#192).** The orchestrator and the billing bridge never migrate their own databases. Each
ships a one-shot `-migrate` image (the same Dockerfile's `migrate` target) that applies them with
Prisma and exits; deployments run it before the service on every start. The service checks Prisma's
record of applied migrations against the ones in its image and refuses to start while any is
missing, so a stack that skips the step fails loudly at start instead of at the first query that
needs a new column.

The Orchestrator's node registry mirrors the same last-seen status model above (healthy < 3s ≤
degraded < 10s ≤ offline); only `healthy` nodes are eligible for placement.

**Server data (#324).** A stop removes the container (#52), so nothing a server needs to keep may live
in it. Each server's data directories are **named Docker volumes labelled with its deployment id** —
the egg's data directory, every `VOLUME` its image declares, and any `persistPaths` an application
names. The agent creates them idempotently at start under deterministic names, so the next container
mounts the same ones; deleting the server asks its node to remove everything carrying that label. An
imported host directory (#268) is a bind mount instead, and outranks a volume on the same path.
Before this, every stop deleted the server's files. The start command is built in one place
(`startCommand.ts`) for creation, start and reconciliation — reconciliation's hand-written copy had
already lost the imported mount.

**Containers that stop on their own (#332).** Each agent follows Docker's `die`/`start` events for
the containers it manages. A container that exits without the agent having asked is reported —
`server.crashed` with the exit code (and "killed by the OOM killer" when that was it), or
`server.stopped` for a clean exit — and one a restart policy brings back is reported running again.
The agent's own work is not mistaken for this: a container it removed (stop, kill, recreate) is
gone by the time it looks, and its own restarts are marked for their duration. Before this, a
server that crashed stayed "running" in the panel until the agent itself restarted.

**Run options and health (container groups).** A server may name the command, entrypoint, user and
working directory its container starts with, and a healthcheck (shared `runOptions.ts`, checked by
the orchestrator and again by the agent before they reach Docker). The agent follows Docker's
`health_status` events next to `die`/`start` and passes each on as `server.health`; an agent from
before this ignores the new start fields and runs the image as it is.

**Container groups.** Servers that belong together share one bridge network on their node,
`nexusinfra-grp-<groupId>`, labelled with the group, each member under its service name — so `db`
is a hostname the other members can use. A member joins it on every start (`runtime.start`, like the
database and proxy networks); the agent's internal `/groups` routes join a container that is already
running, take one out, and remove the network with its group. A group lives on one node.
A group may also hold variables every member starts with; the orchestrator lays each member's own
over them when it builds the start command, so the agent sees one environment. A group backup is a
server backup per member taken together, kept by the group (its newest five) instead of by each
member's retention; restoring it is a group run, ending in a restart in start order. A group's
schedules are ticked by the same one-minute scheduler as a server's.

**Notifications (#236).** Part of the orchestrator rather than a service of its own: it already holds
the accounts, who can access which server, and every event worth announcing. A crash report
(including the ones the agent now notices on its own, #332), a billing suspension, or a node going
offline and coming back (a 5 s watcher; the first look only records, so a restart announces nothing)
becomes one **delivery row per subscribed channel** — webhook (JSON, Discord or Slack) or email over
SMTP. A 15 s worker sends what is due and retries with backoff; rows are claimed atomically, so two
orchestrators never send one twice, and a restart or an unreachable receiver delays a notification
rather than losing it.

**Moving a server (#234).** Because a server's data is a set of volumes on one node, moving it is
moving those: the orchestrator streams each from the source agent's volume export into the target
agent's import (a created-never-started container of the server's own image carries the volume, so
no helper image is needed), then the backup tars, then switches the record, then cleans the source.
Start never moves a server by itself (#329) — it starts on the node that has the data.

**Stored logins.** Logins the panel keeps for something outside it live in one store in the
orchestrator's database — private container registries today; Git hosts and a DNS provider later share
it, and one token may serve several purposes. They are panel-wide and kept by administrators; the
password or token is sealed with `SECRETS_KEY` (see [security.md](security.md#stored-secrets-secrets_key))
and never returned by the API. Each add or change is tested against the registry from the orchestrator
first. The hosted edition does not offer them.

**Pulling with a login.** A server may name one registry login (`registryCredentialId`, cleared when
the login is removed). Commands on the broker are stored by it, so a login never rides in one. Before
any start of such a server (create, start, the reconciler's restart, a move's target), the orchestrator
opens the login in memory and asks the node agent over its internal HTTP API to pull the image with it:
`POST /images/pull { image, auth, ifMissing }` answers `202` with a job (or `200` when `ifMissing`
finds the image already there) and `GET /images/pull/:id` is asked every two seconds until it is done.
The agent hands the login to Docker for that one pull and keeps nothing of it; jobs are forgotten ten
minutes after they finish. Only then does `server.start` go out. An update pulls with the login first
and sends `server.update` with `prePulled: true`, so the agent uses the image it has instead of pulling
without the login. `POST /images/status { image, containerId, auth }` is the update check's version
with a login. An agent too old to have these routes answers `404`, which the panel reports as "update
the node agent".

**Game status (#382).** A running container says nothing about whether anybody can join, so the panel
asks the game itself, in the game's own protocol: Minecraft Java's Server List Ping (TCP), Bedrock's
RakNet unconnected ping (UDP) and Steam's A2S_INFO (UDP, answering the challenge Valve added in 2020).
Which protocol and which **container** port is a property of the egg (`query`); the orchestrator finds
the host port that container port is published on, and asks the owning node's agent, which sends the
packets — it is on the host the port is published on, and the orchestrator may not be able to reach it
at all. Inside the agent's container loopback is the container, so the agent reaches published ports
through `host.docker.internal` (mapped to the host gateway in every compose file; `QUERY_HOST`
overrides). Answers are cached per server for 10 s, with one question in flight, so polling cannot
turn into a flood of packets at a game. The answer is one of `online` (with what the game said),
`offline` (it runs, the game did not answer), `stopped`, `unsupported` (no protocol for this kind of
server) or `unknown` (the node could not be asked) — only `online` carries a player count, so a server
nobody can reach never reads "0 players".

**Multi-node routing (#171).** Placement spans every healthy node, and start/stop/restart are addressed
by `nodeId` over the bus. Direct agent calls (files, exec, terminal, logs/stats, backups, databases)
must reach the node that actually hosts the deployment — previously they all went to a single
`NODE_AGENT_URL`, which silently operated on the wrong host once a second node existed. Each node now
advertises its agent's base URL on its heartbeat (`AGENT_URL`; `POST /nodes` can also set it), and the
Orchestrator resolves the owning node per request, falling back to `NODE_AGENT_URL` when a node reports
none — so single-node setups behave exactly as before.

**Agent links (#416).** A node behind NAT has no address to advertise. Its agent (`AGENT_LINK_URL`) opens
one WebSocket to the gateway's public `/agent-link` route instead, which the orchestrator accepts against
a per-node token. Such a node is recorded as `connection: outbound`; its agent URL resolves to a name only
the link understands, and `agentFetch` and the terminal proxy carry the same requests over link streams
that the agent pipes into its own HTTP server. Heartbeats and server commands still use the broker.
Details: [agent-link.md](agent-link.md).

In the hosted edition the Billing Bridge keeps its own SQLite store: tunable pricing/quota plans,
per-deployment runtime intervals, a per-user credit wallet, an append-only credit ledger (top-ups +
charges), and monthly billing cycles. Same "schema lives in `prisma/migrations`, not in docs" rule.
