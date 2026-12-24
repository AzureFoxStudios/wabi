#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091
source "$ROOT_DIR/scripts/lib/container-runtime.sh"
if [[ ! -f "$ROOT_DIR/scripts/lib/call-relay.sh" ]]; then
  echo "[deploy] scripts/lib/call-relay.sh is missing. Update the whole scripts folder (for example git pull) and run again." >&2
  exit 1
fi
# shellcheck disable=SC1091
source "$ROOT_DIR/scripts/lib/call-relay.sh"
if [[ ! -f "$ROOT_DIR/scripts/lib/front-door.sh" ]]; then
  echo "[deploy] scripts/lib/front-door.sh is missing. Update the whole scripts folder (for example git pull) and run again." >&2
  exit 1
fi
# shellcheck disable=SC1091
source "$ROOT_DIR/scripts/lib/front-door.sh"

# Clean Docker Compose deployment without full downtime.
# - Rebuilds and recreates only app services.
# - Removes orphaned compose containers (Docker only).
# - Prunes dangling images to avoid buildup.

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.yml}"
USE_TURN_PROFILE="${USE_TURN_PROFILE:-auto}"
USE_SFU_PROFILE="${USE_SFU_PROFILE:-auto}"
PRUNE_DANGLING_IMAGES="${PRUNE_DANGLING_IMAGES:-true}"
PRUNE_STOPPED_CONTAINERS="${PRUNE_STOPPED_CONTAINERS:-false}"
WABI_MODE="${WABI_MODE:-normal}"
WABI_RUNTIME="${WABI_RUNTIME:-node}"

to_lower() {
  echo "$1" | tr '[:upper:]' '[:lower:]'
}

append_unique_file() {
  local file="$1"
  local existing
  for existing in "${COMPOSE_FILES[@]}"; do
    if [[ "$existing" == "$file" ]]; then
      return
    fi
  done
  COMPOSE_FILES+=("$file")
}

usage() {
  cat <<'EOF'
Usage: scripts/deploy-clean.sh [options]

Options:
  --mode <normal|community>  Deployment mode (default: env WABI_MODE or normal)
  --runtime <node|bun>       Runtime mode (default: env WABI_RUNTIME or node)
  --turn-profile           Start or update coturn even when .env does not
                           switch the server's call relay on for this machine.
                           Not when TURN_HMAC_KEY is empty: coturn exits at once
                           without a secret.
  --no-turn-profile        Do not start or update coturn.
  --no-prune-images        Skip dangling image prune.
  --prune-stopped          Also prune all stopped containers.
  -h, --help               Show help.

Environment overrides:
  COMPOSE_FILE=<path>                    (default: docker-compose.yml)
  WABI_MODE=normal|community             (default: normal)
  WABI_RUNTIME=node|bun                  (default: node)
  USE_TURN_PROFILE=auto|true|false       (default: auto; starts coturn only when .env
                                         switches the server's call relay on for this
                                         machine's coturn, or may do so, and says why;
                                         1/yes/on and 0/no/off are accepted too, and
                                         anything else counts as auto)
  USE_SFU_PROFILE=auto|true|false        (default: auto; true when SFU_PROVIDER=livekit and LIVEKIT_URL/API_KEY/API_SECRET are set)
  SFU_PROVIDER=none|livekit              (default: none)
  PRUNE_DANGLING_IMAGES=true|false       (default: true)
  PRUNE_STOPPED_CONTAINERS=true|false    (default: false)
  WABI_CONTAINER_RUNTIME=auto|docker|podman (default: auto; prefers Docker when both are installed)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      if [[ $# -lt 2 ]]; then
        echo "Missing value for --mode" >&2
        exit 1
      fi
      WABI_MODE="$2"
      shift
      ;;
    --runtime)
      if [[ $# -lt 2 ]]; then
        echo "Missing value for --runtime" >&2
        exit 1
      fi
      WABI_RUNTIME="$2"
      shift
      ;;
    --turn-profile)
      USE_TURN_PROFILE=true
      ;;
    --no-turn-profile)
      USE_TURN_PROFILE=false
      ;;
    --no-prune-images)
      PRUNE_DANGLING_IMAGES=false
      ;;
    --prune-stopped)
      PRUNE_STOPPED_CONTAINERS=true
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
  shift
done

WABI_MODE="$(to_lower "$WABI_MODE")"
WABI_RUNTIME="$(to_lower "$WABI_RUNTIME")"
USE_TURN_PROFILE="$(to_lower "$USE_TURN_PROFILE")"

# An odd value is about coturn only, so it does not keep the server from being
# updated.
case "$USE_TURN_PROFILE" in
  auto|true|false) ;;
  1|yes|on) USE_TURN_PROFILE=true ;;
  0|no|off) USE_TURN_PROFILE=false ;;
  *)
    echo "[deploy] Warning: USE_TURN_PROFILE is not auto, true or false; going on as if it were auto." >&2
    USE_TURN_PROFILE=auto
    ;;
