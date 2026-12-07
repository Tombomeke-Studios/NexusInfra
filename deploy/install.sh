#!/usr/bin/env bash
# NexusInfra installer (#191).
#
# Picks an edition, generates the secrets, writes .env and offers to start the
# stack. The alternative is asking people to read a README and hand-generate
# three random values before anything runs, which is where self-hosters give up.
#
# Safe to re-run: an existing .env is never overwritten without being asked.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

say()  { printf '%s\n' "$*"; }
bold() { printf '\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

bold "NexusInfra installer"
say

command -v docker >/dev/null 2>&1 || die "Docker is required but was not found. Install Docker, then run this again."
docker compose version >/dev/null 2>&1 || die "This needs Docker Compose v2 ('docker compose'). Update Docker, then run this again."

# ── Which edition ────────────────────────────────────────────────────────────
EDITION="${1:-}"
if [ -z "$EDITION" ]; then
  say "Which edition would you like to run?"
  say
  say "  1) community  — self-hosted panel for your own machines. No billing."
  say "  2) hosted     — multi-tenant, with usage billing through FinVault."
  say
  read -rp "Choose [1]: " choice
  case "${choice:-1}" in
    1|community|"") EDITION=community ;;
    2|hosted)       EDITION=hosted ;;
    *) die "Not one of the options: $choice" ;;
  esac
fi
[ -d "$EDITION" ] || die "No bundle for '$EDITION' in this archive."

say
bold "Setting up the $EDITION edition"
cd "$EDITION"

# ── Secrets ──────────────────────────────────────────────────────────────────
# A weak secret here is not cosmetic: JWT_SECRET mints tokens for any account,
# and INTERNAL_API_TOKEN reaches an API that can start containers.
random_secret() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex 32
  else head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; fi
}

# The IPv4 addresses of this machine other than loopback, to choose the broker's from.
this_machine_addresses() {
  if command -v ip >/dev/null 2>&1; then
    ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | tr '\n' ' ' || true
  elif command -v ifconfig >/dev/null 2>&1; then
    ifconfig 2>/dev/null | awk '/inet / && $2 != "127.0.0.1" {print $2}' | tr '\n' ' ' || true
  fi
}

# Four numbers of at most 255, separated by dots.
is_ipv4() {
  [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  local part
  for part in ${1//./ }; do [ "$part" -le 255 ] || return 1; done
}

# Whether the Node Agent can be given this machine's NVIDIA GPUs: the driver
# answers, and Docker can hand a GPU to a container (the NVIDIA Container
# Toolkit). The GPU override needs both — with a driver but no toolkit, Docker
# refuses to start the agent at all, so a GPU alone is not enough.
nvidia_gpu_usable() {
  command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1 || return 1
  command -v nvidia-container-runtime-hook >/dev/null 2>&1 && return 0
  docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"nvidia"'
}

GPU_LINE="COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml"

BROKER_BIND=""
if [ -f .env ]; then
  warn "A .env already exists here."
  read -rp "Keep it and skip configuration? [Y/n]: " keep
  case "${keep:-Y}" in
    [Nn]*) mv .env ".env.backup.$(date +%Y%m%d%H%M%S)"; say "Previous .env kept as a .env.backup.* file." ;;
    *) say "Keeping the existing .env." ; SKIP_ENV=1 ;;
  esac
  # A kept .env is not edited, but a GPU it does not use yet is worth a line.
  if [ -n "${SKIP_ENV:-}" ] && nvidia_gpu_usable && ! grep -q '^COMPOSE_FILE=' .env; then
    say "This machine has an NVIDIA GPU. To show it in the panel, add to $EDITION/.env: $GPU_LINE"
  fi
fi

