# NexusInfra — Community edition

The standalone, self-hosted server panel. You own the machines, so there is no billing and no
dependency on anything outside this directory.

## Run it

```bash
cp .env.example .env      # set ADMIN_PASSWORD, JWT_SECRET and INTERNAL_API_TOKEN
docker compose up -d
```

Open **http://localhost:8095** and sign in as `ADMIN_EMAIL` with the password you set.

**SFTP** to each server's files listens on port `2022` (set `SFTP_PUBLIC_PORT` to publish it elsewhere).
The Files tab shows the user name to use; the password is your account password or an API token.

Everything runs from published images — you do not need a checkout of the source to use this.

**Optional settings** — email notifications and password reset (`SMTP_URL`, `PANEL_URL`), off-site
backups (`BACKUP_S3_*`), mandatory 2FA (`REQUIRE_TOTP`) and reverse-proxy trust (`TRUST_PROXY`) — are
all switched on from `.env`; `.env.example` lists them with what each does.

**GPU monitoring** — with an NVIDIA GPU and the NVIDIA Container Toolkit on this machine, add
`COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml` to `.env` (the installer does it when it finds
both) and the panel shows the GPU. Without the toolkit leave it off: Docker would refuse to start the
Node Agent. See [GPU monitoring](https://github.com/Tombomeke-Studios/NexusInfra/blob/main/docs/deployment.md#gpu-monitoring).

## What you get

Deploy any Docker image (or a game preset) as a managed server, with CPU/RAM limits, a live console
and interactive terminal, a file browser, managed databases, backups and cron schedules. Share a
server with other people by email, or with a whole team — see
[the sharing model](https://github.com/Tombomeke-Studios/NexusInfra/blob/main/docs/security.md).

**Accounts are created by an administrator here.** Open sign-up belongs to the hosted edition; a
self-hosted panel that controls Docker should not have a public registration form. Add people from
the panel, then share servers with them.

## Adding more machines

A node is just a Node Agent process pointed at this broker. To add a second machine:

1. **Let it reach the broker.** The broker listens on `127.0.0.1` only. The installer asks for the
   address to publish it on; with an `.env` of your own, set `BROKER_BIND` to this machine's address
   on the network the nodes share (or `0.0.0.0`), then `docker compose up -d`. Keep port 5672 off the
   internet.
2. **Not with `guest/guest`.** RabbitMQ refuses `guest` from any other machine. The installer sets
   `RABBITMQ_USER`/`RABBITMQ_PASS` for you; an `.env` written by hand needs them before the first start
   (see `.env.example`).
3. **Run the `nexusinfra/node-agent` image there** with a distinct `NODE_ID`, the same
   `INTERNAL_API_TOKEN`, `RABBITMQ_URL=amqp://<user>:<pass>@<this host>:5672` and an `AGENT_URL` this
   machine can reach. The full command, and the three options that fail quietly when forgotten, are in
   [docs/images.md](https://github.com/Tombomeke-Studios/NexusInfra/blob/main/docs/images.md#adding-a-machine).

It registers itself, and the scheduler starts placing servers on it.

## Database

SQLite by default — a file in the `orchestrator_data` volume, nothing else to run. For PostgreSQL, set
`POSTGRES_PASSWORD` and `ORCHESTRATOR_DATABASE_URL` in `.env` and start with
`docker compose --profile postgres up -d`; to move an existing installation's data across, see
[PostgreSQL in the deployment docs](https://github.com/Tombomeke-Studios/NexusInfra/blob/main/docs/deployment.md#postgresql).

## Upgrading

The image tags in `docker-compose.yml` default to the moving `community` tag. Pin
`NEXUSINFRA_VERSION` in `.env` to a released version if you would rather upgrade deliberately:

```bash
NEXUSINFRA_VERSION=0.2.0-community
docker compose pull && docker compose up -d
```

Database migrations are applied automatically: `orchestrator-migrate` runs before the Orchestrator on
every `up`, applies whatever the new version adds, and exits. If it fails, the Orchestrator does not
start — `docker compose logs orchestrator-migrate` says why.

## Security notes

- The Node Agent's port is deliberately **not** published: it is an internal API that can start
  containers and open shells in them. Only the Orchestrator should reach it.
- The broker is published on `127.0.0.1` only. Widen `BROKER_BIND` only if you run agents on other
  machines, never with the default `guest/guest`, and never on a public interface.
- What is published: the panel (`DASHBOARD_PORT`, 8095), SFTP (`SFTP_PUBLIC_PORT`, 2022) and the API
  gateway (`GATEWAY_PORT`, 9400). The orchestrator's own API answers on `127.0.0.1:9200` only, and the
  Control Room is not published at all — change any of these ports in `.env` if they are taken.
- Full detail: [docs/security.md](https://github.com/Tombomeke-Studios/NexusInfra/blob/main/docs/security.md).