esac

if [[ "$WABI_MODE" != "normal" && "$WABI_MODE" != "community" ]]; then
  echo "Invalid WABI_MODE: $WABI_MODE (expected normal|community)" >&2
  exit 1
fi

if [[ "$WABI_RUNTIME" != "node" && "$WABI_RUNTIME" != "bun" ]]; then
  echo "Invalid WABI_RUNTIME: $WABI_RUNTIME (expected node|bun)" >&2
  exit 1
fi

COMPOSE_FILES=()
IFS=':, ' read -r -a requested_files <<<"$COMPOSE_FILE"
if [[ ${#requested_files[@]} -eq 0 ]]; then
  requested_files=("docker-compose.yml")
fi

for compose_file in "${requested_files[@]}"; do
  [[ -z "$compose_file" ]] && continue
  append_unique_file "$compose_file"
done

if [[ "$WABI_RUNTIME" == "bun" ]]; then
  append_unique_file "docker-compose.bun.yml"
fi

for compose_file in "${COMPOSE_FILES[@]}"; do
  if [[ ! -f "$compose_file" ]]; then
    echo "Compose file not found: $compose_file" >&2
    exit 1
  fi
done

# The .env beside the first compose file is the one Compose reads.
env_dir="$(cd "$(dirname "${COMPOSE_FILES[0]}")" && pwd)"
ENV_FILE="$env_dir/.env"

# The set-up in front of the server, if .env names one. Updating the server from
# the base file alone would open its port to everybody and cut the proxy off.
front_door_from_env "$ENV_FILE"
if [[ -n "$FRONT_DOOR_PROBLEM" ]]; then
  echo "[deploy] $FRONT_DOOR_PROBLEM" >&2
  echo "[deploy] Nothing was changed or started. The server keeps running as it is." >&2
  exit 1
fi
front_door_file=""
if [[ "$FRONT_DOOR_SAVED" == "proxy" ]]; then
  front_door_file="$FRONT_DOOR_PROXY_FILE"
elif [[ "$FRONT_DOOR_TUNNEL_EDGE" == "true" ]]; then
  front_door_file="$FRONT_DOOR_TUNNEL_FILE"
fi
if [[ -n "$front_door_file" && " ${COMPOSE_FILES[*]##*/} " != *" $front_door_file "* ]]; then
  append_unique_file "$(front_door_beside "${COMPOSE_FILES[0]}" "$front_door_file")"
fi

if ! detect_compose_runtime; then
  exit 1
fi
compose=("${COMPOSE_CMD[@]}")

for compose_file in "${COMPOSE_FILES[@]}"; do
  compose+=(-f "$compose_file")
done

# With --remove-orphans Docker Compose removes only containers whose service is
# gone from the compose file. podman-compose (read in the source of 1.2.0 and
# 1.5.0) stops and removes every container of the project, coturn, the tunnel and
# LiveKit too, when the compose settings have changed since they were made. So
# Podman runs go without it. The docker command can be Podman's own stand-in,
# which its version tells. This has not been run on a real Podman.
on_podman=false
up_options=(-d --build --remove-orphans)
if [[ "$COMPOSE_RUNTIME_KIND" == podman-* || "$(get_container_engine_version)" == podman* ]]; then
  on_podman=true
  up_options=(-d --build)
fi

app_services=(wabi-server)

# What the server will do with the relay lines in .env, read with the same
# rules scripts/launch.sh uses, and whether the coturn of this machine serves it.
# The rules also look at a TURN_HMAC_KEY or TURN_EXTERNAL_IP in the shell, which
# Compose gives coturn before the .env line. This script never writes .env.
call_relay_verdict "$ENV_FILE"
relay_state="$CALL_RELAY_STATE"
relay_coturn="$CALL_RELAY_COTURN"
relay_reason="$CALL_RELAY_REASON"

# coturn exits at once with an empty secret, so starting it would only fail.
no_secret=""
case "$CALL_RELAY_COTURN_SECRET" in
  empty)
    no_secret="TURN_HMAC_KEY in .env is empty, and coturn exits at once without a secret. Set TURN_HMAC_KEY or leave the relay off."
    ;;
  shell_empty)
    no_secret="TURN_HMAC_KEY is set to nothing in the environment this script runs in. Compose gives coturn that instead of the .env line, and coturn exits at once without a secret. Run unset TURN_HMAC_KEY and try again."
    ;;
esac

# On auto only a certain "skip" leaves coturn out; an unsure answer starts it.
start_coturn=false
case "$USE_TURN_PROFILE" in
  true)
    start_coturn=true
    ;;
  auto)
    if [[ "$relay_coturn" != "skip" ]]; then
      start_coturn=true
    fi
    ;;
