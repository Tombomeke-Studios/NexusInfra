# NexusInfra — CLAUDE.md

Infrastructure & server-management platform: TypeScript (Node.js, ESM) backend services + React dashboard
+ Docker-orchestrating node agents. Integrates with FinVault for usage-based billing over RabbitMQ.
This file is **context + rules only** — all tasks and progress live in [TODO.md](TODO.md).

Design source of truth: [`../CONCEPTS/infrastructure-platform/`](../CONCEPTS/infrastructure-platform/)
and [`../CONCEPTS/integration/`](../CONCEPTS/integration/).

---

## 0. Where we are — read this first

**One codebase, two products.** `NEXUS_EDITION=community|hosted` (default `community`) decides which
one a running stack is. Never fork the two apart; anything edition-specific goes behind that flag.

| | **Community** | **Hosted** |
|---|---|---|
| Who runs it | Anyone self-hosting the panel on their own machines | The public/portfolio instance |
| Billing & FinVault | off | on (Billing Bridge, credit wallet, plan quotas) |
| Accounts | created by an administrator | customers register themselves |

**Current phase: 6 — multi-user sharing + two shippable releases** ([TODO.md](TODO.md) has the
checklist; every item carries its issue ref). The order matters and each step is one branch + PR:

1. ~~Edition flag reaches every service (#173)~~ — done.
2. **Accounts (#174)** — real users, local identity behind an `AuthProvider` seam.
3. ~~Access control (#175)~~ — done. Every server route declares a permission; no access answers 404.
4. ~~Subuser invites bound to real accounts (#176)~~ · ~~teams (#177)~~ · ~~role-aware UI (#178)~~ — done.
5. ~~Release pipeline: per-edition images + `deploy/{community,hosted}` bundles (#179)~~ — done.

**Phase 6 is complete.** Tag `vX.Y.Z` on `main` to cut a release; see [docs/deployment.md](docs/deployment.md).

**Vocabulary** — keep these distinct, they are two different things:
- **Platform role** (`owner` / `admin` / `observer` / `user`, plus custom roles) — panel-wide standing:
  who may manage nodes and accounts, as named permissions in `platform.ts`. Read from the account on
  every request. One role is the **default** — what every new account gets (`user` until changed; never
  owner or admin). Some permissions only add to another (`requires`: `nodes.stats` and `nodes.network` on
  top of `nodes.view`) and are never held without it.
- **Server role** (`owner` / `admin` / `operator` / `viewer`) — what one person may do to one
  server, granted directly or through a team. Resolved per request, never stored on the token.

---

## 1. Language policy

**Everything is written in English** so the project is uniform end to end:

- UI copy, labels, toasts, error messages
- Code comments, identifiers, log output
- Documentation (`docs/`, README, this file), commit messages, PR titles/bodies, test names

## 2. Branch strategy — three tiers

```
feature/<topic>  →  dev  →  staging  →  main
```

| Branch | Purpose | Who merges into it |
|---|---|---|
| `feature/<topic>` | Active development — one logical topic per branch | You, via PR |
| `dev` | Integration — always CI-green, shared ground truth | PRs from feature branches |
| `staging` | Production preparation — smoke tests, env hardening | PR from `dev` once a milestone is complete |
| `main` | Production — only ever updated from `staging` | PR from `staging` after sign-off |

**Rules:**
- A feature branch **never** targets `main` or `staging` directly.
- `staging` only receives merges from `dev` — never individual feature branches.
- `main` only receives merges from `staging` — never from `dev` or feature branches.
- **`main` and `staging` are permanent branches — never delete them.**
- A red CI on `dev` is everyone's problem — fix it before opening new PRs.
- The GitHub **default branch is `dev`**: new PRs target it by default.

## 2a. GitHub issues — every task is a trackable issue

Tasks live in two places that must stay in sync:

- **TODO.md** — the working checklist, grouped per branch (single source of truth for *progress*)
- **GitHub issues** — the trackable mirror of every open TODO item (single source of truth for *linking*: PRs, commits, discussion)

**Trigger table — when X happens, the agent does Y, immediately and unprompted:**

| Moment | Action |
|---|---|
| You add an actionable item to TODO.md | Create its GitHub issue and put the `(#N)` ref on the TODO line |
| You promote a backlog group to `feature/<topic>` | Verify every item in it has an issue; create any missing ones first |
| You discover a bug while working | Issue immediately (`type:bug`), then decide: fix now or backlog |
| You open a PR | One `Closes #N` line **per completed issue, each on its own line** in the PR body |
| The PR merges | Verify the issues auto-closed; move the group to Done in TODO.md |

**Rules:**

1. **Every actionable TODO item gets a GitHub issue** — at the latest when its backlog
   group is promoted to an active `feature/<topic>` group; bugs get one immediately.
   Create with `gh issue create --title "..." --body "..." --label type:<y>`.
2. **Title** = the TODO line, imperative. **Body** = context, acceptance criteria, affected files.
3. **Labels:** one `type:*` label (bug/feature/refactor/test/docs/ci).
4. **TODO.md items carry their issue ref:** `- [ ] Fix X (#12)`.
5. **PR bodies close their issues:** each completed issue must appear as its own `Closes #N` line — never comma-separated on one line (`Closes #1, #2` only auto-links the first in GitHub's Development panel).
6. An issue is only ever closed by a merged PR — or manually with a comment.
7. Open issues are the **backlog**, not a failure signal.

## 2b. The iteration loop (follow for every unit of work)

A "unit" = one function, feature, fix, or refactor — the smallest shippable slice.

1. **Pick** the next unticked item from the active branch group in TODO.md.
2. **Read context** before touching code: the codebase map below + the matching doc.
3. **Write tests first** (TDD): write or outline tests for the expected behavior before implementing.
4. **Implement** the slice. Match surrounding style; reuse existing patterns.
5. **Run tests** and verify they pass.
6. **Document it**: update the affected doc(s); new files also update the codebase map in this file.
7. **Tick TODO.md** for the item (add follow-up items you discovered to the backlog).
8. **Commit** — one small commit containing the code + tests + docs + TODO tick.
9. **Push** — `git push` after every commit.
10. Repeat 1–9 until the branch group is fully ticked.

**Branch finish protocol** (after the last item on a feature branch):
1. Run CI locally: `npm run build && npm run lint && npm test` — all must pass.
2. Push the final state and open a PR **targeting `dev`**.
3. **Wait for CI to pass on the PR** — a red PR is not done.
4. After merge: move the branch group in TODO.md to the Done section.

**Promoting `dev` → `staging` → `main`:**
1. Open a PR `dev → staging` only when a full milestone is complete. Wait for CI.
2. After merge to `staging`, verify CI passes on staging push.
3. Open a PR `staging → main` only after step 2 is signed off. Wait for CI.
4. After merge to `main`: tag the release (`git tag vX.Y.Z`) and push the tag.
5. **Back-merge `main` into `dev`** with a PR, then sync `staging` from `dev`. Do not skip this.

> **Why step 5 exists.** Merging a promotion PR creates a merge commit **on the target branch** —
> `dev → staging` puts one on `staging`, `staging → main` puts one on `main`. They are born on the
> receiving side and never travel back on their own, so `main` silently drifts ahead of `dev` by two
> commits per release. The code is fine; the history is not, and by the third release `main` was six
> commits ahead of `dev` with an identical working tree.
>
> Check it with `git log --oneline origin/dev..origin/main` — that should be empty once a release is
> finished. `git diff origin/dev origin/main` being empty only tells you no *content* is missing.
>
> A back-merge leaves one small sync commit behind each time. The alternative is to fast-forward the
> lower branches instead (`git push origin main:dev`), which adds no commits at all, but rewrites
> nothing only because the branches are strict ancestors — verify that with
> `git merge-base --is-ancestor origin/dev origin/main` before ever reaching for it.

## 3. Commit rules

- **One logical change per commit.** If the message needs "and", split it.
  Code + its tests + its docs + its TODO tick belong *together* in that commit.
- Never mix refactoring with behavior changes; never mix dependency bumps with code.
- Format: `type(scope): imperative summary` — body explains *why* when non-obvious.
  - **Types:** `feat` `fix` `docs` `chore` `refactor` `test` `ci`
  - **Scopes:** `shared` `control-room` `orchestrator` `agent` `billing` `gateway` `dashboard` `db` `infra` `docs`
  - Examples: `feat(shared): add event envelope with AES-GCM payloads`, `ci(infra): add GitHub Actions workflow`.
- Before every commit: verify tests pass and linting is clean.

## 4. Testing rules

- **Backend (TypeScript):** Vitest, colocated `*.test.ts` files next to source (`shared/src/events.test.ts` pattern).
- **Dashboard (React):** Vitest for unit tests, colocated `*.test.ts(x)` files.
- **New backend logic => unit tests required** (event handlers, node selection, billing calculations).
- **Bug fixes:** when feasible, write the test that catches the bug first (TDD).
- **Integration tests (#242):** `*.integration.test.ts`, run by `npm run test:integration` (never by
  `npm test`) and by CI's `integration` job against a real RabbitMQ and a real Prisma database. Put a
  test there when only the real thing can prove it — a binding, a unique index, a transaction.
- **Wire compatibility with FinVault is test-guarded** — `shared/src/events.test.ts` locks the envelope
  shape and AES-256-GCM layout. Never change these without an equivalent change in FinVault.

## 5. Documentation rules — which doc owns what

**No database code in documentation.** Docs must never contain SQL DDL,
migration snippets, index definitions or column-level schema listings — a
readable schema dump makes it easier for an attacker to map the data model
and hunt for gaps. Describe *what* is stored and *why* in prose (entity-level
relationship diagrams without columns are fine); the schema's source of truth
is the migrations directory.

| You changed... | Update |
|---|---|
| Services, endpoints, event contracts, infra topology | [docs/architecture.md](docs/architecture.md) |
| Auth, secrets, message encryption, security concerns | [docs/security.md](docs/security.md) |
| Docker, CI/CD, deployment | [docs/deployment.md](docs/deployment.md) |
| A service's port, env vars or volumes | **also** [docs/images.md](docs/images.md) — people assemble stacks from it |
| API endpoints, request/response formats, routing keys | [docs/api.md](docs/api.md) |
| Pricing, quotas, the credit wallet, the billing cycle (hosted) | [docs/billing.md](docs/billing.md) |
| New/moved/renamed files, new commands, new gotchas | **This file** (map in section 7) |
| Setup / how-to-run instructions | README.md |
| The installer's behaviour or prompts | [docs/installer.md](docs/installer.md) |
| Tasks, progress, follow-ups | [TODO.md](TODO.md) — and *only* there |
| Product concept / cross-project design decisions | `../CONCEPTS/` (separate repo — commit there separately) |

## 6. Commands

| What | Command (repo root) |
|---|---|
| Install workspace deps | `npm install` |
| Build everything (shared first) | `npm run build` |
| Build/run the CLI | `npm run build --workspace=cli` · `node cli/dist/index.js --help` |
| Run all tests | `npm test` |
| Integration tests (real broker + DB, #242) | `RABBITMQ_URL=amqp://guest:guest@localhost:5672 npm run test:integration` |
| Lint all workspaces | `npm run lint` |
| Dev watch: shared + control-room | `npm run dev` |
| Start stack (RabbitMQ + services, Docker) | `docker-compose up` |
| Start only the broker | `docker-compose up rabbitmq` |
| Stack beside FinVault (hosted, FinVault's broker) | FinVault's `docker compose up -d` first, then `docker compose -f docker-compose.yml -f docker-compose.finvault.yml up -d --build` ([docs/deployment.md](docs/deployment.md#combined-deployment-with-finvault)) |
| Run the dashboard (dev) | `npm --workspace dashboard run dev` (http://localhost:5173) |
| RabbitMQ management UI | http://localhost:15672 (guest/guest) |
| Control Room health / status | http://localhost:9000/health · /status |
| Orchestrator API | http://localhost:9200 (sign in as `ADMIN_EMAIL` / `ADMIN_PASSWORD`) |
| Billing Bridge (hosted only) | http://localhost:9300/health · billing routes when `NEXUS_EDITION=hosted` |
| API Gateway | http://localhost:9400 (fronts the orchestrator; JWT + rate limit) |

## 7. Codebase map — where is what

### shared (event contract + messaging)
| Path | Contents |
|---|---|
| `shared/src/events.ts` | Event union, envelope, AES-256-GCM payload encryption — **wire-compatible with FinVault** (same algorithm, KDF salt, envelope shape) |
| `shared/src/rabbitmq.ts` | Connect/publish/consume helpers targeting the shared `finvault.events` topic exchange + `finvault.events.dlx`. `createBroker` (#448) keeps the connection alive: a lost connection or channel is reopened with backoff (`reconnectDelayMs`, 1 s → 30 s) and **every registered consumer is set up again**; a publish while disconnected answers `false` at once. `publishOptions(eventType)`: heartbeats non-persistent with a 10 s expiry, per-minute `stats.*` non-persistent with a 2-minute expiry, everything else persistent. A broker user that may not declare the shared exchanges (403) looks them up instead (#603). `currentRabbitChannel()` for passive checks — never hold a channel across calls, it dies with the broker's next restart |
| `shared/src/nodeRouting.ts` | Keys per node (#604), pure: `COMMAND_KEYS`/`REPORT_KEYS`, `nodeKey(key, nodeId)`, `senderOf(routingKey)`, `speaksForItself`. `consumeRabbitQueue(…, { optional: true })` is refused quietly; every consumer gets the routing key as second argument |
| `shared/src/keepAlive.ts` | `keepAlive(beat, ms)` (unref'd interval, a throwing beat is ignored) + `SSE_KEEP_ALIVE` comment line + `KEEP_ALIVE_MS` (25 s) — keeps console log/stats streams and the terminal open through idle-closing proxies |
| `shared/src/heartbeat.ts` | `startHeartbeat(name)` (service pulse) + `startNodeHeartbeat(nodeId, collectResources, {agentUrl})` (node pulse, resources every 5s, advertises the agent URL for #171); both take an injectable publisher |
| `shared/src/edition.ts` | Open-core edition flag: `Edition` type + `resolveEdition`/`getEdition`/`isHosted` (reads `NEXUS_EDITION`, defaults `community`) |
| `shared/src/edition.ts` | The open-core flag. **The image decides**: `getBuildEdition()` reads a stamp baked into the image, which outranks `NEXUS_EDITION`; `assertEditionIsRunnable()` exits on a mismatch. No stamp (running from source) → the env decides (#189) |
| `shared/src/database.ts` | `isPostgresUrl`/`databaseProvider` — which database `DATABASE_URL` names; the one rule both services use to pick a Prisma client (#241) |
| `shared/src/copyDatabase.ts` | Moving an installation between databases (#241): `modelsFromDmmf`, `copyOrder` (topological, refuses a cycle), `copyDatabase` (paged by primary key, refuses a non-empty target — except `MIGRATION_SEEDED_MODELS`, the rows a migration seeds, replaced when every other table is empty — checks counts). Pure; `scripts/sqlite-to-postgres.mjs` wires it to the clients |
| `shared/src/version.ts` | Build identity: `getVersion()` (reads `APP_VERSION`, baked by the release build) + `buildInfo()` → `{ version, edition }`, spread into every service's `/health` (#173) |
| `shared/src/outbox.ts` | `PublishOutbox` + `startOutboxFlusher` — holds a failed publish and replays it **in order** when the broker returns; bounded (drop-oldest + `droppedCount`). Wrap publishers whose events carry state (#167) |
| `shared/src/metrics.ts` | Prometheus metrics for every service (#246): dependency-free `MetricsRegistry` (counters, histograms, scrape-time gauges that fail soft), `httpMetrics` (labels by **route pattern**, never the raw path), `metricsHandler` (`METRICS_TOKEN`), `registerBuildInfo` |
| `shared/src/agentLink.ts` | The agent link's wire (#416, [docs/agent-link.md](docs/agent-link.md)): frames `[type u8][streamId u32 BE][payload]` (OPEN/DATA/END/RESET = 1–4), `LinkSession` (streams over one WebSocket) and `LinkStream` (a `Duplex` with the socket no-ops undici and `http` call), the 1 MiB backpressure mark, `keepLinkAlive` (15 s ping, 45 s silence). **The numbers are a contract with NexusFleet** |
| `shared/src/migrations.ts` | Is the database migrated? (#192): pure `shippedMigrations`/`migrationsDirFor`/`pendingMigrations` + `assertMigrated`, which exits a service whose database lacks a shipped migration. Reads Prisma's `_prisma_migrations` only — **applying stays Prisma's job**, in the `-migrate` image. A database it cannot reach is reported as that, never as missing migrations; one newer than the image only warns |
| `shared/src/internalToken.ts` | Service-to-service shared secret: `INTERNAL_TOKEN_HEADER`, `getInternalToken`, `tokensMatch` (constant-time). Guards the Node Agent's internal API (#169). Rotation: receivers take `acceptedInternalTokens()` (current + `INTERNAL_API_TOKEN_PREVIOUS`) through `tokenAccepted`; senders send only the current one |
| `shared/src/stopTimeout.ts` | `parseStopTimeout` (whole seconds 1–600, `null` = Docker's 10) — how long a server gets to shut down. The orchestrator stores it per server (`stopTimeoutSec`), the start command carries it, and the agent checks it again and sets it as the container's `StopTimeout`, so every stop of that container waits that long |
| `shared/src/runOptions.ts` | How a container runs beyond its image (container groups): `parseRunOptions` (command/entrypoint as argument lists, `user`, absolute `workingDir`) and `parseHealthcheck` (Docker's `CMD`/`CMD-SHELL`/`NONE`, whole-second timings), `hasHealthcheck`, `HealthStatus`; and the group rules — `isServiceName` (a DNS label: the hostname the other members use), `isGroupId`, `groupNetworkFor` (`nexusinfra-grp-<id>`). Checked by the orchestrator **and** again by the agent, as the stop timeout |
| `shared/src/events.test.ts` | Wire-compatibility guard tests (encryption round-trip, ciphertext layout, envelope shape) |

### services/control-room (heartbeat monitoring)
| Path | Contents |
|---|---|
| `src/monitor.ts` | Pure monitor core: `statusFor`, `healthyOverlapMs` (exact threshold splitting) + `Monitor` — per-source liveness, status transitions (capped ring buffer) and uptime % ; every method takes an explicit `now` |
| `src/dlq.ts` | Dead-letter watch (#243): pure `readDlq`/`describeDlq` over an injected queue probe. Reports `unknown` rather than `0` when the broker cannot be asked — not knowing is not the same as knowing nothing failed |
| `src/index.ts` | Wiring: HTTP `/health` · `/status` (+ `uptimePercent`) · `/uptime` (transitions + cumulative), consumes `monitoring.heartbeat.#`, healthy→degraded(3s)→offline(10s) |
| `Dockerfile` | Multi-stage workspace build (pattern shared by all services) |

### services/node-agent (Docker host agent)
| Path | Contents |
|---|---|
| `src/runtime.ts` | `ContainerRuntime` interface + `DockerodeRuntime` (real Docker via dockerode) + host resource collection + per-container log/stats streams |
| `src/logConfig.ts` | `logConfigFor(defaultDriver)` — the 10 MB × 3 json-file log cap for server containers; leaves a non-json-file daemon default alone |
| `src/stats.ts` | `parseDockerStats` — pure derivation of `ContainerStats` (CPU%, mem, network) from a Docker stats sample, plus `limitsOf` (the container's own CPU/memory caps from its HostConfig — Docker's stats show the **machine's** cores, and an uncapped container's memory limit is the host's RAM) |
| `src/serverSamples.ts` | Resource history, the agent's half: `ServerStatsAccumulator` (per-minute averages per server; traffic as the sum of differences between readings, a counter that went down started over) and `startServerSampler` — `runtime.sampleServers()` every 10 s, one non-persistent `stats.servers` per finished minute on `monitoring.stats.node.{nodeId}`. A failed reading is a gap, never a zero |
| `src/cpuLoad.ts` | Node CPU load, pure: `cpuTotals`, `loadBetween`, `createCpuSampler` — the load **since the previous heartbeat**. `os.cpus()` counters run from boot, so reading them once gave the average since the machine started, which barely moved |
| `src/gpu.ts` | The node's NVIDIA GPUs for the heartbeat: pure `parseNvidiaSmi` (CSV from `nvidia-smi --query-gpu`; `[N/A]` is left out, never 0; bad lines skipped, names sanitised, at most 16 cards) and `createGpuReader` — `nvidia-smi` missing is final (the agent stops asking), any other failure is that beat only. The agent only sees a GPU with the nvidia runtime (`docker-compose.gpu.yml`); the Alpine image carries `gcompat` because the driver's `nvidia-smi` is a glibc program |
| `src/ports.ts` | Pure `publishPorts`/`parseContainerPort` (#313) — the container side of a mapping may name its protocol in Docker's notation (`2456/udp`, `27015/tcp+udp`); no suffix means TCP, as before. The protocol used to be hardcoded, and Docker *defaults* to TCP, so a UDP game published nothing at all: three of the four eggs are UDP games and Valheim and Rust need no TCP for play. The container ran, the panel showed it green, and nobody could join |
| `src/limits.ts` | `resourceLimitsToHostConfig` — pure translation of a server's `ResourceLimits` (%) into Docker HostConfig caps (Memory, NanoCpus, RestartPolicy, …) enforced at start |
| `src/cgroupSupport.ts` | What this host's cgroups actually accept (#288): pure `withCgroupSupport` drops HostConfig fields the kernel would reject, `detectCgroupSupport` probes for them. Setting `BlkioWeight` on a host with no `io.weight` fails **container init**, and the form defaults `ioPriority: normal` — so every server on Docker Desktop refused to start. `io` in `cgroup.controllers` is not the signal; the file's existence is |
| `src/files.ts` | Pure file helpers: `normalizeContainerPath` (traversal guard), `parseLsOutput`, `buildTarball`, `extractSingleFile` (the one file in a `getArchive` tar; skips PAX headers, refuses a directory or link) |
| `src/fileRoutes.ts` | `createFileRouter` — internal container-file CRUD HTTP (list/read/write/mkdir/rename/delete) over the runtime, plus a raw-bytes read (`GET /files/:id/binary`, capped by `MAX_DOWNLOAD_BYTES`) for SFTP (#235), and `PUT /files/:id/archive` — a whole folder as a tar, streamed through `archive.ts` into `runtime.extractArchive` (`mkdir -p`, `clear=true` empties it with `find -mindepth 1 -delete`, then putArchive with an `abortSignal` — a tar that fails while the directory is being made would otherwise leave Docker waiting for a body forever; the request is piped, not `pipeline`d, so a refusal can still be answered) |
| `src/archive.ts` | The folder upload's guard, pure: `createArchiveGuard` — a Transform that checks each ustar header **before** it passes (plain files and folders only: no links, devices or PAX/GNU headers — a PAX header can rename the next entry; relative names, no `..`), rewrites owner (the `uid`/`gid` the orchestrator names, else root) and mode (`0644`/`0755`, no setuid), and counts against `archiveLimitsFromEnv` (`MAX_ARCHIVE_BYTES` 256 MB, `MAX_ARCHIVE_ENTRIES` 10 000; `ArchiveRejected` carries 400 or 413). A refused entry stops the stream, which makes putArchive fail — earlier entries stay |
| `src/databases.ts` | Managed databases, pure (#109, #490): `buildDatabaseSpec` (image, env, data directory, the server's network `serverNetworkFor`, alias, optional exposure), `databaseContainerName` (carries the server id), `parseExposeAddress` (`DATABASE_EXPOSE_ADDRESS`; refuses `0.0.0.0`/`::`), `DATABASE_LABEL`. `DockerodeRuntime.startDatabase`/`removeDatabase` run it: a named volume, `unless-stopped`, a random root password, no host port unless exposed |
| `src/hostPorts.ts` | Host ports **other** containers on the machine publish (the panel's own servers excepted), pure `hostPortsInUse` + internal `GET /ports/in-use`. The orchestrator counts them as taken at create, edit and start (`ExternalPorts` in `portAllocation.ts`, fail-open) — the panel only knew its own allocations, so a port another stack held (Earshot on 8000) was a create that crashed at start |
| `src/proxy.ts` · `src/proxyRoutes.ts` | The node's part in the cluster's reverse proxy, agent side. A role: `entry` (a router for every route on the entry port it names — `web`/`websecure` for 80/443 (always HTTP/HTTPS), `p<port>` for an extra web port, HTTP or HTTPS per route (Traefik tells the two apart on one port), `t<port>` (TCP, `HostSNI(*)`, LAN only by `ClientIP`) and `u<port>` (UDP, never LAN only) for a TCP/UDP route, which goes to one server for every name — its own over the proxy network, another node's at the host port that server publishes; the extra ports the routes use are published on an entry node only, inside on 20000+ (web), 21000+ (TCP), 22000+ (UDP) — its own servers directly, others' to their node's forwarding port with the Host kept and the entry port set in `ENTRY_PORT_HEADER`; LAN only checked here) or `internal` (only `forward`, whose routers match domain **and** that header, plus a header-less fallback for the route on 80 from older entry nodes). `entryPortClash` refuses an extra port the node's own `PROXY_*_PORT` uses. A port is one kind (web, Minecraft, TCP; UDP apart); a domain once per web or Minecraft port; a TCP/UDP port to one server. At most 20 extra ports of every kind. A route from an older orchestrator (`tls`, no `protocol`, or no `entryPort`) is still read. Pure `parseProxyState` (checked again here — a domain goes into a Traefik rule; remote routes only on an entry node), `traefikDynamicConfig` (`lan-only` = `ipAllowList` by source address; `from-entry` = the entry nodes' addresses, on `forward`), `traefikContainerSpec` (pinned `traefik:v3.8.0`, `nobody`, no capabilities, read-only, **no socket, no API**, `PROXY_LABEL` and never `MANAGED_LABEL`; `PROXY_SPEC_LABEL` hashes the static config, so a role, port or entry-node change makes it anew; forwarded headers trusted from the entry nodes only), `proxyNetworkFor`/`proxyAliasFor`, `proxyPortsFromEnv` (`PROXY_HTTP_PORT`/`PROXY_HTTPS_PORT`/`PROXY_FORWARD_PORT`). `DockerodeRuntime.applyProxy` (the `ProxyRuntime` interface, apart from `ContainerRuntime` so its fakes need not grow it) makes Traefik, the networks and the routes file match; `proxyInstance` (constructor option, test only) lets two agents share a daemon. Internal `GET`/`PUT /proxy`, one change at a time; `GET` also reports `hostAddress` (`src/hostAddress.ts`: the default route's source address — in a container, from a hardened helper of the agent's own image on the host's network; on demand, kept 4 minutes) |
| `src/gameRouter.ts` · `src/gameRouterMain.ts` | Minecraft Java servers by domain, on 25565 and on any extra Minecraft entry port (`gameListenPorts`; inside on 30000+, passed as `inside=entry` args): reads the name from a client's first packet and pipes to that server for that port (or to another node's router, with a PROXY line whose destination port is the entry port). Runs as its own container from the agent's image (`applyGameRouter` in `runtime.ts`), there only while a domain needs it; remade only when its own code changes, since that disconnects players. `gameRouterMain query` asks a server without a published port for its players |
| `src/groups.ts` | Container groups, agent side: pure `dockerRunConfig` (run options → Docker's `Cmd`/`Entrypoint`/`User`/`WorkingDir`/`Healthcheck`, timings in ns), `healthFromAction` (Docker's `health_status: …` events → `server.health`), `GROUP_LABEL`, the `GroupRuntime` interface (apart from `ContainerRuntime`, like `ProxyRuntime`) and `createGroupRouter` — internal `PUT /groups/:groupId/members/:containerId` (`{ alias }`: join a running container under its service name, again under a new one), `DELETE …/members/:containerId`, `DELETE /groups/:groupId` (only a network labelled with that group). `runtime.start` joins a member on every start, making the network on first use |
| `src/dbRoutes.ts` | `createDatabaseRouter` — internal DB provision/deprovision HTTP. Exposing needs the node's `exposeAddress` (409 without; a taken port is retried); delete removes **database containers only** (404 for anything else) |
| `src/backups.ts` | Pure backup helpers: `backupRef`, `isSafeRef`, `backupFilePath` (traversal-safe tar paths) |
| `src/bkRoutes.ts` | `createBackupRouter` — internal backup HTTP: tar snapshot/restore/delete/**download** of a container path (stored on the node, and off-site when configured — restore/download fall back to it, #232) |
| `src/s3.ts` | Off-site backups (#232): `signV4` (hand-rolled SigV4, pinned to AWS's published example; matches botocore byte-for-byte), `S3Target` put/get/delete, `offsiteFromEnv` (`BACKUP_S3_*`, off unless bucket + keys are set) |
| `src/disk.ts` | Pure disk reporting (#276): `diskUsageFrom` (statfs blocks → GB, counting the root reserve as used) + `collectDisk`, which reports **nothing** when it cannot measure. The agent used to return `0`, which the panel rendered as an empty disk beside real meters |
| `src/imports.ts` | Directory imports (#268): pure `isContained`/`resolveImportPath` (symlink-resolved containment against `IMPORT_ROOT`) + the internal validate router. **A bind mount is a host-escape primitive** — admin-only, off unless `IMPORT_ROOT` is set, and re-checked by the agent at start |
| `src/volumes.ts` | Server data (#324): pure `volumeNameFor` (deterministic per deployment + path), `pathsToPersist` (requested ∪ image `VOLUME`s, minus an imported bind) and `createDataRouter` — internal `DELETE /deployments/:id/data`, which removes only what carries the `nexusinfra.deployment` label. **Stop removes the container, so anything not in one of these volumes is gone on the next start** |
| `src/images.ts` | Image updates (#239): pure `imageUpdateStatus` (registry vs node vs container → `current`/`update-available`/`pulled-not-applied`/`unknown` — never "current" when the registry could not be asked) + internal `GET /images/status` (and `POST` with a registry login in the body — never in a query string). The `server.update` command pulls **before** it recreates, so a failed pull never takes a server down; with `prePulled: true` (a private image, pulled with its login just before) it does not pull again |
| `src/pullRoutes.ts` | Pulls with a registry login (private registries): internal `POST /images/pull {image, auth?, ifMissing?}` → `202` + job id (or `200` at once when `ifMissing` and the image is here), `GET /images/pull/:id` until `done`/`failed` (jobs kept 10 min). The login goes to Docker's `authconfig` **in memory only** — never on disk, in a log, in the job, or on the broker; `safePullError` scrubs it from Docker's error. `parsePullRequest` |
| `src/migrateRoutes.ts` | Moving a server (#234), node side: list/export/import/remove a server's volumes (tar streams through a created-never-started carrier container) + receive a backup tar. **Both imports refuse to overwrite** — two agents on one daemon share volumes, and an import "into" the source followed by the source clean-up would delete the only copy |
| `src/diskUsage.ts` | Per-server disk use (#347): pure `diskByDeployment` over Docker's `system df` (volumes by deployment label + the writable layer), a one-minute cache that shares an in-flight walk, and the internal `GET /disk` · `/deployments/:id/disk`. Docker's `-1` stays **unknown**, never `0`. Measured, not enforced — `StorageOpt` would cap only the writable layer, and the data is in volumes (#278) |
| `src/query.ts` | Game status wire formats (#382), pure: VarInt + Minecraft Server List Ping framing, Bedrock's RakNet unconnected ping/pong, Steam A2S_INFO (+ the 2020 challenge). A field the game did not report is `null` — a hidden player count is never `0` |
| `src/queryRoutes.ts` | The sockets (`net`/`dgram`, one hard deadline per question, A2S challenge round) + internal `GET /query?protocol=&port=` → `online` with what the game said, or `offline` with why. Asks `QUERY_HOST` → `host.docker.internal` → `127.0.0.1`: **loopback in the agent's container is the container**, so the compose files map the name to the host gateway (a bundle test keeps it there) |
| `src/link.ts` | The agent's half of the agent link (#416): `linkConfigFromEnv` (`AGENT_LINK_URL`/`_TOKEN`/`_ALLOW_INSECURE`; `wss://` unless loopback or the opt-in — a wrong one stops the agent), `nextRetryMs` (1 s doubling to 30 s), `startAgentLink`, and `answerStream`, which pipes an OPEN to `127.0.0.1:<PORT>` and **nothing else** |
| `src/execRoutes.ts` | `createExecRouter` — internal console HTTP: one-shot `sh -c` command exec in a container (#68) |
| `src/consoleRoutes.ts` | `createConsoleRouter` + pure `consoleLineProblem` — a line typed into the server process's **stdin** (`runtime.sendInput`), how a game command reaches the game. Containers are created with `OpenStdin: true, StdinOnce: false, Tty: false`; one created before that answers `409 no-stdin` (stop + start recreates it — `restart` does not) |
| `src/terminal.ts` | `attachTerminal` — pure bridge wiring a WebSocket to an interactive TTY session (`runtime.execInteractive`); JSON `input`/`resize` frames in, raw output out (#71) |
| `src/internalAuth.ts` | `requireInternalToken` (Express) + `upgradeAuthorized` (WS handshake) — every internal route/upgrade needs the token; `/health` stays open (#169). `agentAcceptedTokens`: with `AGENT_TOKEN` set (#582) **only** that token, else the shared one (+ previous); `agentTokenProblem` (shorter than 32 characters stops the agent) |
| `src/agent.ts` | Command handling: consumes server.start/stop/restart/update for this node, publishes server.started/stopped/crashed; dependency-injected for testing (index.ts injects the outbox-backed publisher). `handleContainerEvent` (#332) reports containers that die or come back **without being asked** — fed by `runtime.watchContainers` (Docker events); a container the agent removed is gone when it looks, and its own restarts are marked only while they run |
| `src/agent.test.ts` | Unit tests with a fake runtime + captured publisher (no Docker/broker needed) |
| `src/index.ts` | Entry: DockerodeRuntime + agent, binds `nexusinfra.node-agent.{nodeId}`, HTTP `/health` + internal SSE `/logs/:containerId` · `/stats/:containerId` + file CRUD + internal WS `/terminal/:containerId` (PTY shell, #71) |

### services/orchestrator (deployment control plane)
| Path | Contents |
|---|---|
| `prisma/postgres/` | The PostgreSQL schema (**generated** from `../schema.prisma` by `scripts/postgres-schema.mjs`) and its own migrations (#241) |
| `prisma/schema.prisma` | Prisma + SQLite schema: `Node`, `ServerConfig`, `Deployment`, `DeploymentEvent`, `ServerDatabase`, `ServerBackup`, `ServerSchedule`, `ServerSubuser`, `PortAllocation` (#233), `NodeSample`/`ServerSample` (resource history; a node sample carries its GPUs summed up), `RememberedDevice` (a browser that may skip the 2FA code a while; digest only), `User.disabledAt` (locked out by an administrator — every way in checks it), `PlatformRole` (every platform role, built-ins seeded by their migration; `User.platformRole` names one by slug), `PlatformRoleDefault` (the one row naming the role new accounts get, seeded `user`; its foreign key refuses deleting that role), `ServerGroup` + `ServerConfig.groupId`/`serviceName`/`startAfter`/`runOptions` and `Deployment.health` (container groups; unique service name per group; the group's shared variables; `GroupBackup` — one `ServerBackup` per member linked by `groupBackupId`, which member retention skips — and `GroupSchedule`), `ProxyRoute` (a domain on one entry port with a `protocol` — `http`, `https`, `minecraft`, `tcp`, `udp`; unique by domain, port and protocol, the rest of the port rules in `routeConflict`), `Credential` (a login the panel holds — a private registry today; `kinds` is a set so one token may later serve Git too; the secret sealed by `secretBox.ts`, with who added/changed it and when it was last tested and used; `ServerConfig.registryCredentialId` names the login a server pulls with — no foreign key, cleared with the login in one transaction by `deleteCredential`). `prisma/migrations` is the schema source of truth |
| `src/types.ts` | Domain records + the `Repository` interface (decouples logic from the DB) |
| `src/repository.ts` | `InMemoryRepository` — backs unit tests and a DB-less local mode |
| `src/db.ts` | `getPrisma()` + `PrismaRepository` (SQLite-backed `Repository`) + `useWriteAheadLog` (SQLite WAL at start; no-op on PostgreSQL) |
| `src/nodeRegistry.ts` | Consumes `monitoring.heartbeat.node.#`, records each beat in `LiveNodes` and upserts the node only when `shouldPersist` says so (liveness/resources only — never clobbers a registered name/location), derives health (3s/10s) |
| `src/nodeRouting.ts` | `commandKeyFor` (a command goes to its node's own key when that agent's heartbeat says it listens there; waits up to 3 s for a first beat after a restart) and `believable` (a report counts only from the node the server lives on), #604 |
| `src/liveNodes.ts` | Node heartbeats in memory: `LiveNodes`, pure `shouldPersist` (first sight, agentUrl/connection/capacity change, else every `PERSIST_EVERY_MS` = 60 s) and `withLiveNodes(repo, live)`, the repository wrapper that overlays live beats on `listNodes`/`registerNode` and forgets a deleted node |
| `src/nodeGpus.ts` | A node's GPUs from its heartbeat, pure: `checkedGpus` (never trusted — at most 16 cards, plain-text names ≤ 128 characters, figures finite and in range, unknown fields dropped; an empty list means none) and `gpuSummary` (the cards as one history line: average utilisation, memory added up). The list lives in `LiveNodes` only, never in the `nodes` row; `GET /nodes` shows it to members too |
| `src/nodeView.ts` | What a node answer shows to whom: `nodeSightOf` (`nodes.view` / `nodes.stats` / `nodes.network`, the last two only with the first; a token needs the `admin` scope), `memberNodeView` (everyone) and `nodeViewFor`, which adds where the node is (address, agent URL, connection, link, proxy fields) with `nodes.network`. Both are **allowlists** — a new node field stays hidden from everyone until it is added to one. `GET /nodes` and the node write routes answer through it |
| `src/resourceHistory.ts` | Resource history, pure: `NodeMinuteAverager` (heartbeats → one row per node per minute), `serverSampleRows` (a `stats.servers` event, **checked**: only servers placed on the reporting node, finite non-negative figures, a real minute), `parseRange` (`1h`/`3h`/`24h`/`7d`, anything else refused) and `nodeHistory`/`serverHistory` (and `groupHistory`: members' series added up per bucket, a gap where none reported — `GET /groups/:id/history`), which group samples into buckets (1/1/5/30 minutes) so a 7-day chart is ~300 points. `HISTORY_RETENTION_MS` = 7 days |
| `src/historyRecorder.ts` | Resource history, the writing side: averages node beats in memory and writes them once a minute in one batch (only for nodes still registered), stores each `stats.servers` summary, sweeps samples past the retention (hourly, from `index.ts`). `GET /nodes/:id/history` (`nodes.stats`) and `GET /deployments/:id/history` (`server.stats`) live in `api.ts`. Samples have no foreign keys; deleting a node or server deletes its rows |
| `src/nodeSelection.ts` | Pure least-loaded `selectNode` (healthy nodes, ranked by CPU+RAM load) |
| `src/agentUrl.ts` | Pure `resolveAgentUrl`/`normalizeAgentUrl` — which node's agent to call, falling back to `NODE_AGENT_URL` for single-node (#171). An outbound node resolves to its link URL (#416) |
| `src/agentToken.ts` | A token per node for calls to its agent (#582, [docs/security.md](docs/security.md#an-agent-token-per-node-582)): `mintAgentToken` (`nxa_`, 256 bits), `agentTokenAad` (sealed per node id with `SECRETS_KEY`), `AgentTokens` (open tokens in memory; `null` = has one that does not open → calls fail, never the shared token), `agentTokenFor` (link host or agent-URL origin → the node's token, else the shared one; an origin two nodes share is refused when one has a token), `loadAgentTokens` (at start; rewraps after a key rotation), `configureAgentTokens`/`currentAgentToken` — what `agentFetch` and the terminal send. Routes `POST`/`DELETE /nodes/:id/agent-token` in `api.ts`; `agentToken: bool` in the node view (`nodes.network`) |
| `src/agentCa.ts` | The CA of one node's agent (#608, [docs/security.md](docs/security.md#a-ca-per-node-608)): `parseAgentCa` (one valid CA certificate, never a key), `AgentCas` (by node id, one undici pool per CA set), `currentAgentCa` (found from the URL, like the token; `https` only), `fetchWithCa`. Used by `agentFetch` and the terminal; tested against a real https server |
| `src/agentLink.ts` | The orchestrator's half of the agent link (#416): `linkBaseUrl` (`http://<hex id>.agent-link.invalid` — a name only the link understands, so call sites stay unchanged), link tokens (`mintLinkToken`, digest only, `authorizeLink` per node id, constant-time), `LinkRegistry` (one link per node; `agentLinks` is the process's), `linkFetch` (undici `Agent` whose `connect` opens a stream; 502 `node has no agent link` without one) and `linkConnection` for the terminal's `ws` |
| `src/proxyRoutes.ts` | The reverse proxy, control-plane side, **cluster-wide** (servers move; DNS points at the entry nodes and stays). Pure `parseDomain` (lower-case ASCII, no wildcard or address), `parseLanRanges`, `parseProxyAddress`, `parseRouteInput` (LAN only by default, UDP never; `tcp+udp` = two routes; no `entryPort` = :80 HTTP and :443 HTTPS, for older clients; `parseEntry` — 80/443/25565 fixed HTTP/HTTPS/Minecraft, any other port says its protocol), `entryPortsOf`/`extraEntryPorts` (the ports besides 80/443/25565 the routes use, per kind — what every entry node opens; at most 20), `routeConflict` (one kind per port and transport; a domain once per web or Minecraft port; a TCP/UDP port to one server), `publishedHostPort` (where an entry node reaches a TCP/UDP server on another node), `entryPortBusy` (a port no route used yet must be free on every entry node — its own proxy ports, servers' ports, other programs'; the node's port range does not apply), `planCluster` (every proxy's state, and per route and per server which entry nodes answer and why not — proxy off, behind NAT, no address, forwarding port not reported, a TCP/UDP server on another node publishing no host port; no Minecraft on a node where a server publishes the router's port), `gamePortProblem` (HTTP/HTTPS to a game's own port is refused, and said of older ones), `nodeAddress` (typed override → IP in the agent URL → the agent's detected `hostAddress`, never stored); `createProxySync().syncCluster` hands every node with a proxy its picture, internal nodes before entry nodes, one sync at a time (never throws: a node that cannot be told is an outcome), learning each node's forwarding port and address from its agent's `GET /proxy` (`forget` on agent restart; `refresh` asks again, every 5 minutes); `createProxyRouter` — `/nodes/:id/proxy` (role, address override, LAN ranges; `effectiveAddress` in answers; becoming an entry node checks the ports the domains use are free there), `/deployments/:id/routes` (with `elsewhere`: the ports other servers hold on its domains, and every TCP/UDP port), **administrators only, community only**, mounted after the deployment router so its guard answers first. `index.ts` syncs the cluster on change, inventory, a routed server's start and every 5 minutes |
| `src/envVars.ts` | A server's environment, pure: `parseEnv` (≤ 200 variables; names letters/digits/`_`/`.`; text values, no NUL, ≤ 32 KB), `parseSecretKeys`, `startingSecretKeys` (generated and database passwords start masked), `appLockedKeys` + `lockedKeyProblem` (a catalogue app's generated secrets and database variables cannot be changed or removed), `envFor` and `envChangeSummary` (the activity line, names only). **Values only with `server.edit`** — `withEnvFor` in `api.ts` shapes every detail answer; a new route returning a server's detail must go through it |
| `src/dbProvision.ts` | Pure managed-DB helpers: `isDatabaseEngine` guard, `generateDatabaseCredentials` (safe name/user/password; the number follows the server's highest, never a count — a reused name replaced the existing database) and `canExposeDatabases` (platform administrators, #490) |
| `src/minecraftVersions.ts` | Which Minecraft versions the panel offers (#311). Asks Mojang's manifest, caches 6h, **falls back to a baked list offline** — a community install is somebody's own machine and may have no route out. Releases only (the manifest is mostly snapshots) and in Mojang's order, since `1.9`/`1.10` do not sort as text. The list is a **suggestion, never a gate**: `eggs.ts` validates a version by shape, so a cold cache cannot refuse a version the image would install |
| `src/catalogue.ts` | The app catalogue for the New Deployment wizard: websites (`static-site` nginx, `php-site` webdevops/php-nginx with the common extensions), popular apps, databases on their own port, database admin tools. **To add an app, add an entry to `APPS`**; `hidden: true` takes one out of the picker without breaking servers made from it. `webRoot` (`{ path, uid?, gid? }`, on `static-site`, `php-site`, `nginx`, `apache` — never WordPress) is where uploaded site files go; `uploadOwnerFor(type, dir)` gives the owner of an upload there (php-site: webdevops' `application`, 1000:1000), root elsewhere. `buildAppDeployment` (pure): image from a validated tag, `{ auto: <port> }` unless a host port is named, generated secrets, the app's database variables (`{host}`… templates, per engine). Served by `GET /apps`; created with `appId` on `POST /deployments` |
| `src/imageVersions.ts` | Which versions of an image to offer: Docker Hub's tags (only Hub's own `next` pages followed) ∩ endoflife.date's supported lines, newest first, marked `active`/`security`/`unknown`; `defaultVersion` is the newest in active support. Cached 12 h, baked fallback (10 min) offline, one question per entry in flight. A **suggestion**, never a gate — as `minecraftVersions.ts` |
| `src/imageSearch.ts` | Docker Hub search for the wizard when the catalogue has nothing (#498): `searchDockerHub` (the catalogue search Docker Hub's site uses, the documented v2 search if that changes) and `dockerHubTags`, pure `parseSearchQuery`/`parseHubRepo` (refused before Docker Hub is asked) and the parsers. Each image carries its `source` — `official`/`verified`/`open-source`/`community`; an official image is only ever `library/`. **Community images are hidden unless asked** (`GET /images/search?community=true`). Cached and bounded (200 keys); `reachable: false` offline, never an empty "nothing matched" |
| `src/eggs.ts` | Egg catalogue (#231) — the recipes a server is created from (image, ports, dataPath, typed variables with defaults/validation) + `buildEggDeployment`. **Pure.** A variable may declare `showWhen` (#311) so it is neither asked for nor sent when it does not apply — `NEOFORGE_VERSION` means nothing to a Paper server, and it is one character from `FORGE_VERSION`, which installs the wrong loader. Lives here, not in the browser: the recipe validates server-side, so a caller that skips the form cannot skip `EULA=TRUE` or inject arbitrary container env. Replaced `dashboard/src/gameSpec.ts`. Eleven eggs: Minecraft Java + Bedrock, Palworld, Valheim, Rust, CS2 (#315), Terraria, Factorio, Satisfactory, Project Zomboid, Enshrouded (#384) — Bedrock keeps its **own** version list, since Java's numbering would be a plausible wrong answer. A string variable may declare `minLength`/`maxLength`/`pattern` (+ `patternHint`), matched against the whole value; every string refuses control characters, because images write values straight into config files (#384). `generate: 'password'` (#388) fills a blank answer with a random secret instead of a default — no egg ships a fixed password; the generator is injectable for tests |
| `src/errorBoundary.ts` | The crash guard (#294): `catchAsync` (routes a rejected async handler into Express's error pipeline — Express 4 does not await handlers), `errorHandler` (500, logs the cause, never returns it) and `installProcessGuards`. One failing `DELETE` used to end the **process**, taking every server's control plane with it. Wrapping is applied per router in `index.ts`, not per route — a rule 60 handlers must remember is a rule that gets forgotten once, in the route that matters |
| `src/containerName.ts` | Pure `containerNameFor` (#286) — display name + deployment id → a Docker-valid container name. The display name used to be passed through verbatim, so a space meant Docker refused the create and the panel showed a crash with no container. Deterministic (a restart reuses the name) **and** id-suffixed, because `start` force-removes whatever holds the name — two servers called the same thing used to delete each other |
| `src/capacity.ts` | Pure node capacity (#275): total vs **committed** vs used, and what is left to hand out. Committed is the sum of the caps given to servers there that hold capacity now (`holdsCapacity`: running, pending, crashed with a restart policy); **reserved** adds stopped/failed ones (shown, not counted). The form used to answer "how much can I give away" with live usage, which is wrong twice (idle servers still hold their cap; page cache makes an empty node look full) |
| `src/memory.ts` | Pure memory budgeting (#271, #308): `parseMemoryMb`, `containerMemoryMb`, `jvmOverheadMb`, `heapBudgetProblem`, `largestHeapForCap`, **`derivedHeapMb`**. The container cap and the JVM heap were two settings for the same RAM — the kernel enforces the cap and the JVM *commits* the heap, so a heap that does not fit is a container killed mid-save. Since #308 the heap is **derived** from the cap on every write unless the request names one, so there is one number to set; the collision was in the defaults too (50% of 4 GB vs a fixed `2G`). Mirrored by `dashboard/src/memory.ts` |
| `src/startCommand.ts` | The one builder for `server.start` (#324): `startCommandFor` (also carries the server's `run` options and its `group` — network id and service name — when it has them; the group's shared variables, `groupEnv` from `getDeploymentConfig`, under the server's own) (+ `dataMountFor`, `persistPathsFor`, `parsePersistPaths`). Creation, start and reconciliation all use it — reconciliation's hand-written copy had dropped an imported server's mount. **Never build a start payload by hand** |
| `src/imageUpdate.ts` | `requestImageUpdate` (#239) — the one path for the update button and the `update` schedule action: emits `server.update` (recreate only when running) on the node the server is on |
| `src/playerQuery.ts` | Players and server status (#382), the orchestrator's half: `queryTargetFor` (the egg's `query` container port → the host port this server publishes it on), `fromAgentAnswer` (checked, never trusted), `createQueryCache` (10 s per server, one question in flight). `GET /deployments/:id/query` answers `online`/`offline`/`stopped`/`unsupported`/`unknown` — **only `online` carries a player count** |
| `src/retention.ts` | Pure backup retention (#232): `expiredBackups` (keepLast / keepDays are both limits; the newest backup is never expired) + `parseRetention` + `withPlanCeiling` (a plan's backups-per-server ceiling tightens `keepLast`, never loosens it, #297) |
| `src/backups.ts` | `takeBackup` / `enforceRetention` / `sweepRetention` (#232) — the one path for the Backups tab, the `backup` schedule action and the hourly sweep. Defaults the snapshot to the server's own data directory, not `/data` |
| `src/groups.ts` | Container groups, pure: `parseGroupName`, `parseServiceName` (a DNS label: the member's hostname in its group), `parseStartAfter` (`"db"` = once it runs, `{ service, condition: 'healthy' }` = once its healthcheck says so), `startOrder` (topological, members that wait for nothing by name; a name no member has is no wait; a cycle is named), `startAfterProblem` (itself, unknown names, health without a healthcheck, cycles), `readinessFor`/`isReady` (a step waits for healthy only where a later member asks), `groupStatus` (`empty`/`running`/`partial`/`stopped`) |
| `src/groupRun.ts` | A group's start/stop/restart (`createGroupRunner`): `plan` checks and hands back the run (like `planMigration`), which goes member by member through the member's **own** `controls.start`/`stop` from `api.ts` (credit, ports, home node checked as ever), waits for running/healthy (default 120 s per step; a stop gets the member's stop timeout + 30 s), and **ends the sequence** on a failure or timeout — what started keeps running, `run` says where and why, that member's trail says `group-stopped`. Stop in reverse; restart = stop then start; `restore` (a group backup) = start what is not running, restore each part in reverse order through the injected `restore`, then restart. One run per group per process (`runs`, as migrate's lock); members' own controls are never locked and nothing cascades |
| `src/groupBackups.ts` | Backups of a whole group: `takeGroupBackup` (each member through `takeBackup` with its `groupBackupId`; one failing marks the group backup `failed` with a note, the parts taken stay), `GROUP_BACKUPS_KEPT` (5 — `expireGroupBackups` after each, never one still running), `deleteGroupBackup` (files, then rows), `groupBackupView`. A part is exempt from the member's own retention (`enforceRetention` skips it) |
| `src/groupRoutes.ts` | `/groups` (`createGroupRouter`, mounted from `api.ts` with its `controls` and `deleteServer`): list/create (`servers.create`)/rename, members join (existing server: same owner, same node, joins the network live through the agent's `/groups` routes — `GroupNetwork`, injectable), change their service name and start order, leave, shared variables (`PUT /groups/:id/env`, values only with `server.edit` on every member), backups (`/groups/:id/backups`, `groupBackups.ts`; restore as a run), schedules (`/groups/:id/schedules`; `createGroupScheduleAction` is what the scheduler and *Run now* call — handed to `index.ts` through `onGroupScheduleAction`), start/stop/restart, delete with the servers (each by the member's own delete) or ungroup. **No group permissions**: `mayOnGroup` asks `resolveAccess` for the permission on every member; seeing needs `server.view` on every member, else 404 |
| `src/migrate.ts` | `planMigration` (#234): validates synchronously, returns the work to run in the background; copy volumes → copy backups → switch node → clean source. A failure before the switch removes only what it created. `isMigrating` is the lock start/update/delete check |
| `src/portPool.ts` | Pure host-port planning (#233): `planPorts` (`auto` from the node's range, explicit ports held to it, conflicts named, 400 vs 409) + `parsePortRange`, `rangeOf`, `PortConflictError` |
| `src/portAllocation.ts` | The repository side of host ports: `takenPorts`, `checkPorts`, `allocatePorts` (plan + write; the unique (node, port) index is the real guard), `backfillPortAllocations` (servers from before #233, once at start) |
| `src/notify.ts` | Notifications, pure (#236): events, `webhookBody` (json/discord/slack), `signBody` (HMAC), `nextAttemptDelayMs`, `isPrivateAddress`, `parseChannelInput` (email only to your own address; node events admin-only; `credit.low` hosted-only, via `eventsFor`, #379), `nodeTransitions` |
| `src/notifier.ts` | `createNotifier` — recipients (owner, shares, team; admins for node events), durable delivery rows, atomic claim, retry/give-up; `defaultTransports` (node http with `guardedLookup`, which refuses private addresses **at connect time**, and nodemailer) |
| `src/notificationRoutes.ts` | `/me/notifications` CRUD + test + deliveries. A webhook secret is returned once |
| `src/cron.ts` | Pure 5-field cron matcher (`cronMatches(expr, date, timeZone)`, `isValidCron`, `wallClock`, `isValidTimeZone`) — matched on the **wall clock of the schedule's IANA zone** (UTC default) |
| `src/scheduler.ts` | Schedule runner: pure `selectDue`/`tickSchedules` (and `tickGroupSchedules`, through the optional `group` action) + `startScheduler` (1-min poll); actions injected. "Already ran" is compared on the zone's wall-clock minute, so a time that happens twice when DST ends runs once |
| `src/users.ts` | Account domain: bcrypt hashing, email normalisation, password rules, edition-derived signup policy, and `createUserService` (register / authenticate / change password / first-run bootstrap) (#174) |
| `src/auth.ts` | `AuthProvider` seam (`createLocalAuthProvider`; FinVault JWT swaps in at #17) + `signToken`/`verifyToken` → `Principal`, `requireAuth`, `principalOf`, `requirePlatformPermission(p)`, and the auth/account/admin routers. **No anonymous fallback** — no token means 401. `createRequireAuth(repo)` additionally checks the session the token names still exists (#227) via `checkSessionToken` — the one check every way in uses, the terminal handshake included — which is what makes signing out actually sign you out, and accepts an `nxi_` API token as the same account (#228) — `requireTokenScope` (mounted once in index.ts) then holds it to its scopes. A token cannot mint tokens. `PUT /me/group-order` (`parseGroupOrder`) keeps the Servers page's box order on the account; `GET /me` returns it |
| `src/passwordReset.ts` | Self-service reset by email (#344): mint/hash (the secret is only stored as a digest), `parsePanelUrl`, and the public `POST /auth/password-reset` (+ `/confirm`) router. On only with `SMTP_URL` **and** `PANEL_URL` — the link is never built from the Host header. Same `202` for every address, mail sent after the response; the password is checked *before* the link is spent |
| `src/emailVerification.ts` | Confirming an account's address (#367): mailed single-use link (the reset's token and `PANEL_URL` rules), a public confirm route, an authenticated resend, and pure `topUpProblem`. **Gates a hosted top-up only where the installation can send mail** — otherwise nothing waits on it. Accounts an administrator makes start confirmed |
| `src/totp.ts` | Pure TOTP + recovery codes (#229): RFC 6238 in ~40 lines over Node's HMAC, checked against the RFC's own vectors — a dependency for that much code is a dependency to keep current in an auth path. `REQUIRE_TOTP=true` makes it mandatory, but never by refusing a login: an un-enrolled account signs in and finds only enrolment open, because refusing would lock out the one administrator the moment the flag flips |
| `src/rememberDevice.ts` | "Remember this device" for 2FA, pure: `rememberDeviceDays` (`TOTP_REMEMBER_DAYS`, 0–7, unset 7, **never above 7**) + `rememberDaysProblem` (System page), `generateDeviceSecret`/`hashDeviceSecret` (256 bits, digest only), `deviceIsCurrent` (own expiry **and** the current limit from when it was ticked; never renewed), `deviceLabel` (browser + system from the user agent, a label only), the `nxi_device` cookie (`deviceCookie`: httpOnly, SameSite=Strict, `Path=/`, `Secure` over HTTPS; `readCookie`). `auth.ts` uses it at login (skips the **code only**; a recovery code forgets every device) and in `/me/devices`. **Anything new that means "someone else may be in this account" calls `deleteRememberedDevicesForUser`**, as password change/reset, 2FA off and "sign out everywhere" do |
| `src/apiTokens.ts` | Pure API-token core (#228): mint/hash (`nxi_` prefix, SHA-256 — the secret is 256 random bits, so bcrypt would only rate-limit us) + scopes. **Scope is by HTTP method, not a path table** — a path table falls behind and silently unscopes the next new route, for token callers only. `admin` is separate from the account's platform role |
| `src/secretBox.ts` | Secrets the panel must give back later (a registry password, later a Git token), pure: `SecretBox` (AES-256-GCM; `[format u8][key fingerprint 4][iv 12][tag 16][ciphertext]`, associated data = which record and kind, `needsRewrap` for a rotation), `parseSecretsKey` (64 hex or base64 of 32 bytes — a passphrase is refused), `secretsKeyState`/`secretsKeyProblem` (`SECRETS_KEY` + `SECRETS_KEY_PREVIOUS`). **No valid key means the feature is off**, never a made-up key. Nothing returns a sealed value's plaintext over HTTP |
| `src/credentials.ts` | Stored logins, pure: `normalizeRegistryHost` (no scheme/path, lower case; **every Docker Hub name is `docker.io`**), `parseCredentialInput` (only kind `registry` accepted for now; `git`/`dns` reserved), `credentialAad` (row id + kinds), `publicCredential` — **the one shape a login leaves the orchestrator in; never the secret** — `pickableCredential` (label + host, for `registries.use`), `registryHostOf`/`registryRepoOf` (Docker's naming rule) and `credentialFits` (a login fits an image on its own host) |
| `src/registryAuth.ts` | A registry asked with a login, from the orchestrator: `testRegistryLogin` (Registry v2 handshake — `GET /v2/`, then a Bearer realm's token or Basic; `unauthorized` is a clear no, `unreachable` "could not tell"; credentials over HTTPS only, the realm too), `registryTags` (an image's tags with a login, `latest` first), `parseAuthChallenge`, `registryBaseUrl` (Docker Hub → `registry-1.docker.io`). LAN addresses allowed — adding a login is admin-only |
| `src/registryPull.ts` | `ensureImageOnNode` / `createEnsureImage` — a server's image pulled **with its registry login** before a start: opens the login, agent `POST /images/pull` (202 + polling `GET /images/pull/:id`), `RegistryPullError` with a reason to show, `OLD_AGENT` on a 404. Used by create and start (`api.ts`), `requestImageUpdate` (then `server.update` with `prePulled: true`), the reconciler's restart and a move's target. **A login never goes into a broker command** — a new path that starts a server with a login must go through this |
| `src/registryRoutes.ts` | `/registries` (community only, mounted from `index.ts`): list (`registries.manage` whole, `registries.use` label + host), add/change (tested first; a refusal is not saved, unreachable is saved with a warning), test, remove (servers using it keep running, detached, with an activity line; the managers' list names them), `GET /registries/:id/tags?image=` (`registries.use`). `openCredentialSecret` (null when this key cannot open it) and `rewrapCredentials` (at start, after a `SECRETS_KEY_PREVIOUS` rotation). 503 without `SECRETS_KEY` |
| `src/loginLimiter.ts` | Pure per-IP **and** per-account login throttle (#225). The gateway's limiter is bypassed by the dashboard's nginx, so credential checks were unlimited. A lockout answers the same 401 as a wrong password — anything else confirms the account exists |
| `src/platform.ts` | **Pure** platform authorization: `PlatformPermission` (servers, nodes, proxy, accounts, roles, system, ports, databases, notifications, billing, registries), the built-in roles (`BUILT_IN_ROLES`, `PLATFORM_ROLE_PERMISSIONS` = how they start; owner/admin `isLockedRole`), `PERMISSION_INFO` (group, label, and `requires` for one that only adds to another — `withRequirements`/`missingRequirements`), and the **role table** (`roleTable(rows)` — owner/admin always hold everything, an unknown stored permission is dropped, and so is one whose `requires` is missing; it carries `defaultRole`, the role new accounts get — never owner or admin, `user` when none is stored). `canOnPlatform(role, p, table?)`, `platformPermissionsOf`, `holdsPlatformPermission` (the role holds it **and** an API token has the `admin` scope where `needsAdminScope`) take a table and default to the process's (`activeRoleTable`/`setActiveRoleTable`), so the rules stay pure. `loadRoleTable(repo)` reads the stored roles into it — `index.ts` at start and once a minute, the role routes after every change; of two overlapping reads the newest wins, a failed one changes nothing. **Code asks for a permission, never a role name** — a new admin-only thing gets a permission here and `requirePlatformPermission(p)` on its route; an unknown role holds nothing. Plus **rank**: `accountActionProblem` (owners touched only by themselves — step down, never the last; admins only by an owner; only an owner promotes to admin/owner; nobody disables or deletes themselves; custom roles rank below admin; the **subset rule** `holdsEveryPermissionOf` — you give a role, or touch an account that has one, only when you hold all its permissions), `createAccountProblem`, and `accountAllowances`, which `GET /users` answers per row so the Accounts page keeps no copy |
| `src/platformRoles.ts` | Custom platform roles, **pure**: `roleNameProblem` (1–32 characters, plain text, unique whatever the case), `slugFor` (from the name, never taken or built in; fixed once made), `parsePermissions`, `roleChangeProblem` (owner/admin locked; a permission without the one it adds to is `400`; only permissions you hold, to a role whose permissions you all hold; `forbiddenPermissions` — on hosted the default role never gets `accounts.*`, `roles.manage`, `billing.admin`), `defaultRoleProblem` (who may make a role the one new accounts get: never owner/admin, the subset rule, on hosted none holding those permissions), `roleDeleteProblem` (built-ins never, nor the default role; the replacement exists, is below admin and covered by you), `MAX_CUSTOM_ROLES` (50) |
| `src/roleRoutes.ts` | `createRoleRouter` — `GET /roles` (`accounts.view` or `roles.manage`: every role with its account count, `editable`/`deletable` for the caller, `forbidden`, `isDefault`/`canMakeDefault`, and `defaultRole`, plus every permission with its group and label from `PERMISSION_INFO` in `platform.ts`, so the panel keeps no copy), `POST`/`PATCH`/`DELETE /roles/:slug` and `PUT /roles/default` (`roles.manage`). Refuses taking `servers.create` from a role whose accounts own servers; taking `notify.privateWebhooks` restricts their webhooks; a delete moves the accounts to the replacement (the default role when none is named). **Reads the role table again after every change** (`loadRoleTable`). Every role write runs **one at a time** (`oneRoleWriteAtATime`, in-process) and re-reads the table before its checks — two overlapping writes could each pass against the table before the other's write |
| `src/access.ts` | **Pure** authorization core: `Role`/`Permission`, `ROLE_PERMISSIONS`, `can`, `resolveRole`, `strongestRole` — plus the team half (#224): `TeamRelation`/`TeamPermission`, `canOnTeam`, `resolveTeamRelation`. A team has no role ladder; the role on a membership is a *server* role. No Express, no DB — the whole matrix is unit-tested (#175) |
| `src/accessGuard.ts` | `accessGuard(repo)` (mounted once on `/deployments/:id`; **404 for no access**, never 403) + `requirePermission(p)` per route + `accessOf(req)` + `resolveAccess(repo, principal, id)` — the guard's own resolver, for routes that address several servers (#238); and the same shape for teams (#224): `teamGuard(repo)` on `/teams/:id`, `requireTeamPermission(p)`, `requireTeamPermissionOrSelf(p, subject)` (leaving is not managing), `teamAccessOf(req)`, `teamAccessFor(repo, id, userId)` for when a team is named in a body |
| `src/teams.ts` | Teams (#177): `createTeamRouter` (`/teams`, membership, rename, the list's counts and each team's servers) + `createServerTeamRouter` (`PATCH /deployments/:id/team`). `parseTeamName` is the one rule for a team name (1–64 characters, no control/bidi characters). Deleting a team **detaches** its servers, never deletes them. Routes declare a team permission and sit behind `teamGuard` — no handler resolves membership by hand (#224) |
| `src/deploymentQuery.ts` | Pure search/filter/paging for the server list (#237): `parseFilter` (`grouped=false` leaves out container-group members), `parsePage` (limit always applied, capped at 200), `pageOf` (total order on createdAt **then id**, or paging shows one row twice and hides another). `GET /deployments` answers `{ items, total, limit, offset }` — a page with no count cannot say there is more, and silent truncation is worse than the unbounded list it replaced |
| `src/entitlements.ts` | Hosted plan entitlements (#297): pure `usageFor` (memory in MB on each server's own node), `ramProblem`/`ramChangeProblem` + `fetchEntitlements` (fail-open, logged). Measured against the **owner's** plan, whoever edits; the platform role buys no exemption. Under a memory ceiling an uncapped server is refused — it could take the whole node. Lowering is always allowed, so an account over its plan has a way back |
| `src/transfer.ts` | Pure `planTransfer` (#230) — who owns the server next, what the outgoing owner keeps, and the audit line. Ownership was fixed at creation, so an owner who left orphaned their servers: only `owner` may delete one or manage its access. Owner-level permission, because an admin who could transfer could hand the server to themselves; the repository applies the plan in **one transaction**, since an owner who moved without the retained share landing is access silently lost |
| `src/config.ts` | `createConfigRouter` — public `GET /config` → `{ edition, passwordResetByEmail, sftpPort, version, … }` (mounted before auth); hosted + configured only, `finvault: { url, payee }` from `finvaultFromEnv` (#435, #436); `features` adds `fleet-install` with `FLEET_RUNNER_URL` (#522); `panelUrl` = parsed `PANEL_URL` or null (for NexusFleet on the control plane) |
| `src/systemReport.ts` | The System page's data (#447): pure `featureChecklist` (each optional feature on/off/warning and the **names** of its variables — never a value; warns on `JWT_SECRET` unset, the default internal token, plaintext FinVault events, test tools on, `SECRETS_KEY` missing or mid-rotation), `versionProblem` (reachable parts on different releases), `probeHealth` (a dead part is a row, 2 s limit), `privateNetworkCounts`/`networkFeature` (a node's group, database and proxy networks; warns from 20, before Docker's ~30 default pools run out) and admin-only `GET /admin/system`. **A new optional feature gets a row here**, or the next "it is not there" is invisible again |
| `src/sftp.ts` | SFTP, the protocol half (#235): `createSftpServer` over an injected `SftpFiles`, plus pure `parseSftpUsername` (`<email>.<server>`, split on the **last** dot), `resolveSftpPath`, `openIntent`, `WriteBuffer`. Password auth only; no shell/exec. A write that fails part way poisons its handle, so the close does **not** upload the fragment over the old file. ssh2 is CommonJS — import it whole, named imports fail under Node's ESM loader (tests do not catch that) |
| `src/sftpBackend.ts` | SFTP, the account/agent half: `createSftpAuthenticator` (password or `nxi_` token; a 2FA account must use a token; `file.read` to log in; shares the panel's login limiter) and `createAgentSftpFiles` — access, role and container **re-resolved on every operation**, so a revoked share ends an open session. `loadOrCreateHostKey` (ed25519, `0600`, on the data volume) |
| `src/api.ts` | Express deployment API: create/list/get deployments, stop/start/restart/**delete**, node health; enforces plan quotas via the Billing Bridge (hosted). Control actions live in one `controls` table shared by the single routes, `POST /deployments/bulk` (#238) and a container group's run (`groupRun.ts`); delete is one `deleteServer`, shared with a group's delete. `POST /deployments/bulk` is mounted **before** the per-server guard — anything under `/deployments/<word>` that is not an id must be, or the guard claims it as a server id and answers 404 |
| `src/reconcile.ts` | Pure `reconcileNode` (records vs what a node actually runs) + the `infra.node.inventory` handler (#244). The outbox (#167) protects reports from a *broker* outage; nothing protected them from the agent process dying, after which a stopped server kept showing green — and nobody investigates a green light |
| `src/lifecycle.ts` | Consumes `infra.server.started/stopped/crashed`, updates deployment status + audit; and `infra.server.health` — the healthcheck's word on the server's **current** container (cleared by every start, stop and crash; `unhealthy` and recovering from it go in the trail) |
| `src/credit.ts` | Prepaid, enforced where servers start (#365): pure `creditProblem` + `fetchStanding` (fail-open, logged). Create and start answer `402` when the **owner** has nothing left; stopping is never blocked. `creditLowSummary` words the `credit.low` notification (#379) |
| `src/suspend.ts` | `createSuspendHandler` — consumes `billing.server.suspend` (hosted), stops each named running deployment, records `suspendedAt`/`suspendedReason` on it (#380 — cleared by a start that passes the credit check, or a started report) + audits it |
| `src/bridge.ts` | `bridgeFetch` — the one way to call the Billing Bridge: base URL + the internal token (#372) |
| `src/fleetRunner.ts` | The client of NexusFleet's runner (#522; contract in NexusFleet's `docs/panel-integration.md`): `fleetRunnerUrl` (`FLEET_RUNNER_URL`, http(s) only, unset = off), `createFleetRunner` → `sshKey`/`startJob`/`getJob` with `Authorization: Bearer <INTERNAL_API_TOKEN>` and a 10 s limit, `FleetRunnerError` (`status` null = unreachable; a 400 carries the runner's `problems`), `isFinished` |
| `src/fleetInstall.ts` | Installing a node through NexusFleet (#522), platform administrators: `GET /nodes/install/ssh-key` (no-store), `POST /nodes/install` (pure `parseInstallInput`; optional `password`/`sudoPassword` of a fresh machine, as typed, problems name the field never the value; mints the caller a `write admin` token for `INSTALL_TOKEN_TTL_MS` = 20 min, hands it to the runner only, refuses an API-token caller), `GET /nodes/install/:jobId` (revokes the job's token once `succeeded`/`failed` or forgotten), `POST /nodes/install/batch` (up to `MAX_INSTALL_BATCH` = 10 machines, one job each, `parseInstallBatch`; #579). A job's token lives `installTokenTtlMs(ahead)` — 20 min + 15 (`RUNNER_JOB_LIMIT_MS`) per job still followed ahead of it, since the runner runs one at a time. Job → token in memory; expired entries swept. Every route `404` without a runner. Mounted **after** the API router so a node called `install` keeps its routes |
| `src/billingPlans.ts` | Plans and the provider's view (#369, hosted only): `/billing/plans` + `PUT /billing/plan` for an account about itself, `/billing/admin/…` for platform administrators (catalogue, every account, manual credit). Pure `planFitProblem` — a switch is refused when the account holds more than the plan allows. Who adjusted credit comes from the session, never the body |
| `src/billingProxy.ts` | `createBillingProxyRouter` — authenticated `/billing/*` proxy → Billing Bridge, injecting the JWT user id (dashboard never sends a user id). On a top-up, `payerChoice` decides who FinVault asks: the account's own email (#351), a typed FinVault address, or nobody — QR only (#445). No user, no answer: 401 |
| `src/monitoring.ts` | `createMonitoringRouter` — `GET /monitoring` proxies the Control Room's `/status` to the dashboard (`reachable:false` if it's down) |
| `src/wsProxy.ts` | Pure `pipeSockets` + `toWsUrl` — the terminal WS proxy plumbing; `index.ts` asks `authorizeTerminal`, then pipes the client WS ↔ the Node Agent's `/terminal` WS (#71) |
| `src/terminalAuth.ts` | `authorizeTerminal` — the terminal handshake's whole check: JWT with a **live session** (`checkSessionToken`), second factor where required, console access on this server. Returns the deployment + container or null |
| `src/index.ts` | Entry: PrismaRepository + consumers on `nexusinfra.orchestrator`, mounts API, starts the schedule runner (restart/backup actions), HTTP `/health` (`:9200`) |
| `src/*.test.ts` | Unit tests with the in-memory repo + captured publisher (no Docker/broker/DB needed) |
| `Dockerfile` | Multi-stage build with two targets (#192): `migrate` (the Prisma CLI; applies the migrations and exits, published as `orchestrator-migrate`) and the default runtime, which copies a **pruned** tree without the CLI and refuses to start on an unmigrated database (`assertDatabaseMigrated` in `src/db.ts`) |

### services/billing-bridge (usage billing — hosted edition only)
| Path | Contents |
|---|---|
| `src/pricing.ts` | Pure pricing: `BillingPlan` (incl. the #297 entitlements `maxRamMb`/`maxBackupsPerServer`, null = no ceiling) + `resourceFactor` (CPU/RAM → multiplier) + `billableHours`/`computeCharge` + `roundCurrency` + `chargingModel` (the model as data, so the panel states what the charge does) |
| `src/plans.ts` | The plan catalogue, pure (#369): `parsePlanInput` (an edit may send only what changed), `planIdFrom`, `retireProblem` (never the default plan), `switchProblem` (a retired plan keeps its accounts, takes no new ones) |
| `src/quotas.ts` | Pure plan quota checks (`quotaLimit`, `withinQuota`) for servers/databases |
| `src/tracking.ts` | Pure runtime math: `hoursBetween` + `accruedHours` (open interval counts up to now) |
| `src/wallet.ts` | Pure credit-wallet math: `applyTopUp`/`applyCharge`/`canCover` |
| `src/standing.ts` | Pure standing (#365): `computeStanding` (balance less usage not yet charged → `available`, `canRun`, and since #379 `hoursLeft` — how long it lasts at the running servers' rate, free hours first, `null` with nothing running), `usageIn`, `currentPeriod`, `lowCreditStep` (warn once per dip; the mark lives on the wallet so a restart does not repeat it). Credit used to be looked at once a month, so "prepaid" meant a month of servers for nothing. Uses the cycle runner's own cost function, so what the page shows, what gates a start and what is charged cannot disagree (#366) |
| `src/testTools.ts` | **Temporary** admin test tools (#439), off unless `BILLING_TEST_TOOLS=true`: `createTestClock` (forward-only offset the service and cycle runner read as `now`), `testPlanFor` (an account's own retired test plan with new free hours/rate) and the `/test/*` routes. Steers the real billing; never adds a second calculation |
| `src/rfReference.ts` | Top-up references as ISO 11649 RF creditor references (#436): `rfReference`, `isRfReference`, `newTopUpReference` (21 random characters). The reference is also the structured reference in the top-up's EPC QR, which FinVault pays by |
| `src/types.ts` | Domain records + the `Repository` interface (plans, intervals, wallet, ledger, cycles) |
| `src/repository.ts` | `InMemoryRepository` — backs unit tests and a DB-less mode |
| `src/db.ts` | `getPrisma()` + `PrismaRepository` (SQLite) + `ensureDefaultPlan` seed |
| `src/service.ts` | `createBillingService` — events→intervals, wallet, and the FinVault top-up flow (`payment.request`/confirmed/failed); dependency-injected. A top-up carries the payer's email, is capped at `MAX_PENDING_TOPUPS` waiting per account, fails at once if the broker did not take it, and keeps FinVault's reason when it fails (#351). A confirmation credits once (conditional transition) and only for the requested amount; `expireStaleTopUps` turns an unanswered top-up *Not confirmed* after `TOPUP_TIMEOUT_MS` — not final, a late confirmation still credits (#298) |
| `src/prisma.integration.test.ts` | The billing repository on real SQLite and PostgreSQL: concurrent confirmations credit once (#298) |
| `src/cycle.ts` | Monthly cycle runner (the `invoice.generate` it emits carries the address the account topped up with, so FinVault can file the statement, #375): pure `computeCycleCost`/period helpers + `runBillingCycle` (charge credit → `billing.server.suspend` on short balance → `invoice.generate`) + `startCycleRunner` (hourly poll, idempotent) |
| `src/api.ts` | `createBillingRouter` — HTTP: wallet/usage/ledger/plan/quota + `POST /topup` |
| `src/internalAuth.ts` | `requireInternalToken` — every route but `/health` and `/metrics` needs the shared internal token (#372). The routes act on whichever account the path names, and nothing used to stop anyone naming one |
| `src/index.ts` | Entry: PrismaRepository + service; consumes deployment/runtime + `bank.payment.*`; HTTP `/health` (+ billing routes when hosted) on `:9300`; inert in community |
| `prisma/schema.prisma` | Prisma + SQLite: `BillingPlan`, `UserPlan`, `BillingDeployment` (owner + size, #364), `ServerBilling`, `CreditWallet`, `CreditLedger`, `BillingCycle`. `prisma/migrations` is the source of truth |
| `Dockerfile` | Two targets, as the orchestrator's (#192): `migrate` → `billing-bridge-migrate`, and the CLI-less runtime |

### services/gateway (API gateway — single entry point, #20)
| Path | Contents |
|---|---|
| `src/routes.ts` | Pure routing table + `matchRoute` (longest-prefix, public/protected). `/agent-link` is public (#416): the orchestrator checks the node's link token. `streamsRequestBody` — the paths whose body is piped on as it arrives instead of read whole (10 MB): the folder upload's tar |
| `src/auth.ts` | `verifyToken`/`bearerToken` — validates the same JWTs the orchestrator issues (FinVault JWT later, #17) |
| `src/rateLimit.ts` | Pure token-bucket `RateLimiter` (per-IP/user, injected clock) |
| `src/gateway.ts` | `createGateway` → `{ app, upgrade }` (and `createGatewayApp` for just the app) — CORS → rate limit → token (protected routes) → **streaming** reverse proxy to the matched backend. One `gate` decides for HTTP and WebSocket upgrades alike, so a socket is no way around the limiter. A JWT is verified; an `nxi_` API token is opaque here and passed through for the orchestrator to judge. A client disconnect aborts the backend request — a log tail never ends on its own |
| `src/upgrade.ts` | `proxyUpgrade`/`refuseUpgrade` — the WebSocket proxy (#69), at the byte level: the handshake is replayed, the 101 relayed, the sockets piped. No frame parsing, so no WS library at runtime |
| `src/live.test.ts` | Real sockets on both sides: SSE arrives before the stream ends, disconnects propagate, terminal frames round-trip, refusals answer before dialing |
| `src/index.ts` | Entry: builds the gateway for `ORCHESTRATOR_URL`, wires `upgrade` on the HTTP server, heartbeat, listens `:9400` |
| `Dockerfile` | Multi-stage build |

### dashboard (React web panel)
| Path | Contents |
|---|---|
| `src/api.ts` | Typed Orchestrator client (login, nodes, deployments, create, stop); attaches the JWT; `ApiError` on non-2xx |
| `src/session.ts` | Token get/set/clear + `isAuthenticated` (single place that touches the token in localStorage; an expired token — its `exp`, decoded, never verified — counts as signed out). `endExpiredSession`: the API client calls it on a 401 with `code: 'session_expired'` (`SESSION_EXPIRED` in `orchestrator/src/auth.ts`), clears the token and opens `/login?expired=1&next=…`; `safeNext` keeps the return path on the panel. `RequireAuth` also moves an open tab there when its token runs out |
| `src/edition.tsx` | `EditionProvider` + `useEdition()` — reads `GET /config`, exposes `edition`/`isHosted` so billing UI renders only in hosted, and `features` (e.g. `fleet-install`, #522) |
| `src/buildEdition.ts` | `BILLING_INCLUDED` — a **compile-time** constant (`__BUILD_EDITION__`, set in vite.config.ts). Distinct from `useEdition()`: this answers "is the code in the bundle?", that answers "is the server hosted?" (#190) |
| `editionStubs.ts` | The hosted-only modules a community build swaps for a stub, and `stubPattern` — the alias matches the import **as written**, never a resolved path (#393). `vite.config.ts` builds its aliases from it; `src/editionStubs.test.ts` proves every import of a listed module is caught |
| `scripts/verify-edition.mjs` | Greps the **built** bundle to prove a community build contains no billing code; run by the image build, so tree-shaking regressions fail the build (#190) |
| `src/proximity.ts` | `usePointerProximity` — a callback ref that keeps a CSS variable at how close a mouse/pen is to an element inside it (0 → 1, eased; set on the style, never React state). Pure `proximity`/`zoneReach` are unit-tested. Drives the Teams danger zone's deepening red |
| `src/platformAccess.ts` | `hasPermission(me, p)` — what the signed-in account may do to the panel, from `GET /me`'s `permissions` (computed by the orchestrator's `platform.ts`). **No copy of the platform matrix here**, unlike `permissions.ts` for servers: a nav link or card for administrators asks for a permission, never `platformRole`. `test/permissions.ts` gives the built-in roles' lists to test mocks |
| `src/permissions.ts` | The panel's copy of the server permission matrix (#178) — `can`/`permissionsFor`/`ROLE_LABELS`. **Mirrors `orchestrator/src/access.ts`; change both together.** An absent role means full access, so an owner is never locked out of their own server |
| `src/prefs.ts` | Persisted client preferences (localStorage): first-run intro flag + customisable New Deployment defaults (`getDeploymentDefaults`) |
| `src/components/Loading.tsx` · `public/favicon.svg` | `<Loading />` — "Loading…" as a quiet status line (`.loading`), never the `.empty` block (a guard test checks every page). The favicon is the app bar's hexagon (a test checks the path matches `IconHexagon`) |
| `src/components/PortRangeOverride.ts` | A port outside a node's range (#520): `portsOutsideRange(err)` reads the API's `port_outside_range` refusal; `useOutsideRangeOverride()` asks a platform administrator *Continue anyway* (and tells anyone else only an administrator can). Used by the wizard, Settings → Ports and Move, each sending the request again with `allowPortsOutsideRange` |
| `src/components/EnvEditor.tsx` · `src/envFile.ts` | A server's environment variables: one row per variable (name, value, 🔒 secret mark, remove) or the whole set as `.env` text; a `.env` pasted into a name field, or imported as a file, becomes rows (`mergeEntries` — a catalogue app's `lockedEnvKeys` keep their values). Secret values are masked until revealed; a new name that looks secret (`looksSecret`) starts marked. Used on a group's Environment tab (`GroupTabs.tsx`) and on the Startup tab (`EnvironmentSection` in `ServerDetail.tsx`: editors only — viewers get names — with *Save and restart* = **stop, then start**, since Docker's restart keeps the old container and its old environment) and in the wizard for an image of your own. `envFile.ts` is the pure half (`parseDotEnv`/`toDotEnv` round-trip, `envRowProblems` mirrors the API's name rule) |
| `src/schedulePicker.ts` · `src/components/ScheduleForm.tsx` | Schedules without cron: pure `specToCron`/`cronToSpec`/`describeCron` (daily, weekly, every N hours, custom) and the form, in the browser's time zone (`localTimeZone`) unless changed; its `actions` default to a server's (`SERVER_SCHEDULE_ACTIONS`), a group passes its own. The list shows `describeCron` ("Every weekday at 09:00 (Europe/Brussels)") or the raw cron for anything else |
| `src/databaseView.ts` | The Databases tab's wording (#490): `serverConnection` (how the server connects — `user@name:port`), `lanConnection`, `isLegacyDatabase` (made before #490: listed at an address its server cannot reach, published on every interface) |
| `src/groupView.ts` | Container groups' wording and forms, pure: `runningCount`, `inStartOrder` (as the orchestrator's start; a cycle still lists everyone), `describeStartAfter` (*db is healthy, cache starts*), `portsLabel`, `runLine` (a run under way or why it stopped — a restore too), `groupTabs`, `suggestServiceName`, the Servers page's boxes (`UNASSIGNED_BOX`, `orderBoxes` — saved order, a new group just before Unassigned —, `moveBox`, `groupRows`, `dropPlan` — none / leave / join / move to the group's node first / refused with why, so only drops the API would take are offered), and the run options card's `splitArgs`/`joinArgs`/`runFormOf`/`runOptionsOf` (an unchanged healthcheck keeps its stored form; a typed one is `CMD-SHELL`). The calls (`listGroups`, `groupAction`, `deleteGroup` …) are in `api.ts` |
| `src/statsView.ts` | Pure wording of the stat cards as amounts. Server: `cpuCard` ("1.5 / 2 cores" against the server's own cap, "No limit" without one — a container's `cpuPercent` is **per core**, as `docker stats`), `memoryCard` ("1.4 GB / 4 GB"; "No limit" when the figure is only the node's RAM), `networkCard` (rate + in/out totals). Node (Overview + node page): `nodeCpuCard` (a node's `cpuPercent` is a share of the **whole machine**), `nodeMemoryCard`, `diskCard`, the GPU wording (`gpuCard`, `gpuMeterText`, `gpuLabel` — "GPU" or "GPU 0…", `gpuSummaryLabel` — "2× GTX 1050", `shortGpuName`; an unreported figure stays `—`), `committedCpu`/`committedRam`, `fleetUsage` (the fleet summed as one machine, never an average of percentages) |
| `src/pages/Preferences.tsx` | Preferences page — edit/save/reset the New Deployment defaults, including what Small/Medium/Large mean |
| `src/pages/NewDeployment.tsx` · `src/components/wizard/` · `src/wizard.ts` | New Deployment as a five-step wizard (Type → Source → Settings → Resources → Review) in a fixed-size card (`WizardFrame`: steps slide, `. - . . .` dots; steps not shown are `inert`, set by hand since React 18 does not know the attribute). Games from the eggs, websites and apps from `GET /apps` (`ImagePicker`: search + category filters; with no catalogue match it asks Docker Hub through `GET /images/search` — **community images only behind the "Show community images" checkbox** — and a pick gets a tag list; "Or add another image" (under Choose image, not in the search) builds a reference from a registry, name and tag; or any image typed), size presets with `HardwarePreview` (a cell per core, a memory bar, beside what other active servers hold; stopped servers hatched after this one, not counted). An app with a `webRoot` gets an optional *Website files* line on the Source step (`SiteFilesField`); after Create, a server with files waiting (or a PHP site's placeholder) opens on its own page instead of the list. *Add to group* (Settings step; `/new?group=<id>` preselects it) pins the server to the group's node — no node choice — and asks its hostname (suggested from the name) and start order; a member opens its group's page after. `wizard.ts` is the pure half — presets, `cpuCells`, `filterApps`, `looksLikeImage`, `imageReference` (refuses a registry address without a dot, port or `localhost`: Docker would pull it from a Docker Hub account of that name), `splitImageReference` (a whole reference pasted into *Add another image* fills registry, image and tag). **No `<form>` inside the wizard's form** — a nested form's submit never bubbles to React, so the browser submits for real and the wizard starts over; *Add another image* is a `role="form"` group whose button and Enter call it directly (a test guards `form form`) |
| `src/logos.ts` · `src/components/wizard/AppLogo.tsx` | Official logos of the catalogue's images (simple-icons, CC0), **bundled** — the panel never loads its own menu from a third party. A new app's `logo` slug needs an entry here, or it draws initials |
| `src/pages/VerifyEmail.tsx` | Where the mailed confirmation link lands (#367) — public; spends the token exactly once, even under StrictMode's double effect |
| `src/pages/ResetPassword.tsx` | Where the mailed reset link lands (#344) — public, checks length and the repeat before spending the link |
| `src/pages/Account.tsx` | Account page (#221) — who you are signed in as + change your own password, sessions, two-factor (with the **remembered devices**, one line each, *Forget* / *Forget all*), API tokens, notifications. Platform role is read-only: your own standing is not yours to raise |
| `src/pages/System.tsx` · `src/appVersion.ts` | The System page (#447, admins): every part's release side by side with the panel's own, the version-split warning, and the feature checklist. `appVersion.ts` holds the bundle's `APP_VERSION` (`__APP_VERSION__`, baked by the image build) and `isStaleBundle`, which drives the **reload banner** in `Layout` when a tab outlives an update — `EditionProvider` re-reads `/config` on tab focus and every 5 min |
| `src/components/RegistriesCard.tsx` | The **Registries** card on the System page (`registries.manage` only; hidden on a 404, i.e. hosted): one line per private registry login — host, label, user, the last test (`testBadge`), when it was last used, *Test*, *Remove* (confirmed) — and *Add login* behind a fold (*Test and save*; a refused login is not saved). The password or token is sent once and never shown again. Remove names the servers that pull with it |
| `src/components/RegistryLoginSelect.tsx` · `src/registryLogins.ts` | The *Login* dropdown for an image on a private registry — the wizard's *Add another image* (pre-selects the only fitting login, offers its tags from `GET /registries/:id/tags`), the wizard's chosen image whatever picked it (an image typed in the search gets the only fitting login; none fitting on a registry other than Docker Hub → a hint pointing to the System page) and a server's Settings (sent only when changed: keeping a login needs no permission). Shown only with `registries.use` and a login for the image's registry. `registryLogins.ts` is the pure half; **`registryHostOf` mirrors `orchestrator/src/credentials.ts` — change both together** |
| `src/pages/Users.tsx` | Accounts page (#222) — one line per account (name, address, Disabled/2FA/role badges), folded open to its settings: name, address, role, reset password, disable/enable, and delete in a `DangerZone` (a 409 turns it into *who gets what it owns*). **What may be done to each row comes from `GET /users` (`allowed`, `assignableRoles`) and `/me`'s `creatableRoles`** — no rank rules here; the new-account form starts on `/me`'s `defaultRole`. Under the accounts, the **Roles** list (`src/components/PlatformRoles.tsx`, from `GET /roles`): one line per role (name, permissions, accounts), folded open to its permissions as ticks grouped by area — the ones you do not hold, or the role can never get, greyed; small *Select all* / *Clear all* text buttons for the whole list and on each group's heading, which change only the boxes that are not greyed — a *Default* badge on the line of the role new accounts get and the warning in its fold, *New role*, and a `DangerZone` in every other fold holding *Make default* for someone with `roles.manage` (what it does in words, a confirmation first, disabled with a hint where `canMakeDefault` is false) and delete with where its accounts go (the default role first). Role names come from that list; `src/rolesView.ts` is the pure half (`groupPermissions`, `permissionLock`, `selectAllToggle`, `withBases` — ticking a permission that adds to another ticks that one, unticking the base unticks it; such a permission sits indented under its base —, `replacementChoices`, `startingChoice` — a picker starts on the server's default role when offered —, `canOwnServers` — who may take over a deleted account's servers, by permission, not role name). The only way in for the community edition, where nobody self-registers. Nav link needs `accounts.view`; the API answers 403 regardless |
| `src/pages/NodeDetail.tsx` | Per-node view (`/nodes/:id`): live CPU/RAM/disk cards (and one per GPU, only for a node with one) for everyone, then tabs with `nodes.view` — Stats (stored history, disk by server; `nodes.stats`), Servers, Settings (host ports, deregister; `nodes.manage`). Where the node is (address, agent, direct or dialling in, linked) is one line under its id, shown when the API sends it (`nodes.network`). Everyone else sees only the server list |
| `src/components/HistoryChart.tsx` · `src/history.ts` | Stored resource history: `NodeHistoryCard` (plus a "GPU" chart — all cards together, said in its read-out — only when the range has GPU data) and `ServerHistoryCard` (the server page's Stats tab; its charts are `ServerCharts`, also drawn by `GroupHistoryCard` for a group's total and, folded one line per server, each member) — a range dropdown, line charts on one axis each with 0/25/50/75/100 % lines, time labels, a hover read-out (placed by `readoutLeft` so it never overhangs the plot — it used to widen the whole page on a phone) and "Show as table". Missing buckets stay gaps. `history.ts` is the pure half (`segments`, `niceMax`, ticks, wording). Series colours are `--chart-series-1/2`, validated as a pair for colour-vision deficiency in both themes — not the status colours |
| `src/routes.tsx` · `src/App.tsx` | Route table (public `/login`; the rest behind `RequireAuth` + `Layout`) wrapped in the router |
| `src/components/{Layout,RequireAuth}.tsx` | Nav shell + auth-guard route wrapper. When the bar does not fit, the nav and its actions fold behind a Menu button (`aria-expanded`, closes on Escape and on navigation); on a wide screen the wrapper is `display: contents`, so nothing moves (#247). **Fit is measured, not a breakpoint** (#352, `src/navFit.ts`): the link count depends on edition and role, and a fixed 900px let a hosted admin's bar overflow up to ~1300px. Labels never wrap and controls never shrink, so not fitting shows up as overflow |
| `src/suspension.ts` | A server billing suspended (#380): pure `isSuspended`/`suspensionNote` for the `suspended` badge (`StatusBadge`'s `suspended` prop) and the note on the server's page. **Hosted-only** — aliased to `suspension.stub.ts` in a community build and marked in `verify-edition.mjs` |
| `src/components/Dialog.tsx` | `DialogProvider` + `useDialog()` → promise-shaped `confirm`/`prompt` (#299), replacing 16 `window.confirm`/`prompt` calls. Native dialogs announce the origin, give a deletion the same weight as a rename, and **freeze the page thread**, so no automated run ever reached the other side of one. Destructive confirmations look destructive and focus **Cancel**, so a reflexive Enter does not delete; prompts validate as you type. Without a provider every dialog resolves *no* — these guard deletions |
| `src/focusTrap.ts` | `useFocusTrap` + pure `nextFocus` (#247): Tab stays inside a modal and focus returns to what opened it. Used by `Dialog`, `DeploymentDrawer` and `IntroTour`. Remembers the last focus *outside* any modal, because an `autoFocus` inside one takes focus before an effect can read the opener |
| `src/components/ResourcesEditor.tsx` · `src/limits.ts` · `src/components/LimitField.tsx` | Resize a server after creation (#381): the Settings tab's Resources card (CPU + RAM, MB/cores or %). `limits.ts` is the pure half — `withSizeLimits` sends **only the chosen unit** and carries swap/IO/restart/OOM through, because the PATCH replaces `resourceLimits` whole. Shows the Java heap the new limit gives and **never sends one** — its absence is what makes the API re-derive it (#308). `LimitField` is shared with New Deployment |
| `src/components/RunOptionsEditor.tsx` | A server's run options on its Settings tab (editors only), folded: command, entrypoint, user, working directory and a healthcheck command with its timings. Saved whole as `run` on `PATCH /deployments/:id`, used from the next start; the pure half is in `groupView.ts` |
| `src/siteUpload.ts` · `src/components/SiteUpload.tsx` | A website's files at setup. `siteUpload.ts` is the pure half: `filesFromFolder`/`filesFromZip` (fflate, in the browser; junk like `__MACOSX` dropped, `stripSingleTopFolder`), `siteProblem` (the API's caps, a path too long for plain ustar), `buildTar` (a Blob of parts — a header per folder, then each file; owner 0, the server sets it), `phpPlaceholder`, and the **in-memory** waiting uploads (`setPendingUpload`/`pendingUploadFor` — a reload forgets them). `SiteUpload.tsx`: `useSitePicker` (folder picker, .zip, drop), `SiteFilesField` (the wizard's Source-step line for an app with a `webRoot`), `PendingSiteUpload` (the new server's page sends it once running — one status line, *Try again*), `FolderUploadButtons` (the Files tab's *Upload folder* / *Upload .zip*, one confirm line) and `useWebRoot` (the Files tab opens there) |
| `src/components/SftpDetails.tsx` · `src/sftp.ts` | The Files tab's "Connect with SFTP" (#235): host, port (from `/config`), the `<email>.<id8>` user name and an `sftp://` link; tells a 2FA account to use a token. Renders nothing when SFTP is off |
| `src/components/PlayerStatus.tsx` · `src/playerStatus.ts` | Live players for a running game server (#382): `PlayerStatus` under the server's name (count, MOTD, version, latency), `PlayerCount` in the Servers list's status cell. Polls `GET /deployments/:id/query` only while running and visible; stops for `unsupported`. `playerStatus.ts` is the pure wording — `offline` reads "Not answering", and nothing but an answering game shows a count |
| `src/components/InfoHint.tsx` | Accessible "?" tooltip for contextual option help (hover/focus); used across the option forms |
| `src/components/Terminal.tsx` | xterm.js interactive terminal (#71) — dynamically imports xterm, connects the exec WebSocket (`terminalWsUrl`); mounted by the server-detail Terminal tab |
| `src/components/IntroTour.tsx` | First-run intro walkthrough (skippable, re-openable from the nav Help button) |
| `src/pages/{Login,Overview,Servers}.tsx` | Login, node health/overview (+ Platform-services strip from Control Room monitoring, #157), live server list + stop. Servers is **boxes**: one per group (its servers as the table's own rows, with their hostname) and *Unassigned* (the paged list, mine then shared), in the order the account saved (`PUT /me/group-order`); the search and status filter apply in every box, and a group with no match hides while filtering |
| `src/components/StartAfterPicker.tsx` | When a group member starts, as dropdowns: *Right away*, *After db starts*, *After db is healthy* (only for a server with a healthcheck; never itself); *+ and after…* adds one while other servers are left, × drops it. Used by the wizard, a member's *Change* and *Add an existing server* |
| `src/pages/GroupDetail.tsx` | A container group's page (`/groups/:id`), in tabs like a server's — *Servers · Stats · Logs · Backups · Schedules · Environment*, each only when the group's `allowed` says (`groupTabs` in `groupView.ts`). Servers: its servers in start order (hostname, status, health, ports, *after db is healthy*), each changed in place (hostname and start order, with `StartAfterPicker`) or taken out; *New server in this group* (`/new?group=<id>`) and *Add an existing server* (the owner's, on its node, in no group); Start/Stop/Restart and the last run's line; a `DangerZone` with *Delete group and its N servers* and *Ungroup*. Everything by the group's `allowed`. A member's own page says *Member of <group> as <service>* (`MemberOfGroup`) and has no Move card |
| `src/components/GroupTabs.tsx` | A group page's extra tabs, each over every member with what a server's own tab reuses. **Stats**: the running members' own `/stats` streams (at most `LIVE_STATS_CAP` = 12), added up by `sumLiveStats` (a limit counts only when every member has one), one line per server, then `GroupHistoryCard`. **Logs**: the running members' own `/logs` streams merged as they arrive (last `LOG_LINES_KEPT` = 500), each line tagged with its hostname in its `chipColor`, a box per server to hide its lines — no text search. **Backups**: *Back up now*, one line per group backup (when, size, servers; *partly failed* with why), *Restore* (needs start and stop; confirmed, then followed on the run line) and *Delete*. **Schedules**: `ScheduleForm` with the group's actions (restart, stop, start, back up), one line per schedule with *Run now*, *Pause*/*Resume*, *Delete*. **Environment**: the shared variables in `EnvEditor` (editors; others get the names) with *Save* and *Save and restart group* (the group's restart is stop then start, so new containers get them) |
| `src/components/ServerGroups.tsx` | Container groups' shared pieces — `HealthBadge`, `GroupStatusBadge`, `GroupButtons`, `MemberLine` (the group page) — and the Servers page's **boxes**: `ServerBox`, `GroupBoxHead` (`⠿ name · 3/4 running · node · [Start][Stop]`), `useBoxDrag` (pointer events for mouse, pen and finger on the same ⠿, no library: a see-through copy follows the pointer and the original fades; a dragged box shows where it would land — `boxSlot` in `groupView.ts`, measured from where the boxes stood when the drag began — and a box a server is dragged over shows *joins …*; the page scrolls near the window's edge), `MoveHandle` (the ⠿: drag it, or click/tap for a *Move to…* menu in a portal — the keyboard's way too), `useServerMoves` (a drop or menu pick: Unassigned takes it out at once with an Undo toast; a group asks hostname + start order in `JoinForm`; from another node, `nodes.manage` only, it is moved there first and joins once moved — the page must stay open) |
| `src/components/PlanPanel.tsx` · `src/plan.ts` | The plan beside the size being chosen in New Deployment (#297): ceilings, what is spent, whether this server fits (with a one-click "use what is left"), and the charging model in words. **Hosted-only** — aliased to `PlanPanel.stub.tsx` in a community build and marked in `verify-edition.mjs` |
| `src/pages/Customers.tsx` · `src/billingAdmin.ts` | The provider's page (#369, with a **temporary** *Test tools* card when `/config` says `billingTestTools`, #439; **hosted-only** — aliased to `Customers.stub.tsx` in a community build, marked in `verify-edition.mjs`): every account with plan, usage, balance and what is left; move an account to a plan; adjust credit with a reason; create, edit and retire plans. `billingAdmin.ts` is the pure half — the plan form (memory typed in GB, a comma accepted as a decimal point), `planLimits`, `hourly` (keeps the digits of a €0.005 rate) |
| `src/components/PlanChooser.tsx` | The plans on the customer's Billing page (#369). A plan the account does not fit shows *why* and no button; a switch is confirmed first, since it changes the rate from that moment |
| `src/pages/Billing.tsx` | Billing page (hosted only): credit balance, top-up via FinVault, cycle usage/cost, payment history — route + nav link gated on `useEdition().isHosted`. A waiting top-up names its address and shows its EPC QR (#435, #436; `src/topUpQr.ts` is the pure payload — **its layout is FinVault's `parseEpcQr`**, keep them in step) |
| `src/components/FleetInstallForm.tsx` · `src/fleetInstall.ts` | The New node form when `/config` lists `fleet-install` (#522; `useEdition().features`): a **dialog** (portalled to the body — inside `<main>` the app bar sat above the scrim), kept mounted while a job runs so a hidden install is still followed and the New node tile says how it goes (#579); short copy, the explanations live on the guide page (`src/pages/NodeGuide.tsx`, `/guide/nodes` — not under `/nodes`, where a node called "guide" would lose its page), linked from the header; **One / Several** machines (several: a box, one `[user@]address [name]` per line, up to 10, sent to `POST /nodes/install/batch`, then one row per machine folded open to its detail, *Try again* takes only the failed ones); address, SSH user, port, name, location; two ways in (option cards *SSH key* / *Password*): the runner's key as a paste-ready `authorized_keys` line with a copy button, or a freshly installed machine's user password (+ optional sudo password, `type=password`, cleared once sent); then follows every open job's `GET /nodes/install/:jobId` every 2 s (state, "Now:" step from `progress` and the time it has run, each host's steps in words, the log; a failure's `Fix:` set apart; a healthy node linked). The followed jobs are kept in sessionStorage, so Hide or a reload picks them up again; `user@address` typed in the address is split. Without the feature the register-only `AddNodeForm` stays. `fleetInstall.ts` is the pure half — `authorizedKeysLine` (shell-quoted), `fleetInstallInput`, `fleetFormProblem`, `hostRows` (NexusFleet's PascalCase `InstallResult`s, never trusted), `splitUserAtHost`, `splitFix`, `outcomeLabel`, `stepTone`/`stepProgress` (the step list and its bar), `formatElapsed`, `progressText`, `rememberJobs`/`rememberedJobs`/`forgetJobs` (a list; an entry from before #579 reads as a list of one), `parseMachineList` (the Several box), `batchCounts` |
| `src/health.ts` | Status → colour helpers shared across pages |
| `src/activity.ts` | The Overview's *Recent activity*, pure: `activityVerb` ("has crashed", never "is crashed"), `lastChangeAt` (latest of created/started/stopped — a crash sets the stop time) and `recentActivity`, newest change first. Each name links to its server |
| `src/pages/Proxy.tsx` · `src/components/ProxyCards.tsx` · `src/proxyView.ts` | The reverse proxy in the panel, administrators on a community panel only. The **Proxy** tab (`/proxy`, in the bar after Servers) shows the whole cluster from `GET /proxy`: one line per node (`ProxyNode`: name, role, address, status; a node behind NAT warned under it), folded like the domains — open, its role, an optional address override with where the address was found, and LAN ranges, the explanations behind `InfoHint`s, and every route **grouped by domain**. `DomainGroups` (in `ProxyCards.tsx`, shared with a server's Domains card) draws them: adding a domain asks for its name, then one line for its first route; a group is folded to its name and port count, with a **+** always beside it for one more port, and open shows one line per route — server, entry port and protocol (HTTP, HTTPS, Minecraft, TCP, UDP; TCP and UDP on one port to one server read as one `TCP + UDP` line, changed and removed together), container port, LAN only (off for UDP, with why) — sorted by server; the form asks the port every time (80/443/25565 fix their protocol), says a port's conflicts before saving, and notes when a new port restarts the entry nodes' proxies; each line is changed in place or removed. On the Proxy tab a box filters the lines by server name. A node's Settings tab only links there (`NodeProxyLink`). `ServerDomains` (a server's Settings tab) says which entry nodes answer and where DNS points, or why nothing does. `proxyView.ts` is the pure half — `containerPortsOf` (port suggestions), `proxyStatusLine`, `dnsTargets`, `portsAroundProxy` (published ports that bypass a domain; the Domains card closes them), `syncProblem` (saved, but these nodes did not take it), and the route wording and rules (`fixedProtocol`, `isNameRouted`, `canBeLanOnly`, `entryText`, `routeLabel`, `routeLines`, `routerPortsText`, `entryPortUrl`, `groupByDomain`, `entryPortProblem`, `suggestEntryPort`, `opensNewPort`) |
| `src/components/DangerZone.tsx` | `DangerZone` + `DangerAction` — destructive actions set apart at the end of a page or tab (Teams, a node's Settings, a server's Settings). Reddens as the pointer nears the button (`usePointerProximity`, `.danger-zone` styles key on `.btn--danger`). **A new destructive action goes in one**, not beside a name |
| `src/test/setup.ts` · `vitest.config.ts` | jsdom + Testing Library setup; in-memory localStorage |
| `Dockerfile` · `nginx.conf` | Static build served by nginx, which proxies `/api` to the orchestrator |

### cli (`nexusctl`, #240)
| Path | Contents |
|---|---|
| `cli/src/commands.ts` | Every command, dependency-injected (`run(argv, deps)` → exit code) so the CLI is tested with a fake fetch. Servers are resolved by id or **exact** name — an ambiguous name is refused with the ids. Start/stop/restart/kill go through `POST /deployments/bulk` |
| `cli/src/client.ts` | `Client` — JSON requests, binary download, SSE stream; bearer API token |
| `cli/src/config.ts` | `~/.config/nexusctl/config.json` (mode 600), `NEXUSCTL_URL`/`NEXUSCTL_TOKEN` win |
| `cli/src/index.ts` | The `nexusctl` bin |

### Infrastructure
| Path | Contents |
|---|---|
| `docker-compose.yml` | RabbitMQ + control-room + node-agent + orchestrator + dashboard stack |
| `docker-compose.finvault.yml` | Overlay: the hosted edition on **FinVault's** broker (reached on the host's `5672` as `host.docker.internal`), no broker of our own. Never join FinVault's Docker network instead — FinVault has a `gateway` service too, and its account service calls `http://gateway:8000`. `deploy/bundles.test.ts` fails when a service that uses the broker is left out |
| `vitest.workspace.ts` | Splits tests into `backend` (node) and `dashboard` (jsdom) projects |
| `.env.example` | Env contract — documents the FinVault-shared vars (`RABBITMQ_URL`, `FINVAULT_MESSAGE_KEY`) |
| `allinone/` | All-in-one image (#203): one container with every service under s6, its own broker, and first-start secret generation (`SECRETS_KEY` too, added once to an older volume). Published as `nexusinfra-community` / `nexusinfra-hosted`. **Single machine** — a second host runs the standalone agent |
| `scripts/` | Repo-root scripts the images also carry (#241): `postgres-schema.mjs` (derive/check a PostgreSQL schema), `db-deploy.mjs` (`npm run db:deploy` — the migrations for whichever database `DATABASE_URL` names), `sqlite-to-postgres.mjs` (move an installation's data) |
| `deploy/install.sh` · `deploy/install.ps1` | Release installer: picks an edition, generates `JWT_SECRET`/`INTERNAL_API_TOKEN`/admin password (and `SECRETS_KEY` for community), writes `.env`, starts the stack. Never overwrites an existing `.env` unasked (#191) |
| `deploy/monitoring/` · `deploy/monitoring.test.ts` | The `monitoring` compose profile (#355): Prometheus scrape config (billing-bridge in its own hosted-only file), Grafana provisioning and the NexusInfra dashboard. The test fails when a panel queries a metric no service registers — **rename a metric and the dashboard changes with it**. Shipped beside both bundles in the release archive |
| `deploy/community/` · `deploy/hosted/` | Self-contained release bundles: compose pinned to published images + `.env.example` + README. `docker-compose.gpu.yml` gives the Node Agent the host's NVIDIA GPUs (`utility` only) — opt-in through `COMPOSE_FILE` in `.env`, which `install.sh` sets when it finds a driver **and** the toolkit, since without the toolkit Docker refuses to start the agent. Neither needs a checkout of this repo; both are attached to each GitHub release (#179). Both offer NexusFleet's `nexusfleet-runner` in the `fleet` profile (#522: unpublished, key in `nexusfleet_data`, broker host `NEXUSFLEET_BROKER_HOST` → `BROKER_BIND`); the orchestrator uses it with `FLEET_RUNNER_URL`. Each ships a `certs/` folder, mounted read-only at `/certs` in the orchestrator (`EXTRA_CA_CERTS_DIR`), for `NODE_EXTRA_CA_CERTS` — an extra CA such as NexusFleet's, for `https://` agent URLs (#581); the repo root's `certs/` serves the dev compose file |
| `.github/workflows/release.yml` | On a `v*` tag: re-run CI in both editions, then publish `nexusinfra/<service>:X.Y.Z-{community,hosted}` to GHCR (nested so the six read as one family, #200). `billing-bridge` builds hosted only (#179) |
| `.github/workflows/ci.yml` | CI: npm ci → build → lint (if present) → test, on PRs and pushes to dev/staging/main; the `images` job builds and starts the four service images (images and CI both run Node 24 — change them together, #432) |
| `eslint.config.js` | Flat ESLint config (typescript-eslint recommended) covering all workspaces |

### docs/
| Path | Contents |
|---|---|
| `docs/architecture.md` | Services as built, event bus topology, routing keys in use, status model |
| `docs/security.md` | Payload encryption, secrets handling, auth plan, known gaps |
| `docs/installer.md` | What the release installer does step by step, and what it deliberately does not do |
| `docs/images.md` | Per-image reference (ports, env, volumes, what runs once vs per host) for assembling a stack by hand (#201) |
| `docs/deployment.md` | Local dev, Docker image pattern, combined-with-FinVault deployment, CI |
| `docs/api.md` | HTTP endpoints + event contract summary |

## 8. Conventions & gotchas

- Monorepo: npm workspaces (`services/*`, `shared`), TypeScript ESM (`"type": "module"`, NodeNext),
  imports use `.js` extensions. Mirrors FinVault's layout deliberately.
- **`shared` must build before services** — the root `build` script sequences this; don't bypass it.
- Services depend on shared via `"shared": "file:../../shared"` and import from the compiled `dist/`.
- **Never rename the `finvault.events` exchange or change the encryption constants** (`KDF_SALT`,
  algorithm, ciphertext layout) — that is the FinVault integration contract.
- `FINVAULT_MESSAGE_KEY` and `RABBITMQ_URL` must match FinVault's values for cross-platform events;
  empty key = plaintext payloads (local dev only).
- Event payloads may arrive encrypted — always read them via `readPayload()`, never `event.payload` directly.
- **FinVault's gateway publishes every event as `events.<type>`** (e.g. `events.payment.confirmed`), not on
  the `bank.payment.*` keys NexusInfra named. Bind both when consuming anything FinVault sends (#298), and
  match on a reference *you* issued — FinVault's own payments share the key.
- **A top-up names its payer by email, and the Orchestrator decides which (#351, #445).** FinVault cannot
  resolve a NexusInfra user id, so `payment.request` carries `customerEmail`: the account's own address,
  or the `finvaultEmail` the customer typed (`payerChoice` in `billingProxy.ts`) — or none, for a QR-only
  top-up. Only `finvaultEmail` names a payer; any other body field is ignored. Because a typed address may
  be a stranger's, the request always names the account it credits (`account` → the description) and the
  confirmation gate (#367) still applies to everything but QR-only. FinVault's half is
  `services/invoice-service/src/external-requests.ts` in that repo.
- **Anything billing needs after a restart is stored, not remembered (#364).** The bridge kept each
  server's owner and size in a map; a restart emptied it and every server started afterwards ran
  unbilled, silently. A start may also be reported twice — `handleServerStarted` keeps the open interval.
- **Starting a server costs money in hosted, so every path that starts one asks `getStanding` first (#365).**
  The start control and the create route do; a new feature that brings a stopped server up must too, or
  it is a way to run without credit. Recreating one that is already running (restart, image update) does not.
- **Runtime is charged at the rate of the plan it ran under (#369).** `computeCycleCost` takes a `rateOf`
  lookup; pass it (`ratesOf(await repo.listPlans())`) wherever a cost is computed, or an account that
  changed plans is repriced for the whole month at the plan it ended on.
- **A ledger status changes through `transitionLedgerStatus`, never read-then-write.** The broker delivers
  at least once; two deliveries of one confirmation used to both see "pending" and both credit (#298).
- **Read nodes through the wrapped repository, never a bare one.** Heartbeats live in memory
  (`liveNodes.ts`) and reach the `nodes` row at most once a minute, so a `PrismaRepository` that is not
  wrapped in `withLiveNodes` sees nodes up to a minute stale — and healthy nodes as offline. `index.ts`
  builds the one `repo` that way; pass that, not a new one. A new node-returning repository method
  needs overlaying in the wrapper too.
- **Every compose service takes `logging: *logging`** (the 10 MB × 3 cap) — `deploy/bundles.test.ts`
  fails a service without it.
- **The console's input is the server's stdin, not a shell.** `POST /deployments/:id/console` →
  agent `sendInput` (attach stdin, write the line, detach). `StdinOnce` must stay `false`: with `true`,
  detaching closes the process's stdin and a game server reading it sees EOF. The shell is the
  Terminal tab; `/exec` stays for scripts.
- **Long-lived streams send keep-alives** (`keepAlive` in `shared/src/keepAlive.ts`): SSE comments
  every 25 s on logs/stats (agent and orchestrator), WebSocket pings on the terminal. Cloudflare drops
  a connection idle for 100 s, Node's fetch a body stalled for 300 s.
- Consumers `nack` without requeue on error → message dead-letters to `finvault.events.dlq` (3-retry
  semantics live at the broker level, not in code).
- **`publishRabbitEvent` returns `false` and drops the event when the broker is unreachable.** For any
  event that carries state, wrap the publisher in a `PublishOutbox` (#167) so it's replayed in order
  instead of lost — durable queues don't help a publish that never landed. Don't buffer heartbeats.
- **Agent calls must target the *owning* node** — resolve it with `agentUrlFor(deployment.nodeId)`,
  never the bare `NODE_AGENT_URL` constant (that is only the single-node fallback). Getting this wrong
  operates on the wrong host and fails silently with 2+ nodes (#171).
- **An outbound node's agent is reached over its agent link, never by address (#416).** Its agent URL is
  `http://<hex>.agent-link.invalid`, which only `agentFetch` (and `linkConnection` for a WebSocket)
  know how to dial — a bare `fetch` to it fails DNS. undici's `connect` callback must be called
  asynchronously, or the request is never written. A node's link token digest is not part of
  `NodeRecord` on purpose: node records go out over HTTP.
- **Every Orchestrator → Billing Bridge call must go through `bridgeFetch`** (`bridge.ts`, #372). The
  bridge believes the user id in the path, so it serves only callers with the internal token. A bare
  `fetch` answers 401 — and the billing checks fail *open*, so the symptom is billing quietly not enforced.
- **Every Orchestrator → Node Agent call must go through `agentFetch`** (or carry
  `INTERNAL_TOKEN_HEADER` from `currentAgentToken(url)`, as the terminal WS dial does — never `getInternalToken()`:
  a node with its own agent token (#582) refuses the shared one). The agent rejects untokened
  requests with 401 (#169) — a bare `fetch` to `NODE_AGENT_URL` will silently start failing.
- **A valid token says who you are, never what you may do.** `requireAuth` only authenticates;
  authorization is per-server and resolved separately (#175). Never infer permission from the fact
  that a request reached your handler.
- **Never read a user id from the request body or a query param** — take it from `principalOf(req)`.
  A caller-supplied id is a caller-chosen identity.
- **An address is only as trusted as `emailVerifiedAt` says (#367).** Anything new that acts on a
  customer's email outside this panel — as a top-up does in FinVault — must check it the way
  `topUpProblem` does, and only gate where `emailVerification.available`.
- **Never return a raw user record over HTTP** — go through `toPublicUser`, which drops the
  credential digest. The same applies to anything embedding a user.
- **An image's edition is fixed at build time and cannot be changed by `NEXUS_EDITION`** (#189). The
  variable still works when running from source. If a container exits complaining about the edition,
  the fix is to pull the other tag, not to set the variable harder.
- **Anything hosted-only added to the dashboard must be excluded from the community build** — list
  it in `dashboard/editionStubs.ts` (with a stub) and add a marker to `verify-edition.mjs`, or the
  community bundle silently starts shipping code it cannot run. **An alias matches the import as
  written** (`'../suspension'`), before it is resolved, so a `find` that is an absolute path matches
  nothing — `stubPattern` matches the specifier, and `editionStubs.test.ts` checks every import of a
  listed module is caught. Until #393 three aliases matched nothing and only `BILLING_INCLUDED` held.
- **Every schema change is made three times (#241).** Edit `prisma/schema.prisma` (SQLite, the
  source), run `npm run db:sync-postgres` to regenerate `prisma/postgres/schema.prisma`, and add a
  migration for **each** database. `schemas.test.ts` fails when the PostgreSQL schema is stale or the
  SQLite migrations fall behind; CI's integration job replays the PostgreSQL migrations against a real
  server. The client is picked by `DATABASE_URL` in `getPrisma()` — never `new PrismaClient()` elsewhere.
- **A service image never migrates its own database (#192).** Its `migrate` target does, and compose runs
  it first (`condition: service_completed_successfully`, checked by `deploy/bundles.test.ts`). Anything
  that needs the Prisma CLI in a container — `db:deploy`, `sqlite-to-postgres.mjs` — runs in the
  `-migrate` image; the runtime has no CLI. A new migration needs nothing extra: the check reads the
  migrations directory the image ships.
- **Two Prisma schemas in one workspace collide.** They both generate into the hoisted
  `node_modules/.prisma/client` and the last one wins — invisible while each service has its own
  image, fatal once two share one. `billing-bridge` generates into its own directory; anything new
  with a schema must do the same.
- **Anything that runs inside a container needs LF line endings** — see `.gitattributes`. CRLF makes
  the kernel read the carriage return as part of the interpreter path (`bad interpreter`), and it
  only shows up on a fresh clone on Windows.
- **Nothing absolutely positioned inside a scrolling card unless the card is `position: relative` (#369).**
  A `.sr-only` label in a table header escaped its card's `overflow-x: auto` — the card was not its
  containing block — and the whole Customers page scrolled sideways on a phone. No unit test sees that;
  it was found by measuring `scrollWidth` in a real browser at 390px.
- **Colour tokens are measured, not picked (#247).** Every text token clears WCAG AA on every surface
  it sits on, in both themes — checked with axe across the whole panel. `--color-primary` is for text,
  borders and marks; **`--color-primary-solid`** (and `--color-danger-solid`) is for a fill with white
  text on it. In the dark theme no single colour can do both. Hard-coded hex text colours and a
  `style={{ background: 'var(--color-danger)' }}` on a button are how contrast regresses — use the
  classes (`btn--primary`, `btn--danger-solid`).
- **The dashboard's `permissions.ts` is a mirror, not a second source of truth.** It exists so the
  panel doesn't offer buttons that would 403; change it in the same commit as `access.ts` or the two
  drift. Hiding a control is never a security measure — the API is.
- **A managed database is reachable from its own server only (#490).** It sits on the server's network
  `nexusinfra-srv-<deploymentId>` under its own name, created with its first database; `runtime.start`
  joins the server's container to it on every start. A new way to create or recreate a server's
  container must go through `start`, or the server loses its databases. Database containers carry
  `DATABASE_LABEL`, never `DEPLOYMENT_LABEL` — that one makes a container count as the server, and a
  database that stopped would read as the server crashing. Each such network takes a subnet from
  Docker's default pools (about 30 on a stock daemon). A server created with a database (`appId` +
  `database`) is started only once that database exists — `runBeforeStart` in `api.ts`.
- **A routed server is reached by the node's proxy over a network of its own** (`nexusinfra-proxy-<id>`,
  alias `nexusinfra-route-<id>`), joined by `runtime.start` like the database network — so, again, a new
  way to create a server's container must go through `start`. Traefik is never `MANAGED_LABEL`: it is
  not a server, and its ports count as taken by "another program" in `hostPortsInUse`. The agent keeps
  nothing; the orchestrator sends the whole state every time (`PUT /proxy`), so a missed sync heals on the
  next — and to every node with a proxy on any change, since an entry node carries every domain and every
  node's forwarding allowlist names the entry nodes. A stale network is removed only `PROXY_SETTLE_MS` after the new routes file is written — removed
  sooner, a request still routed there hung.
- **A container group's members share `nexusinfra-grp-<groupId>`**, each under its service name, joined by
  `runtime.start` like the database and proxy networks — so, again, a new way to create a server's
  container must go through `start`. A group lives on one node: a member cannot be moved alone, and a
  new or joining member must be on the group's node and have the group's owner as its owner. A group
  has no permissions of its own — a new group route asks `mayOnGroup` for the permission on every
  member, never the group's owner field.
- **A server's data lives in named volumes, not in its container (#324).** The agent removes a container
  on every stop and kill, so a new feature that recreates one (image update, migration) is safe only
  because of `volumes.ts`. Moving a server to another node means moving its volumes.
- Heartbeat cadence: 1s pulse; Control Room thresholds: degraded ≥3s, offline ≥10s.
- All timestamps are UTC ISO-8601 strings in event payloads.
- Dockerfiles build from the **repo root** context (they copy `shared/` + the service dir).
