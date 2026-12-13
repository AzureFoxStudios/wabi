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

# Clean Docker Compose deployment without full downtime.
# - Rebuilds and recreates only app services.
# - Removes orphaned compose containers.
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
                                         machine's coturn, and says why not otherwise)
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

if [[ "$USE_TURN_PROFILE" != "auto" && "$USE_TURN_PROFILE" != "true" && "$USE_TURN_PROFILE" != "false" ]]; then
  echo "Invalid USE_TURN_PROFILE: $USE_TURN_PROFILE (expected auto|true|false)" >&2
  exit 1
fi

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

if ! detect_compose_runtime; then
  exit 1
fi
compose=("${COMPOSE_CMD[@]}")

for compose_file in "${COMPOSE_FILES[@]}"; do
  compose+=(-f "$compose_file")
done

app_services=(wabi-server)

# The .env beside the first compose file is the one Compose reads.
env_dir="$(cd "$(dirname "${COMPOSE_FILES[0]}")" && pwd)"
ENV_FILE="$env_dir/.env"

# What the server will do with the relay lines in .env, read with the same
# rules scripts/launch.sh uses. This script never writes .env.
call_relay_verdict "$ENV_FILE"
relay_state="$CALL_RELAY_STATE"
relay_coturn="$CALL_RELAY_COTURN"
relay_reason="$CALL_RELAY_REASON"

# Compose fills coturn's TURN_HMAC_KEY in from the shell before .env
# (docker-compose.yml:169), so a .env that looks consistent can still hand
# coturn a different secret. When the two differ, nothing here can be sure,
# and an unsure answer keeps today's behaviour.
if [[ -n "${TURN_HMAC_KEY:-}" ]]; then
  shell_secret="${TURN_HMAC_KEY}"
  call_relay_read "$ENV_FILE" TURN_HMAC_KEY
  if [[ "$RELAY_PRESENT" == "yes" && "$RELAY_READINGS" != "$shell_secret" ]]; then
    relay_state=uncertain
    relay_coturn=unsure
    relay_reason="TURN_HMAC_KEY is set in the environment this script runs in, and it differs from the line in .env, which Compose gives coturn only after the shell's value."
  fi
  unset shell_secret
fi

# coturn exits at once with an empty secret, so starting it would only fail.
hmac_empty=false
call_relay_read "$ENV_FILE" TURN_HMAC_KEY
if [[ "$RELAY_PRESENT" == "yes" && -z "$(call_relay_first_reading)" ]]; then
  hmac_empty=true
fi

start_coturn=false
start_unasked=false
stop_advice=""
case "$USE_TURN_PROFILE" in
  true)
    start_coturn=true
    [[ "$relay_coturn" == "use" ]] || start_unasked=true
    ;;
  false)
    ;;
  *)
    case "$relay_coturn" in
      use)
        start_coturn=true
        ;;
      unsure)
        start_coturn=true
        start_unasked=true
        ;;
      *)
        stop_advice=yes
        ;;
    esac
    ;;
esac

if [[ "$hmac_empty" == "true" ]]; then
  start_coturn=false
  stop_advice=yes
fi

echo "[deploy] Mode: $WABI_MODE"
echo "[deploy] Runtime: $WABI_RUNTIME"
echo "[deploy] Container runtime: $CONTAINER_RUNTIME_LABEL ($COMPOSE_DISPLAY)"
echo "[deploy] Compose files: ${COMPOSE_FILES[*]}"

case "$relay_state" in
  on)
    echo "[deploy] Call relay: on (from .env)."
    if [[ "$start_coturn" != "true" && "$hmac_empty" != "true" && "$USE_TURN_PROFILE" != "false" ]]; then
      echo "[deploy] The server uses a relay this machine's coturn cannot serve: $relay_reason"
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

if [[ "$start_unasked" == "true" ]]; then
  if [[ "$relay_coturn" == "unsure" ]]; then
    echo "[deploy] Warning: coturn is being started or updated, but deploy-clean.sh cannot tell whether the server's call relay will use it: $relay_reason"
  else
    echo "[deploy] Warning: coturn is being started or updated, but the server's call relay will not use it: $relay_reason"
  fi
fi

echo "[deploy] Validating compose config..."
"${compose[@]}" config >/dev/null

echo "[deploy] Building and updating app services (no full down)..."
"${compose[@]}" up -d --build --remove-orphans "${app_services[@]}"

if [[ "$start_coturn" == "true" ]]; then
  echo "[deploy] Updating coturn profile service..."
  "${compose[@]}" --profile turn up -d --build --remove-orphans coturn
elif [[ "$hmac_empty" == "true" ]]; then
  echo "[deploy] Not starting coturn: TURN_HMAC_KEY in .env is empty, and coturn exits at once without a secret. Set TURN_HMAC_KEY or leave the relay off."
elif [[ "$stop_advice" == "yes" ]]; then
  echo "[deploy] Not starting coturn: the server's call relay will not use it."
  echo "[deploy] A coturn from an earlier run keeps running until you stop it: ${COMPOSE_DISPLAY} --profile turn stop coturn"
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
  "${compose[@]}" --profile sfu up -d --build --remove-orphans livekit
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
