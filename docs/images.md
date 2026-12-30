# Image reference

Everything needed to assemble a NexusInfra stack by hand, without running an installer.

The installer in the release archive is a convenience, not the supported path — plenty of people
would rather write their own Compose file, point services at a broker they already run, put their own
reverse proxy in front, or spread agents across several machines. This page is for them.

---

## The all-in-one image

If you would rather not assemble anything, there is one image per edition containing the whole stack —
orchestrator, node agent, control room, gateway, nginx with the dashboard, and a broker — supervised
inside a single container.

```bash
docker run -d \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v nexusinfra:/data \
  -p 8095:80 -p 2022:2022 \
  --add-host=host.docker.internal:host-gateway \
  ghcr.io/tombomeke-studios/nexusinfra-community
```

No tag needed, no configuration required. On first start it generates an administrator password and
the secrets (`JWT_SECRET`, `INTERNAL_API_TOKEN` and `SECRETS_KEY`, which encrypts stored registry
logins), prints the credentials once, and keeps them in the volume. A volume from before `SECRETS_KEY`
gets one on its next start. Supply any of `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `JWT_SECRET`,
`INTERNAL_API_TOKEN` or `SECRETS_KEY` and yours are used instead.

Replace `community` with `hosted` for the multi-tenant edition; that one also expects
`FINVAULT_MESSAGE_KEY`.

| | |
|---|---|
| Image | `ghcr.io/tombomeke-studios/nexusinfra-community` · `nexusinfra-hosted` |
| Volume | `/data` — databases, backups, broker state and the generated secrets |
| Ports | 80 (the panel) · 2022 (SFTP to server files, #235 — `SFTP_PORT=off` turns it off; set `SFTP_PUBLIC_PORT` when you publish it on another port) |
| Needs | the Docker socket |

**Using a broker you already run:** set `RABBITMQ_URL` and the built-in one is not started. The
hosted edition needs this to share FinVault's broker.

### What it deliberately cannot do

It is one machine. That covers most self-hosting, and it is an honest limit rather than a temporary
one:

- **A second host runs the standalone `nexusinfra/node-agent` image**, pointed at this container's
  broker. The all-in-one cannot spread itself across machines.
- **You cannot restart one service without the others.** Everything shares a container lifecycle.
- **Logs are interleaved**, prefixed per service but in one stream.
- **It is larger than any single component image**, because it contains all of them plus a broker.

For multi-node, an existing broker, an existing reverse proxy, or independent restarts, use the
component images below.

---

## The six images

```
ghcr.io/tombomeke-studios/nexusinfra/<service>:<version>-<edition>
```

`<edition>` is `community` or `hosted`; moving `:community` and `:hosted` tags track the latest of
each. **The image decides its own edition** — there is no variable to set, and a service asked to run
as the edition it was not built for exits rather than starting in a half-configured state.

| Image | Runs | Port | Purpose |
|---|---|---|---|
| `nexusinfra/orchestrator` | once | 9200 · 2022 (SFTP) | Accounts, authorization, deployments, teams, schedules, SFTP. Owns the database. |
| `nexusinfra/node-agent` | **once per Docker host** | 9100 | Container lifecycle, logs, stats, files, exec, terminal, databases, backups. |
| `nexusinfra/control-room` | once | 9000 | Heartbeat monitoring, health status, uptime. |
| `nexusinfra/gateway` | once | 9400 | External entry point: CORS, rate limiting, JWT validation, reverse proxy. |
| `nexusinfra/dashboard` | once | 80 | The web panel, served by nginx. |
| `nexusinfra/billing-bridge` | once, **hosted only** | 9300 | Usage metering, credit wallet, monthly cycle, FinVault top-ups. |
| `nexusinfra/orchestrator-migrate` | before every orchestrator start | — | Applies the orchestrator's database migrations, then exits (#192). |
| `nexusinfra/billing-bridge-migrate` | before every billing-bridge start, **hosted only** | — | The same for the billing bridge. |

You also need a **RabbitMQ** broker (`rabbitmq:3-management-alpine` is fine). Every service reports
its version and resolved edition on `GET /health`, which is the quickest way to confirm a container is
what you think it is.

### Migrations run in their own image (#192)

The orchestrator and the billing bridge do not migrate their databases themselves. Each has a
`-migrate` image that applies the migrations and exits; it takes the same `DATABASE_URL` and the same
`/data` volume as its service, and nothing else. Run it **before** the service on every start and on
every upgrade — in Compose, as a service the other one depends on with
`condition: service_completed_successfully`, as below and as both bundles do.

A service started without it **refuses to start**, and says which migrations are missing: it reads the
table Prisma keeps of what it applied and compares it with the migrations in the image. A database
newer than the image, after a rollback, only logs a warning.

Why: the Prisma CLI and its schema engine are only needed for migrating. Kept out of the service
images, they leave the orchestrator and billing bridge about 170 MB smaller each (about 60 MB of
it is the CLI; the rest are download caches the old image kept).

The `-migrate` image is also where `scripts/sqlite-to-postgres.mjs` runs
([deployment.md](deployment.md#moving-an-existing-installation)).

### What runs where

Only the **node agent** is per-machine. The other five are a control plane and run once for the whole
installation, on whichever host you like. To add capacity, run another agent with a distinct
`NODE_ID` pointed at the same broker; it registers itself and the scheduler starts placing servers on
it. Nothing else changes.

---

## Configuration

### Shared by every service

| Variable | Required | Notes |
|---|---|---|
| `RABBITMQ_URL` | yes | e.g. `amqp://user:pass@rabbitmq:5672`. Point this at your own broker if you have one. |
| `FINVAULT_MESSAGE_KEY` | hosted | Derives the AES-256-GCM key for event payloads. **Must be identical to FinVault's**, or neither platform can read the other's events. Optional in community. |
| `PORT` | no | Overrides the default in the table above. |
| `NEXUS_EDITION` | no | Ignored in a released image; the image's own edition wins. Only meaningful when running from source. |
| `METRICS_TOKEN` | no | Protects `GET /metrics` (#246) with `Authorization: Bearer <token>`. Open when unset — the numbers are aggregates with no names or ids — but **set it on the orchestrator and gateway**, whose ports are public (the dashboard's `/api` proxy reaches the orchestrator's `/metrics` too). |

Ready-made Prometheus + Grafana with a dashboard: the `monitoring` compose profile, see [deployment.md](deployment.md#monitoring-355).

Every service serves **Prometheus metrics** at `GET /metrics` (text format 0.0.4): request counts
and durations by route pattern, `nexusinfra_build_info`, process memory and uptime, plus what is
particular to it — see [architecture.md](architecture.md#metrics-246). A scrape config:

```yaml
scrape_configs:
  - job_name: nexusinfra
    authorization: { credentials: <METRICS_TOKEN> }
    static_configs:
      - targets: ['orchestrator:9200', 'control-room:9000', 'gateway:9400', 'node-agent:9100', 'billing-bridge:9300']
```

### `orchestrator`

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | `file:/data/orchestrator.db` (SQLite — mount a volume at `/data`), or `postgresql://user:pass@host:5432/db` (#241). Give `orchestrator-migrate` the same value: it applies the migrations, and the orchestrator will not start until it has ([above](#migrations-run-in-their-own-image-192)). See [deployment.md](deployment.md#postgresql). |
| `JWT_SECRET` | yes | Signs login tokens. Anyone holding it can mint a token for any account — use 32 random bytes. |
| `INTERNAL_API_TOKEN` | yes | Shared secret for reaching the node agent. Must match the agents'. |
| `SECRETS_KEY` | no | Seals the nodes' own agent tokens (#582, both editions; unset: no node can get one). Community: also encrypts the private registry logins the panel stores ([security.md](security.md#stored-secrets-secrets_key)) — 32 random bytes as 64 hex characters or base64 (`openssl rand -hex 32`). Unset or invalid turns private registries off, and the System page says so. **Keep it with your backups**: without it the stored logins cannot be opened and have to be typed again. |
| `SECRETS_KEY_PREVIOUS` | no | Mid-rotation only: the key being retired. At start the orchestrator seals every login still under it with `SECRETS_KEY`; remove it after that restart. |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | yes | The administrator seeded on first start. A warning is logged on every start while the default password is in place. |
| `REQUIRE_TOTP` | no | `true` requires a second factor of every account (#229). Un-enrolled accounts can still sign in, but reach only enrolment — refusing the login would lock out everyone the moment it is switched on. |
| `TOTP_REMEMBER_DAYS` | no | How long "Remember this device" lets a browser skip the 2FA code: `1`–`7` days, `0` hides the box, unset is `7`. Never above 7; lowering it shortens devices already remembered. The password is always asked. |
| `NODE_AGENT_URL` | no | Single-node fallback. Multi-node setups learn each agent's address from its heartbeat. |
| `CONTROL_ROOM_URL` | no | For surfacing platform health in the panel. |
| `TRUST_PROXY` | no | Number of proxies in front: `1` for the dashboard's own nginx (the bundles' default, #401), `2` with a reverse proxy in front of that ([deployment.md](deployment.md#putting-it-behind-tls-245)). Makes per-IP rate limiting measure the caller rather than the proxy. Leave unset unless only the proxy can reach this process — `X-Forwarded-For` is caller-supplied. |
| `BILLING_BRIDGE_URL` | hosted | Where plan-quota checks go. |
| `FINVAULT_URL` | no | Hosted: FinVault's address, linked from the Billing page (#435). Only `http(s)://`. |
| `BILLING_TEST_TOOLS` | no | **Temporary, test installations only** (#439). `true` on the orchestrator *and* the billing bridge turns on the Customers page's test tools: move billing time forward, give one account its own free hours and hourly rate. Off by default; never with real customers. |
| `FINVAULT_MERCHANT_NAME` / `FINVAULT_MERCHANT_IBAN` | no | Hosted: the payee a top-up's EPC QR code names (#436) — copy them from FinVault's merchant account (`NEXUSINFRA_MERCHANT_EMAIL` there). Both public on purpose: the QR prints them. Without both, a top-up has no QR. |
| `MAX_UPLOAD_BYTES` | no | Largest file upload through the panel, default `64mb`. The only limit: the dashboard's nginx sets none of its own (#389). Set the same value on the node agent. |
| `FLEET_RUNNER_URL` | no | NexusFleet's runner, e.g. `http://nexusfleet-runner:9500` (the bundles' `fleet` profile, #522). Set, the New node form can install a machine over SSH ([Adding a machine](#installing-it-from-the-panel-with-nexusfleet)); unset, it only registers a record. Only `http(s)://`. |
| `NODE_EXTRA_CA_CERTS` | no | A PEM file of extra CAs the orchestrator trusts beside Node's public ones (#581) — for agents behind a TLS proxy whose certificate comes from a CA of your own, such as NexusFleet's (`https://` agent URLs; [security.md](security.md#agents-behind-tls-with-a-ca-of-your-own-581)). The compose files mount `./certs` (or `EXTRA_CA_CERTS_DIR`) read-only at `/certs`, so: `NODE_EXTRA_CA_CERTS=/certs/nexusfleet-ca.pem`. Read once at start. Unset changes nothing. |
| `MAX_ARCHIVE_BYTES` | no | Largest folder upload (a site's files, sent as one tar), in bytes; default 256 MB. Streamed, not held in memory. Set the same value on the node agent, which enforces it again. |
| `SMTP_URL` | no | Turns on **email notifications** (#236), e.g. `smtps://user:pass@smtp.example.com:465` or `smtp://user:pass@mail.local:587` (STARTTLS when offered). Unset means webhooks only, and the panel says so. |
| `SMTP_FROM` | no | The sender, e.g. `NexusInfra <panel@example.com>`. |
| `PANEL_URL` | no | The panel's public address, e.g. `https://panel.example.com`. With `SMTP_URL`, turns on **password reset by email** (#344); the mailed link is built from this, never from the request. `GET /config` also gives it (`panelUrl`), so NexusFleet run on this server can tell nodes the public address instead of `localhost`. |
| `SFTP_PORT` | no | Turns on **SFTP to server files** (#235) on this port inside the container — the bundles use `2022`. Unset means off. It is raw TCP: publish the port directly, not through the dashboard's nginx or the gateway. |
| `SFTP_PUBLIC_PORT` | no | The port people connect to, shown on the Files tab, when you publish SFTP on a different one. Defaults to `SFTP_PORT`. |
| `SFTP_HOST_KEY_PATH` | with SFTP | Where the SFTP host key lives; generated on first start. Put it on the `/data` volume (`/data/sftp_host_ed25519_key`) — a key that changes on every upgrade makes every client warn about an attack. |

Volume: `/data` — the database, which also holds notifications waiting to be retried, and the SFTP host key. Back this up.
Optional bind mount: `/certs` (read-only) — CA certificates for `NODE_EXTRA_CA_CERTS`, never their keys.

### `nexusfleet-runner` (optional, NexusFleet's image)

Not built here: NexusFleet's container (`ghcr.io/tombomeke-studios/nexusfleet/runner`, overridable with
`NEXUSFLEET_RUNNER_IMAGE` in the bundles), in the bundles' `fleet` profile (#522). It listens on `9500` on the
compose network only — **never publish it**: it holds the SSH key the new machines trust.

| Variable | Required | Notes |
|---|---|---|
| `INTERNAL_API_TOKEN` | yes | The same as everywhere: the runner checks the orchestrator's calls with it, and the agents it installs get it. |
| `NEXUSFLEET_PANEL_URL` | yes | How the runner reaches the API, `http://orchestrator:9200` on the compose network. |
| `NEXUSFLEET_BROKER_HOST` / `BROKER_PORT` | yes | How a **new node** reaches the broker. The bundles default it to `BROKER_BIND`; set it yourself when that is `127.0.0.1` or `0.0.0.0`. |
| `RABBITMQ_USER` / `RABBITMQ_PASS` | yes | The broker user the agents use — not `guest`, which RabbitMQ refuses from another machine. |

Volume: `/data` — its SSH key, made at its first start. Keep it: a new key means adding it to every machine again.

### `node-agent`

| Variable | Required | Notes |
|---|---|---|
| `NODE_ID` | yes | Unique per host. |
| `INTERNAL_API_TOKEN` | yes | Must match the orchestrator's. |
| `INTERNAL_API_TOKEN_PREVIOUS` | no | Mid-rotation only: the token being retired, accepted beside the current one. See [security.md](security.md#rotating-the-internal-token). |
| `AGENT_TOKEN` | no | This node's own agent token (#582), from `POST /nodes/:id/agent-token`. Set, the agent accepts **only** this token — the shared `INTERNAL_API_TOKEN` no longer opens it ([security.md](security.md#an-agent-token-per-node-582)). Shorter than 32 characters stops the agent. Pass it in an env file (mode 600), never on a command line. Unset: the shared token, as before. |
| `REPORT_KEYS` | no | `node`: publish reports as `infra.server.started.<NODE_ID>` instead of `infra.server.started` (#604), so a broker user of this node's own can be held to them ([security.md](security.md#what-an-agent-needs-from-the-broker-583)). Only with an orchestrator whose `GET /config` lists `node-routing`; an older one does not read them. |
| `AGENT_URL` | no | How the orchestrator reaches this agent, advertised on its heartbeat. Defaults to `http://<hostname>:<PORT>`, which works on a Compose network; set it explicitly for anything else. Ignored with `AGENT_LINK_URL`. |
| `AGENT_LINK_URL` | no | Turns on the **agent link** (#416, [agent-link.md](agent-link.md)): the agent dials the control plane itself, e.g. `wss://panel.example.com/agent-link`, and is controlled over that connection — for a node behind NAT. Only `wss://`, unless the host is loopback or `AGENT_LINK_ALLOW_INSECURE=true`. Unset: a direct agent, as before. |
| `AGENT_LINK_TOKEN` | with a link URL | This node's link token, from `POST /nodes/:id/link-token`. Pass it in an env file, not on a command line. |
| `AGENT_LINK_ALLOW_INSECURE` | no | `true` allows a `ws://` link URL to a non-loopback host. For a lab network only: in clear text the link carries every file and shell on the node. |
| `BACKUP_DIR` | no | Where backup tarballs live. Defaults to `/var/lib/nexusinfra/backups`, which the image declares as a volume (#357): mount a **named** volume or a host directory there. Without a mount Docker gives each new container its own anonymous volume, so the backups of the previous container are left behind on upgrade. |
| `BACKUP_S3_BUCKET` | no | Turns on **off-site backups** (#232): every backup is also copied to this S3-compatible bucket (AWS, Backblaze B2, Wasabi, Cloudflare R2, a self-hosted store). Off unless the bucket and both keys are set. Restore and download fall back to it when the node's own copy is gone. |
| `BACKUP_S3_ACCESS_KEY_ID` / `BACKUP_S3_SECRET_ACCESS_KEY` | with a bucket | Credentials for the bucket. Give them access to that bucket (and prefix) only. |
| `BACKUP_S3_ENDPOINT` | no | Defaults to AWS for `BACKUP_S3_REGION`. Set it for anything else, e.g. `https://s3.eu-central-003.backblazeb2.com`. |
| `BACKUP_S3_REGION` | no | Default `us-east-1`. R2 wants `auto`. |
| `BACKUP_S3_PREFIX` | no | Key prefix inside the bucket, default `nexusinfra-backups/`, so one bucket can serve several installations. |
| `BACKUP_S3_PATH_STYLE` | no | `false` for virtual-hosted addressing (`bucket.endpoint`). Default is path-style, which self-hosted stores expect. |
| `DISK_PATH` | no | **Rarely needed.** Which filesystem to report disk usage for (#276). The agent works this out by itself: it asks Docker for its data root and measures that when it is readable, and otherwise measures its own root — which under overlay2 already reports the filesystem the Docker data sits on, because that is where the container's writable layer lives. Set this only when the disk you care about is somewhere else, e.g. volumes on a second drive mounted into the agent. A node that cannot measure at all reports nothing rather than zero. |
| `MAX_DOWNLOAD_BYTES` | no | Largest file one SFTP download may read, in bytes (#235); default 256 MB. The file is held in memory while it is sent. |
| `MAX_ARCHIVE_BYTES` · `MAX_ARCHIVE_ENTRIES` | no | Largest folder upload, in bytes of tar (default 256 MB), and most files and folders in one (default 10 000). Streamed through to Docker, never held whole. |
| `IMPORT_ROOT` | no | Enables importing existing server directories (#268). A path a person may point a new server at, so it runs against files already on this host. **Unset means the feature is off, which is the default.** Only a platform administrator may use it, and the agent refuses anything that does not resolve inside this root. Mount the same path into the agent container so it can see it. |
| `DATABASE_EXPOSE_ADDRESS` | no | Lets a platform administrator also expose a managed database on a port of **this one address** (#490), for a desktop tool — set the node's LAN address. Unset means none is exposed, which is the default: a database is reachable only from its own server, by name, on a network the two share. `0.0.0.0` and `::` are refused (every interface). The port comes from 30000–39999; a router forwarding it would make the database public. |
| `PROXY_HTTP_PORT` · `PROXY_HTTPS_PORT` | no | The host ports this node's reverse proxy (Traefik, run by the agent once an administrator makes the node an entry node in its Settings) takes web traffic on; default `80` and `443`. Set others to run it beside a proxy the machine already has. A port something else holds is reported to the panel. |
| `PROXY_FORWARD_PORT` | no | The host port the entry nodes reach this node's proxy on, for servers that run here; default `8480`. Every node with a proxy publishes it, answering only the entry nodes' addresses. Must differ from the two above. |
| `PROXY_GAME_PORT` | no | The host port Minecraft Java servers with a domain share; default `25565`. Taken only while a domain needs it, by a container made from this image. Must differ from the other proxy ports |
| `QUERY_HOST` | no | Where the agent reaches a server's **published** port to ask the game for its status — players, version, MOTD (#382). Defaults to `host.docker.internal` when that name resolves, otherwise `127.0.0.1`. Inside a container loopback is the container itself, so on Linux run the agent with `--add-host=host.docker.internal:host-gateway` (the bundles do); without it every game server reads *offline*. |

Requires the Docker socket: `-v /var/run/docker.sock:/var/run/docker.sock`.

**GPUs (optional).** The agent reports the host's NVIDIA GPUs — name, utilisation, memory, temperature —
when it can run `nvidia-smi`, and nothing otherwise. That takes the NVIDIA driver and the NVIDIA
Container Toolkit on the host, and a GPU handed to the container: `--gpus 'all,capabilities=utility'`
with `docker run`, or the bundles' `docker-compose.gpu.yml` override (the installer switches it on when
it finds both, see [installer.md](installer.md)). `utility` is all `nvidia-smi` needs; the agent runs no
GPU work, and this gives servers no GPU. Do not add it on a host without the toolkit: Docker refuses to
start the container.

> **Do not publish this port.** The agent's API starts containers and opens shells inside them. It is
> reached by the orchestrator over an internal network and guarded by `INTERNAL_API_TOKEN`; exposing
> it to a network turns that token into the only thing between an attacker and your Docker daemon.

### `gateway`

| Variable | Required | Notes |
|---|---|---|
| `ORCHESTRATOR_URL` | yes | The backend it proxies to. |
| `JWT_SECRET` | yes | Must match the orchestrator's — it validates the same tokens. |
| `RATE_LIMIT_PER_SEC` / `RATE_LIMIT_BURST` | no | Default 50 and 100 per client. |

### `billing-bridge` (hosted only)

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | `file:/data/billing.db` (mount a volume at `/data`), or PostgreSQL — its own schema if it shares the orchestrator's database, e.g. `postgresql://…/nexusinfra?schema=billing`. Give `billing-bridge-migrate` the same value ([above](#migrations-run-in-their-own-image-192)). |
| `INTERNAL_API_TOKEN` | yes | Must match the orchestrator's. The bridge serves only callers that hold it (#372); with different values every billing check fails — and they fail *open*, so nothing is enforced. |
| `INTERNAL_API_TOKEN_PREVIOUS` | no | Mid-rotation only: the token being retired, accepted beside the current one. See [security.md](security.md#rotating-the-internal-token). |
| `BILLING_WALLET_ID` | no | NexusInfra's receiver wallet id on top-up requests to FinVault. |
| `BILLING_TEST_TOOLS` | no | **Temporary, test installations only** (#439). `true` on the orchestrator *and* the billing bridge turns on the Customers page's test tools: move billing time forward, give one account its own free hours and hourly rate. Off by default; never with real customers. |
| `FINVAULT_MESSAGE_KEY` | yes | Must be FinVault's value exactly. A different key cannot decrypt anything: the log says so, the event is dead-lettered, and top-ups turn *Not confirmed* (#298). |
| `SETTLE_INTERVAL_MS` | no | How often running accounts are checked against their balance and suspended when it is used up (default `300000`, 5 min) (#365). The low-credit warning is checked on the same cadence. |
| `LOW_CREDIT_HOURS` | no | Warn an account once when its credit lasts fewer hours than this at its running servers' rate (default `24`) (#379). |
| `TOPUP_TIMEOUT_MS` | no | How long a top-up waits for FinVault before the panel shows it as not confirmed (default `1800000`, 30 min). A late confirmation is still credited. |

### `dashboard`

No configuration. It is built per edition and served by nginx, which proxies `/api` to a host named
`orchestrator` on the same network. The name is looked up through Docker's embedded DNS
(`127.0.0.11`) on each request rather than once at start (#403), so recreating the orchestrator does
not leave the panel answering 502 — which also means the network has to be a Docker one. If your orchestrator has a different name, put your own reverse
proxy in front or supply your own nginx configuration.

---

## A minimal stack

Enough to run, on one machine. Replace the placeholder secrets — the stack will start with anything,
which is exactly the problem.

```yaml
services:
  rabbitmq:
    image: rabbitmq:3-management-alpine
    volumes: [rabbitmq_data:/var/lib/rabbitmq]

  # Applies the database migrations and exits; the orchestrator waits for it.
  orchestrator-migrate:
    image: ghcr.io/tombomeke-studios/nexusinfra/orchestrator-migrate:community
    environment:
      DATABASE_URL: file:/data/orchestrator.db
    volumes: [orchestrator_data:/data]

  orchestrator:
    image: ghcr.io/tombomeke-studios/nexusinfra/orchestrator:community
    ports: ["9200:9200"]
    environment:
      RABBITMQ_URL: amqp://guest:guest@rabbitmq:5672
      DATABASE_URL: file:/data/orchestrator.db
      JWT_SECRET: ${JWT_SECRET:?}
      INTERNAL_API_TOKEN: ${INTERNAL_API_TOKEN:?}
      ADMIN_EMAIL: you@example.com
      ADMIN_PASSWORD: ${ADMIN_PASSWORD:?}
      NODE_AGENT_URL: http://node-agent:9100
    volumes: [orchestrator_data:/data]
    depends_on:
      rabbitmq:
        condition: service_started
      orchestrator-migrate:
        condition: service_completed_successfully

  node-agent:
    image: ghcr.io/tombomeke-studios/nexusinfra/node-agent:community
    environment:
      NODE_ID: node-local
      RABBITMQ_URL: amqp://guest:guest@rabbitmq:5672
      INTERNAL_API_TOKEN: ${INTERNAL_API_TOKEN:?}
      AGENT_URL: http://node-agent:9100
    extra_hosts: ["host.docker.internal:host-gateway"]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    depends_on: [rabbitmq]

  control-room:
    image: ghcr.io/tombomeke-studios/nexusinfra/control-room:community
    environment:
      RABBITMQ_URL: amqp://guest:guest@rabbitmq:5672
    depends_on: [rabbitmq]

  dashboard:
    image: ghcr.io/tombomeke-studios/nexusinfra/dashboard:community
    ports: ["8095:80"]
    depends_on: [orchestrator]

volumes:
  rabbitmq_data:
  orchestrator_data:
```

Docker keeps every container's log without a size limit by default; the release bundles cap each
service at 10 MB × 3 (`logging:` with `driver: json-file`, `max-size: '10m'`, `max-file: '3'`). Do the
same here, or set `log-opts` in the daemon's `daemon.json`. The node agent caps the game servers it
starts itself.

The gateway is omitted here because the dashboard talks to the orchestrator directly. Add it when you
want rate limiting and a single external entry point, and point your reverse proxy at it instead.

For hosted, use the `hosted` tags, add `billing-bridge`, and set `FINVAULT_MESSAGE_KEY` on every
service to the same value FinVault uses.

---

## Adding a machine

First the control plane, once: the new host's agent has to reach the broker (#409).

- The bundles publish the broker on `127.0.0.1` only. The installer asks for the address to publish it
  on (#414); otherwise set `BROKER_BIND` in `.env` to the control plane's address on the network the
  hosts share (or `0.0.0.0`), and `BROKER_PORT` if 5672 is taken, then `docker compose up -d`. Keep the port off the internet.
- Use a broker user of your own (`RABBITMQ_USER`/`RABBITMQ_PASS`, which the installer generates).
  RabbitMQ lets `guest` in over loopback only, so an agent elsewhere is refused with `guest/guest`.

Then on the second host, with the same broker and token:

```bash
docker run -d --name nexusinfra-node-agent \
  --restart unless-stopped \
  -e NODE_ID=node-berlin \
  -e RABBITMQ_URL=amqp://user:pass@broker.example.com:5672 \
  -e INTERNAL_API_TOKEN=... \
  -e AGENT_URL=http://10.0.0.42:9100 \
  -p 9100:9100 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v nexusinfra-backups:/var/lib/nexusinfra/backups \
  --add-host=host.docker.internal:host-gateway \
  ghcr.io/tombomeke-studios/nexusinfra/node-agent:community
```

Three of those lines are easy to leave out and each fails quietly (#357):

- `--restart unless-stopped` — without it an agent that crashes, or a host that reboots, leaves the
  node offline until somebody notices.
- `-p 9100:9100` — `AGENT_URL` only says where the agent is; this is what makes it reachable there.
  Restrict it to the orchestrator's address with your firewall.
- the `nexusinfra-backups` volume — backups live there. Without a named volume they are left behind
  the next time the container is replaced, and the panel goes on listing backups that are gone.

With an NVIDIA GPU there and the NVIDIA Container Toolkit installed, add `--gpus 'all,capabilities=utility'`
and the panel shows that machine's GPUs too.

It registers via heartbeats and becomes a placement target. `AGENT_URL` must be an address the
orchestrator can actually reach, and that path should not cross an untrusted network — see
[security.md](security.md).

### Installing it from the panel with NexusFleet

Optional, and a prototype (#522). [NexusFleet](https://github.com/Tombomeke-Studios/NexusFleet) does all of
the above for you over SSH — Docker, the agent with this control plane's secrets, the three options that
fail quietly, and waiting until the node is healthy — and the panel's **New node** button can start it.
Design and the runner's contract:
[panel-integration.md](https://github.com/Tombomeke-Studios/NexusFleet/blob/feature/panel-add-node/docs/panel-integration.md).

1. Do the control-plane step above (the broker reachable, a broker user of your own).
2. In `.env`, set `FLEET_RUNNER_URL=http://nexusfleet-runner:9500`, and `NEXUSFLEET_BROKER_HOST` to the
   address new nodes reach the broker on when `BROKER_BIND` is `127.0.0.1` or `0.0.0.0`.
3. `docker compose --profile fleet up -d` — this starts `nexusfleet-runner` beside the panel (never
   published) and restarts the orchestrator with the feature on; the System page shows it.
4. On the new machine, a fresh Ubuntu host with a user that may `sudo`: open **New node** in the panel and
   run the line it shows, as that user — it adds the runner's public key to `~/.ssh/authorized_keys`.
5. Fill in the address, the SSH user and port, optionally a name and location, and press **Install**.
   The form follows the job until the node is healthy, or shows NexusFleet's error with its `Fix:` sentence.

The job acts with a 20-minute API token of the administrator who pressed the button, revoked when it is
done ([security.md](security.md#installing-a-node-through-nexusfleet-522)). Without `FLEET_RUNNER_URL`
the form only registers a record, as before.

### A machine behind NAT

A host nobody can call — a laptop on someone else's network, a home server, a 4G line — becomes
*healthy* this way but cannot be controlled. Give it an **agent link** instead (#416,
[agent-link.md](agent-link.md)): the agent dials the control plane, and no port is published.

Register it as outbound and mint its token, as a platform administrator:

```bash
curl -X POST https://panel.example.com/nodes -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"id":"node-laptop","connection":"outbound"}'
curl -X POST https://panel.example.com/nodes/node-laptop/link-token -H "authorization: Bearer $TOKEN"
```

The second answers `{ "token": "nxl_…" }` once. Put it in an env file readable only by root (mode 600),
never on the command line, and start the agent **without** `-p 9100:9100` and without `AGENT_URL`:

```bash
docker run -d --name nexusinfra-node-agent \
  --restart unless-stopped \
  -e NODE_ID=node-laptop \
  -e RABBITMQ_URL=amqp://user:pass@broker.example.com:5672 \
  -e AGENT_LINK_URL=wss://panel.example.com/agent-link \
  --env-file /etc/nexusinfra/agent-link.env \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v nexusinfra-backups:/var/lib/nexusinfra/backups \
  --add-host=host.docker.internal:host-gateway \
  ghcr.io/tombomeke-studios/nexusinfra/node-agent:community
```

`agent-link.env` holds `AGENT_LINK_TOKEN=…` and `INTERNAL_API_TOKEN=…`. `GET /nodes` then shows
`"linked": true`, and `GET /nodes/node-laptop/disk` answers. The broker still needs its own port, as
above; only the control plane's calls to the agent move onto the link. `wss://` needs TLS in front of the
gateway — see [Before exposing any of this](#before-exposing-any-of-this).

---

## Before exposing any of this

- Terminate TLS in front of the dashboard and the gateway. Nothing here does it for you.
- Replace the RabbitMQ credentials; do not leave `guest/guest` reachable.
- Keep the node agent's port off any public interface.
- Generate real values for `JWT_SECRET`, `INTERNAL_API_TOKEN` and (community) `SECRETS_KEY`. `openssl rand -hex 32` for each.

The full model, including what is deliberately not protected yet, is in [security.md](security.md).