if [ -z "${SKIP_ENV:-}" ]; then
  read -rp "Administrator email [admin@local]: " ADMIN_EMAIL
  ADMIN_EMAIL="${ADMIN_EMAIL:-admin@local}"

  # Read the password without echoing it, and never accept an empty one.
  while :; do
    read -rsp "Administrator password (leave blank to generate one): " ADMIN_PASSWORD; echo
    if [ -z "$ADMIN_PASSWORD" ]; then
      ADMIN_PASSWORD="$(random_secret | cut -c1-20)"
      say "Generated a password — it is written to .env, keep it safe."
      break
    fi
    read -rsp "Confirm password: " confirm; echo
    [ "$ADMIN_PASSWORD" = "$confirm" ] && break
    warn "Those did not match, try again."
  done

  cp .env.example .env
  # Portable in-place edit: BSD and GNU sed disagree about -i.
  set_var() {
    local key="$1" value="$2"
    sed "s|^${key}=.*|${key}=${value}|" .env > .env.tmp && mv .env.tmp .env
  }
  set_var ADMIN_EMAIL "$ADMIN_EMAIL"
  set_var ADMIN_PASSWORD "$ADMIN_PASSWORD"
  set_var JWT_SECRET "$(random_secret)"
  set_var INTERNAL_API_TOKEN "$(random_secret)"
  # Encrypts stored registry logins (community). The hosted example has no such line, so nothing changes there.
  set_var SECRETS_KEY "$(random_secret)"
  # The broker gets a user of its own (#410). RabbitMQ refuses guest from any
  # other machine, so with guest/guest no node agent elsewhere could connect.
  # The example lists both commented out, so they are appended, not replaced.
  printf '\n# Broker user, generated by the installer (#410)\nRABBITMQ_USER=nexusinfra\nRABBITMQ_PASS=%s\n' "$(random_secret)" >> .env

  # Where node agents on other machines reach the broker (#414). The bundles
  # publish it on 127.0.0.1 unless BROKER_BIND says otherwise, so without an
  # answer here only agents on this machine can connect.
  say
  say "Node agents on other machines connect to the broker on this machine."
  addresses="$(this_machine_addresses)"
  [ -n "$addresses" ] && say "Addresses of this machine: $addresses"
  while :; do
    read -rp "Address to publish the broker on (blank: this machine only): " BROKER_BIND
    [ -z "$BROKER_BIND" ] && break
    is_ipv4 "$BROKER_BIND" && break
    warn "Not an IPv4 address: $BROKER_BIND"
  done
  if [ -n "$BROKER_BIND" ]; then
    printf '\n# Where node agents reach the broker, chosen in the installer (#414)\n' >> .env
    printf 'BROKER_BIND=%s\n' "$BROKER_BIND" >> .env
  fi

  # GPU monitoring (docker-compose.gpu.yml): on when this machine can use it.
  # COMPOSE_FILE in .env is read by every `docker compose` run in this folder,
  # so nothing else has to remember the second file.
  if nvidia_gpu_usable; then
    printf '\n# GPU monitoring, switched on by the installer: an NVIDIA GPU and the toolkit were found\n%s\n' "$GPU_LINE" >> .env
    say
    say "Found an NVIDIA GPU: the panel will show its use (docker-compose.gpu.yml)."
  elif command -v nvidia-smi >/dev/null 2>&1; then
    say
    warn "Found an NVIDIA driver but not the NVIDIA Container Toolkit, so the panel will not show the GPU."
    warn "Install the toolkit, then add this line to $EDITION/.env: $GPU_LINE"
  fi

  if [ "$EDITION" = "hosted" ]; then
    say
    warn "The hosted edition exchanges payment events with FinVault."
    warn "FINVAULT_MESSAGE_KEY must be identical on both sides or neither can read the other's events."
    read -rp "FinVault message key (blank to fill in later): " KEY
    [ -n "$KEY" ] && set_var FINVAULT_MESSAGE_KEY "$KEY"
    [ -z "$KEY" ] && warn "Left blank — set FINVAULT_MESSAGE_KEY in $EDITION/.env before starting."
  fi

  chmod 600 .env 2>/dev/null || true
  say
  say "Wrote $EDITION/.env with generated secrets."
  if [ -n "$BROKER_BIND" ]; then
    # The password stays in .env: it is named here, never printed.
    host="$BROKER_BIND"; [ "$host" = "0.0.0.0" ] && host="<this machine's address>"
    say "Node agents on other machines use:"
    say "  RABBITMQ_URL=amqp://nexusinfra:<RABBITMQ_PASS from .env>@${host}:5672"
    say "  INTERNAL_API_TOKEN from .env"
  fi
fi

# ── Start ────────────────────────────────────────────────────────────────────
say
read -rp "Start NexusInfra now? [Y/n]: " start
case "${start:-Y}" in
  [Nn]*)
    say
    say "Not started. When you are ready:"
    say "  cd $EDITION && docker compose up -d"
    exit 0
    ;;
esac

say
say "Pulling images and starting…"
docker compose pull
docker compose up -d

PORT="$(grep -E '^DASHBOARD_PORT=' .env 2>/dev/null | cut -d= -f2)"
PORT="${PORT:-8095}"

say
bold "NexusInfra is running."
say "  Panel:  http://localhost:${PORT}"
say "  Sign in as: ${ADMIN_EMAIL:-the address in .env}"
say
say "  Logs:   cd $EDITION && docker compose logs -f"
say "  Stop:   cd $EDITION && docker compose down"
