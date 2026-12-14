# Deployment

Updated with every change to Docker, CI/CD, or deployment topology.

---

## Local / dev

```bash
cp .env.example .env      # set FINVAULT_MESSAGE_KEY to match FinVault for integration
docker-compose up --build # full stack
```

The stack publishes: RabbitMQ (`5672` / UI `15672`), Control Room (`9000`), Node Agent (`9100`),
Orchestrator (`9200`), and the dashboard (`8095`). Open the dashboard at `http://localhost:8095`
and sign in as the administrator seeded on first start — `ADMIN_EMAIL` (default `admin@local`) with
`ADMIN_PASSWORD` (default `admin`). The service warns on every start while that default is in place;
set a real password before the panel is reachable by anyone else.

**The edition comes from `.env` at build time.** Every image is stamped with the edition it is built
for (#189), and `docker-compose.yml` hands each build `NEXUS_EDITION` as a build argument. To run the
hosted edition, set `NEXUS_EDITION=hosted` in `.env` and rebuild (`docker-compose up --build`) — an
image built as community refuses to start as hosted. Until the build argument existed, every image
was stamped community and a hosted stack exited at start.

Or hybrid: `docker-compose up rabbitmq` + `npm run dev` (backend) and
`npm --workspace dashboard run dev` (UI on `5173`) for hot reloading.

The `node-agent` service mounts the host Docker socket (`/var/run/docker.sock`) so it can start
and stop real containers. On Windows/macOS Docker Desktop exposes this path to Linux containers.
Set `NODE_ID` per host when running multiple agents.

**Host port already in use?** If another app holds a port the stack wants (for example a sibling
project on `9000`), add a local `docker-compose.override.yml` that remaps only that service's
published port. The override file is git-ignored, so it never affects other machines:

```yaml
services:
  control-room:
    ports: !override
      - "9002:9000"
```

## Docker images

Every service uses the same **multi-stage workspace build** (see
`services/control-room/Dockerfile`): builder stage compiles `shared` then the service; runtime stage
copies only `dist/` + production deps. Build context is always the **repo root**.

The image builds everything itself, so the build context leaves out what a working tree collects:
`.dockerignore` (and `dashboard/.dockerignore`, whose context is that directory) excludes
`node_modules`, `dist`, `.env` files, local databases, `.git` and `.claude` (#396). Without it a
local build copied the host's build output in — a community image built after `npm run build`
contained, and started, the billing bridge. A new top-level directory with local state belongs there.

Every image builds on **Node 24**, the current LTS (#432); CI and the release workflow test on the
same version. They ran Node 18 until it had been out of support for a year and a half. When the LTS
changes, move the `FROM` lines and the workflows' `node-version` together.

The **Orchestrator** image is based on Debian slim (not Alpine) with `openssl` installed, because
Prisma's query/schema engines require OpenSSL and do not run on Alpine/musl. It does **not** migrate
its own database (#192): each Dockerfile with a database has a second target, `migrate`
(`docker build --target migrate`), published as `orchestrator-migrate` / `billing-bridge-migrate`.
It holds the Prisma CLI, applies the migrations and exits; the compose files run it before the
service on every `up`, and the service refuses to start while a migration is missing. Leaving the CLI,
its schema engine and the old image's download caches out made each runtime image about 170 MB
smaller ([images.md](images.md#migrations-run-in-their-own-image-192)). The **dashboard** builds to static assets served
by nginx, which reverse-proxies `/api` to the Orchestrator.

### Disk writes

The stack runs on someone's own machine, often on an SSD, all day — so it avoids writing what it does
not need to keep:

- **Container logs are capped** at 10 MB × 3 files. Every compose file defines one `x-logging` anchor
  and every service uses it (`deploy/bundles.test.ts` fails a service added without it). Game server
  containers get the same cap from the node agent (`services/node-agent/src/logConfig.ts`), unless the
  Docker daemon's default log driver is something other than `json-file` — then the operator's choice
  stands.
- **Heartbeats stay off disk**: the broker gets them non-persistent with a 10 s expiry, and the
  Orchestrator writes a node's row once a minute instead of every second
  ([architecture.md](architecture.md#persistence)).
- **SQLite runs in WAL mode.** The orchestrator volume holds `orchestrator.db` plus `orchestrator.db-wal`
  and `orchestrator.db-shm`; to copy the database as a file, stop the orchestrator first or copy all three.

## Running nodes on other machines (remote / multi-node)

NexusInfra is designed for this: a **Node Agent is just a process that connects to the shared broker
and drives its local Docker daemon**. To add another machine (a Linux server, a second desktop, etc.)
as a managed node:

1. Run a Node Agent on that machine (any OS with Docker — the agent is Node.js + dockerode).
2. Point its `RABBITMQ_URL` at the **central broker** (the one the Orchestrator/Control Room use) and
   give it a unique `NODE_ID`. Set the same `FINVAULT_MESSAGE_KEY`.
3. It registers automatically via heartbeats; the Orchestrator then places deployments on it using the
   same least-loaded selection. Commands are addressed by `nodeId`, so each agent only runs its own.

The control plane (Orchestrator, Control Room, dashboard) can stay on one host (e.g. this desktop
alongside FinVault) while agents run anywhere. Practical caveats for a real multi-machine setup:

- **Networking & security:** the broker must be reachable from each node, over authenticated, ideally
  TLS-secured AMQP — do **not** expose `guest/guest` beyond localhost. This is Phase 5 hardening.
- **Published ports are per-node:** a container's published port lives on *that node's* host, so you
  reach a deployed server at that node's IP:port — or by a domain, through the entry nodes' reverse proxy.

### The built-in reverse proxy

Each node can run a Traefik that its agent manages, set on the panel's **Proxy** tab (administrators), which
also lists every domain in the cluster and where it answers:

- **Entry node** — takes the web traffic for every domain in the cluster, on ports 80 and 443. Point
  your domains' DNS (or your router's port forward) here. Usually one node; more than one works, and
  each answers for every domain.
- **Internal** — serves only its own servers, to the entry nodes, on its forwarding port (8480).
- **Off** — no proxy. Its servers' domains are kept, but nothing answers for them.

A node with a proxy is reached at its **LAN address**: the entry nodes send to it there, and an entry
node's address is the only one the other proxies let in. The panel finds it itself, every few minutes,
so a machine whose address changes is followed: the address in the node's agent link when that is an
IP, otherwise the address the machine itself uses on its network (the agent asks a short-lived helper
container on the host's network). Type one on the Proxy tab only to override that — for a machine with
several networks whose default route is not the LAN. Give a server a domain on the Proxy tab or in the server's own Settings tab; it is
reached wherever the server runs, so a server that moves keeps its domain and DNS. The server's port
does not have to be published; the proxy on its node reaches it over a network the two share. The New
Deployment wizard therefore asks for a domain instead of a port once a proxy runs, and a server's Domains
card offers to close a port that still goes around the proxy.
Adding a domain asks only its name, then which server and port it goes to; it answers on :80 HTTP and
:443 HTTPS. Open a domain and the **+** beside its name adds a line for another entry port, HTTP or HTTPS, to the same or another server (say an API on :9000). Every entry node opens the ports
the routes use, and opening a new one restarts their proxies, so all domains drop for a second or two;
forward it on your router too if it should be reached from outside.

**Minecraft Java by domain.** A Minecraft client says which name it was told to connect to, so servers with
a domain share one port (`PROXY_GAME_PORT`, default 25565, on every node that has one) and publish none of
their own. Connecting by bare address is refused. The port is taken only while a domain needs it, and not
while any server on that node publishes it: close it on that server's Domains card, then stop and start the
server. Forward the port on your router for players outside the LAN. Two things to know: the server sees the
proxy's address for every player, so **do not use IP bans** there; and an update that changes the game router
itself disconnects players once. No other game says which name was typed: those keep a published port, and a
domain is only a nicer way to write the address (`name:port`).

Ports on the agent: `PROXY_HTTP_PORT` / `PROXY_HTTPS_PORT` (default 80/443, an entry node only — set
others while an existing proxy still holds them) and `PROXY_FORWARD_PORT` (default 8480, every node with
a proxy). The nodes must reach one another's forwarding port over the LAN; a node behind NAT (its agent
dials in) cannot be reached by the entry nodes, so only it can answer for its own servers, and only as an
entry node. Routes are LAN only unless unticked; what counts as the LAN is a setting of each entry node
(the private ranges by default). The proxy answers on IPv4 only, so give its domains an A record and no AAAA. HTTPS uses Traefik's self-signed certificate for now. Community edition
only, and administrators only. What it does and does not trust: [security.md](security.md).

The agent pulls `traefik:v3.8.0` the first time; a node without access to Docker Hub needs that image
loaded by hand. Each routed server uses one more Docker network on its node, and so one more subnet from
the daemon's default pools (about 30 on a stock daemon, shared with the database networks).
- Multi-node placement is tracked as roadmap item #21.

## Putting it behind TLS (#245)

**Everything the stack speaks is plain HTTP.** The login that carries a password, the JWT on every
request afterwards, the WebSocket that opens a root shell inside a container — all of it, in the
clear. On a LAN you control that is a considered risk. The moment any of it crosses a network you do
not control, it is somebody else's session.

Nothing in the stack terminates TLS itself, deliberately: certificate renewal, HSTS and cipher choice
are a reverse proxy's job, and every host already has one it prefers. Put the panel behind one and
publish nothing else.

An agent can sit behind TLS too (an `https://` agent URL, e.g. NexusFleet's Caddy in front of each
agent); with a certificate from a CA of your own, give the orchestrator that CA with
`NODE_EXTRA_CA_CERTS` ([security.md](security.md#agents-behind-tls-with-a-ca-of-your-own-581)).

### What to expose, and what not to

| Service | Expose? |
|---|---|
| dashboard `8095` | Yes — behind the proxy, as the only public entry point |
| orchestrator `9200` | No. The dashboard's nginx reaches it on the internal network |
| orchestrator `2022` (SFTP, #235) | Yes, if you want SFTP — **directly**, not through the HTTP proxy: it is SSH, which carries its own encryption. Remove it and `SFTP_PORT` to turn SFTP off |
| gateway `9400` | Only if you use it as the entry point instead of the dashboard |
| node-agent `9100` | **Never.** It starts containers and opens shells; see [images.md](images.md) |
| control-room `9000`, billing-bridge `9300` | No |
| grafana `3000` (the `monitoring` profile, #355) | Behind the proxy if at all — it holds a password of its own. Prometheus is never published |
| RabbitMQ `5672` / `15672` | Not to the internet. `5672` only to the machines that run node agents, with a user of your own (#409). The management UI never — it ships with `guest/guest` |

The release bundles already follow this table (#392): they publish the dashboard, SFTP and the gateway
(`DASHBOARD_PORT`, `SFTP_PUBLIC_PORT`, `GATEWAY_PORT`), bind the orchestrator and the broker to
`127.0.0.1` (`ORCHESTRATOR_PORT`; `BROKER_BIND`/`BROKER_PORT`, widened for agents on other machines)
and do not publish the Control Room at all. The dev compose file at the repo root
still publishes everything, for poking at services directly. For an exposed host, bind whatever you
are not proxying to localhost so a stray firewall rule cannot turn it into an entry point.

### Caddy

Caddy is the shortest path: it obtains and renews a certificate on its own, provided the domain
resolves to the host and ports 80 and 443 reach it.

```caddyfile
panel.example.com {
    reverse_proxy localhost:8095
}
```

That is the whole file. The WebSocket used by the terminal is upgraded automatically — no extra
configuration, which is the usual reason a panel's console works everywhere except behind a proxy.

### nginx

```nginx
server {
    listen 443 ssl http2;
    server_name panel.example.com;

    ssl_certificate     /etc/letsencrypt/live/panel.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/panel.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8095;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # The terminal (#71) is a WebSocket. Without these two the console fails
        # to connect while every other page works, which is a confusing way to
        # discover the proxy is misconfigured.
        proxy_set_header Upgrade    $http_upgrade;
        proxy_set_header Connection "upgrade";

        # A shell session is idle whenever nobody is typing. The default 60s read
        # timeout closes it mid-use.
        proxy_read_timeout 3600s;
    }
}

server {
    listen 80;
    server_name panel.example.com;
    return 301 https://$host$request_uri;
}
```

### Getting the client's real address

Rate limiting (#225) keys on the caller's IP, and behind a proxy every request appears to come from
the proxy — so one address would carry everyone's budget and lock the whole installation out
together. `TRUST_PROXY` tells the orchestrator how many proxies to believe `X-Forwarded-For` from, and
make sure each one sets that header.

Count the hops: the release bundles already default to `1` — the dashboard's own nginx — and the
all-in-one image trusts its internal nginx itself (#401). **Put Caddy or nginx in front of a bundle
and it is `2`**; with `1` every request would appear to come from your proxy again.

Only do this behind a proxy you control. `X-Forwarded-For` is a request header like any other: if the
orchestrator is reachable directly, a caller can set it themselves and choose which bucket to spend.

### Before you expose anything

- Set `ADMIN_PASSWORD` to something generated, not the one in the example file.
- Confirm `JWT_SECRET` and `INTERNAL_API_TOKEN` are not the defaults — the installer generates both
  (#191); a hand-assembled stack may not have.
- Check that only the proxy's ports answer from outside: `ss -tlnp` on the host, then try one of the
  service ports from another machine.
- Community edition refuses self-registration, so the only accounts are the ones you create. Hosted
  does not — that is the point of it, but it means the registration form is public.

## Monitoring (#355)

Every service serves Prometheus metrics at `/metrics` (#246). The compose files — the dev one and both
release bundles — carry a **`monitoring` profile** that runs Prometheus and Grafana against them, with
the NexusInfra dashboard provisioned:

```bash
# in .env: GRAFANA_ADMIN_PASSWORD=<something real>   (Grafana will not start without it)
docker compose --profile monitoring up -d
```

Grafana is on `GRAFANA_PORT` (default 3000); the dashboard is its home page. It answers:

- **Is everything up** — a scrape status per service, servers running, healthy nodes, dead letters.
- **Servers and nodes** — by status and health, and what each node's Docker actually holds.
- **Traffic** — requests and 5xx per service and route pattern, the five slowest routes (p95), and
  the gateway's outcomes, refusals included.
- **Events and delivery** — publishes the broker never took, the agent's outbox, lifecycle reports,
  containers that stopped or came back on their own, and notification outcomes.
- **Processes** — memory per service, and which version each is running.

Without the profile nothing changes: neither service exists, and nothing is required.

**`METRICS_TOKEN`.** Set it in `.env` and every service's `/metrics` wants it, and Prometheus sends it.
The token is written to a file inside the Prometheus container when it starts; it is never in a
configuration file. Set it whenever the orchestrator or gateway port can be reached from outside — the
dashboard's `/api` proxy reaches the orchestrator's `/metrics` too.

The configuration lives in `deploy/monitoring/` and ships in the release archive beside both bundles.
The billing bridge's scrape job is a separate file that only the hosted stack mounts, so a community
dashboard never shows a service that is always down. `deploy/monitoring.test.ts` fails when a panel
queries a metric no service registers: a renamed metric would otherwise just leave a panel saying *No
data*, and people learn to ignore that.

## GPU monitoring

The panel shows a node's NVIDIA GPUs — each card's utilisation, memory and temperature, live and in the
node's history — when that node's agent can see them. It cannot by default: giving a container a GPU
needs the NVIDIA driver and the NVIDIA Container Toolkit on the host, and with the request but no
toolkit Docker refuses to start the agent. So it is an override, `docker-compose.gpu.yml` in both
bundles, switched on from `.env`:

```bash
# in .env (the installer adds this when it finds a GPU and the toolkit; ";" instead of ":" on Windows)
COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml
docker compose up -d
```

`COMPOSE_FILE` is read by every `docker compose` command in the folder, so upgrades and restarts keep
the GPU without anyone remembering a second `-f`. The override asks only for the `utility` capability —
what `nvidia-smi` needs to read the cards. The agent runs no GPU work, and servers get no GPU from it.
In the dev stack, add the community override by hand:
`docker compose -f docker-compose.yml -f deploy/community/docker-compose.gpu.yml up -d node-agent`.
A machine added with `docker run` takes `--gpus 'all,capabilities=utility'` instead (see
[images.md](images.md#adding-a-machine)). On Windows, Docker Desktop passes GPUs through only on its
WSL 2 backend. AMD and Intel GPUs are not reported yet.

## PostgreSQL

**SQLite is the default** and the right choice for most installations: a file in the service's
volume, nothing else to run, backed up by copying it. **PostgreSQL** (#241) is supported for when you
want the database on a server you already run, managed backups, or to stop depending on a file on the
orchestrator's disk. Both are fully supported and tested in CI — every repository behaviour that
needs a real database runs against both.

It is not a scaling switch. The orchestrator keeps some coordination in process (the migration lock,
the schedule runner, the notification drain), so it still runs as a single instance either way.

### A new installation on PostgreSQL

In the release bundle's `.env`:

```sh
POSTGRES_PASSWORD=<a long random value>
ORCHESTRATOR_DATABASE_URL=postgresql://nexusinfra:<that value>@postgres:5432/nexusinfra
# hosted only — its own schema in the same database:
BILLING_DATABASE_URL=postgresql://nexusinfra:<that value>@postgres:5432/nexusinfra?schema=billing
```

then `docker compose --profile postgres up -d`. An external server works the same way: point the URLs
at it and leave the profile off. The `-migrate` services create the tables before the services start;
with the profile on they wait for PostgreSQL to report healthy first.

### Moving an existing installation

The migrations create the tables, empty but for the built-in platform roles and the default role they
seed; the data is copied by `scripts/sqlite-to-postgres.mjs`, which copies every table in dependency
order, checks the row counts, and refuses a target that already has data. Those seeded rows are the
one exception: when every other table is empty they are replaced by the installation's own roles, edits
included. With the bundle:

```sh
docker compose stop orchestrator billing-bridge            # nothing may write during the copy
docker compose --profile postgres up -d postgres
docker compose run --rm --no-deps orchestrator-migrate \
  node ../../scripts/sqlite-to-postgres.mjs . \
  --from file:/data/orchestrator.db --to "$ORCHESTRATOR_DATABASE_URL"
# hosted: the same with billing-bridge-migrate, from file:/data/billing.db to $BILLING_DATABASE_URL
```

Then set the `*_DATABASE_URL` values in `.env` and `docker compose --profile postgres up -d`. The
SQLite files stay in their volumes untouched — going back is unsetting the variables.

### Changing the schema

Each service carries two schemas and two sets of migrations, because Prisma fixes the provider when a
client is generated:

1. Edit `prisma/schema.prisma` (the SQLite one — the source).
2. `npm run db:sync-postgres` regenerates `prisma/postgres/schema.prisma` from it.
3. Add a migration for each: `npx prisma migrate dev` (SQLite) and
   `npx prisma migrate dev --schema prisma/postgres/schema.prisma` against a PostgreSQL `DATABASE_URL`.

CI holds you to it: a unit test fails when the PostgreSQL schema is out of date or the SQLite
migrations do not produce the schema, and the integration job replays the PostgreSQL migrations into a
real server and fails on any difference.

## Combined deployment with FinVault

Both platforms must share one broker. Started side by side unchanged they do not: each compose file
starts its own RabbitMQ on the host's `5672` and `15672`, so the second stack fails to start, and a
top-up published on one broker never reaches the other. `docker-compose.finvault.yml` is the overlay
that runs NexusInfra's **hosted** edition on FinVault's broker, from source:

1. **FinVault first.** In the FinVault repository, set `NEXUSINFRA_MERCHANT_EMAIL` in its `.env` to an
   existing FinVault account (the seeded `admin@finvault.com` works) — that account receives what
   customers pay, and with it empty FinVault ignores every top-up. Then `docker compose up -d --build`.
2. **The same message key on both sides.** `FINVAULT_MESSAGE_KEY` must be identical in both `.env`
   files (empty on both is fine for local development: payloads then travel in plain text).
3. **NexusInfra on top:**
   `docker compose -f docker-compose.yml -f docker-compose.finvault.yml up -d --build`.
   The overlay drops NexusInfra's broker, points every service at FinVault's (published on the host's
   `5672`, reached as `host.docker.internal`) and builds and runs the hosted edition — no
   `NEXUS_EDITION` in `.env` needed.
4. **A customer who exists in both.** A top-up names its payer by email (#351), so sign up in the
   panel (`http://localhost:8095`) with an address that has a FinVault account — the seeded
   `test@finvault.com`, for instance. When the installation can send mail, confirm the address first
   (#367).
5. **Top up** on the Billing page; the payment request appears in the FinVault apps, and approving it
   credits the balance.

The overlay does not join FinVault's Docker network on purpose: FinVault has a service called
`gateway` too, and its account service calls `http://gateway:8000` — two containers behind that name
would break FinVault. The two stacks' other published ports do not overlap (FinVault: `3000`,
`8000`–`8003`, `8888`; NexusInfra: `8095`, `9000`–`9400`). Both stacks assert the same exchanges
idempotently, so once FinVault's broker is up the order of the rest does not matter.

## Releases & editions (#179)

NexusInfra ships as **two products from one codebase**, selected by `NEXUS_EDITION`:

| | **Community** | **Hosted** |
|---|---|---|
| For | anyone self-hosting the panel on their own machines | the public/portfolio instance |
| Sign-up | administrator creates accounts | customers register themselves |
| Billing, FinVault, quotas | off | on (adds the Billing Bridge) |

Tagging `vX.Y.Z` runs `.github/workflows/release.yml`, which re-runs the full suite in both editions
and then publishes to GHCR:

```
ghcr.io/tombomeke-studios/nexusinfra/<service>:X.Y.Z-community   (+ a moving :community)
ghcr.io/tombomeke-studios/nexusinfra/<service>:X.Y.Z-hosted      (+ a moving :hosted)
ghcr.io/tombomeke-studios/nexusinfra/dashboard:X.Y.Z             (+ :latest)
```

**The tag decides the edition, and nothing else has to.** Each image carries a stamp recording the
edition it was built for, and that stamp outranks the environment: pulling `:hosted` is enough, with
nothing to declare afterwards. A service asked to run as the edition it was not built for **exits**
with a message naming both — the community images do not contain the hosted code, so starting anyway
would mean a half-enabled billing system rather than a working one. Running from source is
unaffected: with no stamp, `NEXUS_EDITION` decides as it always has.

**The community build genuinely does not contain the hosted code.** This matters most for the
dashboard, which is served to a browser: every hosted-only module is aliased to a stub at build time (`dashboard/editionStubs.ts`, matched on
the import as written, #393) and the billing routes are compiled out — each alone keeps the code
out — and the image build runs `verify-edition.mjs` against the built bundle so a
regression fails the build instead of shipping quietly. `billing-bridge` is built for hosted only —
a community build of it would be a build of nothing.

*A note on size:* excluding that code saves roughly 5 KB of a 288 KB bundle. It is worth doing for
open-core integrity — self-hosters receive only code they can run — not for image size. Measured, the
application is about 0.1% of what ships; the weight is the base images and Prisma (#192).

Services also report their `version` and *resolved* `edition` from `GET /health`, which is the fastest
way to confirm a running container is what you think it is.

### Updating an installation, and checking it worked (#447)

An update is two things, and missing either one looks the same from the outside — "the new features
are not there":

1. **New images.** `docker compose pull && docker compose up -d`. A moving tag (`:hosted`) only moves
   when a release is published; until then a pull fetches the release you already have.
2. **The new compose file and `.env` settings.** A feature that needs configuration needs its variable
   passed to the container, and the compose file of an older release does not pass variables that did
   not exist yet. Copy the new release's `docker-compose.yml`, and compare your `.env` with its
   `.env.example`.

Then open **System** in the panel (platform administrators). It lists every part with the release it
runs — the panel in your browser, the orchestrator, the Control Room, the Billing Bridge and every
node's agent — warns when they disagree, and shows each optional feature as on, off or needing
attention, with the names of the settings that control it. It never shows a value. A browser tab left
open across an update says so itself: the panel offers a reload when the server runs a newer release
than the page.

Per-image configuration — ports, environment, volumes — is in [images.md](images.md), which is the
reference for building a stack without the installer.

### The release archive

Each release attaches **one** archive, `nexusinfra-X.Y.Z.zip` (and a `.tar.gz`), containing both
edition bundles and an installer:

```
nexusinfra-X.Y.Z/
  install.sh · install.ps1   ask which edition, generate secrets, write .env, start
  README.md                  which edition to choose and why
  community/                 compose + .env.example + README, pinned to this release
  hosted/                    the same, plus billing-bridge
```

Choosing an edition is a question the installer asks, not a download you have to get right
beforehand. Neither bundle needs a checkout of this repository. Both are pinned to the exact release
they shipped with, so an old archive keeps installing the same thing.

This differs from the repo-root `docker-compose.yml`, which **builds from source** and is for
development.

## CI/CD

- `.github/workflows/ci.yml`: npm ci → build → lint → test, on PRs and pushes to
  `dev` / `staging` / `main`. The suite runs **twice** — once as `community` (the default) and once
  with `NEXUS_EDITION=hosted` — because billing routes, plan quotas and signup policy only execute
  in the hosted edition and would otherwise ship untested.
- The same workflow's **integration** job (#242) runs `npm run test:integration` against a RabbitMQ
  service container and a real SQLite database through Prisma: bindings, payload encryption on the
  wire, dead-lettering, every migration from an empty file, unique-index races, and the full
  command → agent → report loop. It sets `REQUIRE_BROKER`, so a job that lost its broker fails
  instead of skipping. Locally: `RABBITMQ_URL=amqp://guest:guest@localhost:5672 npm run test:integration`
- The **images** job builds the orchestrator, gateway, control-room and node-agent images and starts
  each one, which must answer `/health` within a minute. The images run their own Node (18) with
  production dependencies only, so a dependency that needs a newer Node passes every test and still
  crashes the image at start — undici 7 did exactly that to the orchestrator (#416).
  (the broker suites skip without it; the database suite always runs).
- Releases: merges reach `main` only via `staging`; tag `vX.Y.Z` after each main merge
  (see CLAUDE.md branch strategy).