esac
if [[ -n "$no_secret" ]]; then
  start_coturn=false
fi

echo "[deploy] Mode: $WABI_MODE"
echo "[deploy] Runtime: $WABI_RUNTIME"
echo "[deploy] Container runtime: $CONTAINER_RUNTIME_LABEL ($COMPOSE_DISPLAY)"
echo "[deploy] Compose files: ${COMPOSE_FILES[*]}"
if [[ -n "$front_door_file" ]]; then
  echo "[deploy] Front door: $front_door_file, as .env says. Wabi's own port stays open on this machine only."
fi

case "$relay_state" in
  on)
    echo "[deploy] Call relay: on (from .env)."
    if [[ "$relay_coturn" == "skip" && "$USE_TURN_PROFILE" == "auto" && -z "$no_secret" ]]; then
      echo "[deploy] coturn on this machine is not started for it: $relay_reason"
    fi
    ;;
  off)
    echo "[deploy] Call relay: off because $relay_reason deploy-clean.sh does not change .env; run scripts/launch.sh to set the relay up."
    ;;
  uncertain)
    echo "[deploy] Call relay: deploy-clean.sh cannot be sure how Compose reads the relay lines in .env, so the server will decide when it starts."
    ;;
  refused)
    echo "[deploy] Warning: the server will refuse to start with the relay lines in .env: $relay_reason Fix them, or set WABI_TURN_ENABLED=false."
    ;;
esac

if [[ "$start_coturn" == "true" ]]; then
  if [[ "$relay_coturn" == "unsure" ]]; then
    echo "[deploy] Warning: coturn is being started or updated, but deploy-clean.sh cannot be sure that the server's call relay will use it: $relay_reason"
  elif [[ "$relay_coturn" == "skip" ]]; then
    echo "[deploy] Warning: coturn is being started or updated, but going by .env the server's call relay will not use it: $relay_reason"
  fi
  if [[ "$CALL_RELAY_COTURN_SECRET" == "missing" ]]; then
    echo "[deploy] Warning: TURN_HMAC_KEY is neither in .env nor in the environment this script runs in. coturn exits at once without it, unless another compose file sets it."
  fi
fi

echo "[deploy] Validating compose config..."
"${compose[@]}" config >/dev/null
if [[ -n "$front_door_file" ]] && ! "${compose[@]}" config 2>/dev/null | front_door_port_is_shut; then
  echo "[deploy] With these compose files Wabi's own port would be open to everybody, not only to this machine, so nothing was started." >&2
  echo "[deploy] This happens with Docker Compose older than 2.24.4. Update it, or write WABI_PORT_OUT=127.0.0.1:3001 in .env, and run again." >&2
  exit 1
fi

if [[ "$on_podman" == "true" ]]; then
  echo "[deploy] Podman: a container of a service that is no longer in the compose file is left as it is. Remove it by hand if you have one."
fi
echo "[deploy] Building and updating app services (no full down)..."
"${compose[@]}" up "${up_options[@]}" "${app_services[@]}"

if [[ "$start_coturn" == "true" ]]; then
  echo "[deploy] Updating coturn profile service..."
  "${compose[@]}" --profile turn up "${up_options[@]}" coturn
elif [[ "$USE_TURN_PROFILE" == "false" ]]; then
  : # The operator asked for no coturn.
elif [[ -n "$no_secret" ]]; then
  echo "[deploy] Not starting coturn: $no_secret"
else
  echo "[deploy] Not starting coturn: going by .env, the server's call relay will not use it. To start or update it anyway, run again with --turn-profile."
  echo "[deploy] This script does not stop a coturn from an earlier run. If nothing uses it, stop it with: ${compose[*]} --profile turn stop coturn"
fi

effective_sfu_profile="$USE_SFU_PROFILE"
if [[ "$effective_sfu_profile" == "auto" ]]; then
  if [[ "${SFU_PROVIDER:-none}" == "livekit" && -n "${LIVEKIT_URL:-}" && -n "${LIVEKIT_API_KEY:-}" && -n "${LIVEKIT_API_SECRET:-}" ]]; then
    effective_sfu_profile="true"
  else
    effective_sfu_profile="false"
  fi
fi

if [[ "$effective_sfu_profile" == "true" ]]; then
  echo "[deploy] Updating livekit SFU profile service..."
  "${compose[@]}" --profile sfu up "${up_options[@]}" livekit
fi

if [[ "$PRUNE_DANGLING_IMAGES" == "true" ]]; then
  echo "[deploy] Pruning dangling images..."
  "$CONTAINER_ENGINE" image prune -f >/dev/null
fi

if [[ "$PRUNE_STOPPED_CONTAINERS" == "true" ]]; then
  echo "[deploy] Pruning stopped containers..."
  "$CONTAINER_ENGINE" container prune -f >/dev/null
fi

echo "[deploy] Done."
