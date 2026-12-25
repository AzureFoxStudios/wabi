#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091
source "$ROOT_DIR/scripts/lib/container-runtime.sh"
if [[ ! -f "$ROOT_DIR/scripts/lib/call-relay.sh" ]]; then
  echo "[launch] scripts/lib/call-relay.sh is missing. Update the whole scripts folder (for example git pull) and run again." >&2
  exit 1
fi
# shellcheck disable=SC1091
source "$ROOT_DIR/scripts/lib/call-relay.sh"
if [[ ! -f "$ROOT_DIR/scripts/lib/front-door.sh" ]]; then
  echo "[launch] scripts/lib/front-door.sh is missing. Update the whole scripts folder (for example git pull) and run again." >&2
  exit 1
fi
# shellcheck disable=SC1091
source "$ROOT_DIR/scripts/lib/front-door.sh"
ENV_FILE="$ROOT_DIR/.env"
FRONTEND_ENV_FILE="$ROOT_DIR/frontend/.env"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.yml}"
WABI_CONFIG_FILE="${WABI_CONFIG_FILE:-$ROOT_DIR/wabi.config}"
PROFILE_LOCK_FILE="${PROFILE_LOCK_FILE:-$ROOT_DIR/.wabi-profile}"

RECONFIGURE=false
USE_TURN_PROFILE="${USE_TURN_PROFILE:-true}"
USE_SRT_GATEWAY_PROFILE="${USE_SRT_GATEWAY_PROFILE:-auto}"
USE_SFU_PROFILE="${USE_SFU_PROFILE:-auto}"
USE_TUNNEL_PROFILE="${USE_TUNNEL_PROFILE:-auto}"
TUNNEL_CONNECTOR="${TUNNEL_CONNECTOR:-named}"
PRUNE_DANGLING_IMAGES="${PRUNE_DANGLING_IMAGES:-false}"
PRUNE_STOPPED_CONTAINERS="${PRUNE_STOPPED_CONTAINERS:-false}"
WABI_CONFIG_HAS_VIDEO_COMPRESSION_METRICS=false
WABI_CONFIG_VIDEO_COMPRESSION_METRICS_VALUE=""
WABI_CONFIG_HAS_ENABLE_MEDIA_GATEWAY=false
WABI_CONFIG_ENABLE_MEDIA_GATEWAY_VALUE=""
WABI_CONFIG_HAS_SFU_PROVIDER=false
WABI_CONFIG_SFU_PROVIDER_VALUE=""
WABI_CONFIG_HAS_LIVEKIT_URL=false
WABI_CONFIG_LIVEKIT_URL_VALUE=""
WABI_CONFIG_HAS_LIVEKIT_API_KEY=false
WABI_CONFIG_LIVEKIT_API_KEY_VALUE=""
WABI_CONFIG_HAS_LIVEKIT_API_SECRET=false
WABI_CONFIG_LIVEKIT_API_SECRET_VALUE=""
WABI_CONFIG_HAS_GIPHY_API_KEY=false
WABI_CONFIG_GIPHY_API_KEY_VALUE=""
WABI_CONFIG_HAS_PLUGINS_ENABLED=false
WABI_CONFIG_PLUGINS_ENABLED_VALUE=""
WABI_CONFIG_HAS_PLUGINS_ALLOW_INSTALL=false
WABI_CONFIG_PLUGINS_ALLOW_INSTALL_VALUE=""
WABI_CONFIG_HAS_STATE_OUTBOX_PATH=false
WABI_CONFIG_STATE_OUTBOX_PATH_VALUE=""
WABI_CONFIG_HAS_STATE_OUTBOX_REDACT_SENSITIVE=false
WABI_CONFIG_STATE_OUTBOX_REDACT_SENSITIVE_VALUE=""
WABI_CONFIG_HAS_STATE_OUTBOX_MAX_BYTES=false
WABI_CONFIG_STATE_OUTBOX_MAX_BYTES_VALUE=""
WABI_CONFIG_HAS_STATE_OUTBOX_TRUNCATE_MIN_BYTES=false
WABI_CONFIG_STATE_OUTBOX_TRUNCATE_MIN_BYTES_VALUE=""
WABI_CONFIG_HAS_STATE_PLANE_SCHEMA_VERSION=false
WABI_CONFIG_STATE_PLANE_SCHEMA_VERSION_VALUE=""
WABI_CONFIG_HAS_STATE_PLANE_SCHEMA_AUTO_APPLY=false
WABI_CONFIG_STATE_PLANE_SCHEMA_AUTO_APPLY_VALUE=""
WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_ENABLED=false
WABI_CONFIG_STATE_REDUCER_INGRESS_ENABLED_VALUE=""
WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE=false
WABI_CONFIG_STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE_VALUE=""
WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_MAX_SKEW_MS=false
WABI_CONFIG_STATE_REDUCER_INGRESS_MAX_SKEW_MS_VALUE=""
WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_MAX_BODY_BYTES=false
WABI_CONFIG_STATE_REDUCER_INGRESS_MAX_BODY_BYTES_VALUE=""
WABI_CONFIG_HAS_WEBHOOK_MAX_BODY_BYTES=false
WABI_CONFIG_WEBHOOK_MAX_BODY_BYTES_VALUE=""
WABI_CONFIG_HAS_WEBHOOK_ALLOW_PRIVATE_TARGETS=false
WABI_CONFIG_WEBHOOK_ALLOW_PRIVATE_TARGETS_VALUE=""
WABI_CONFIG_HAS_WEBHOOK_ALLOWED_HOSTS=false
WABI_CONFIG_WEBHOOK_ALLOWED_HOSTS_VALUE=""
WABI_CONFIG_HAS_WEBHOOK_MAX_DNS_RECORDS=false
WABI_CONFIG_WEBHOOK_MAX_DNS_RECORDS_VALUE=""
WABI_CONFIG_HAS_WEBHOOK_MAX_CONCURRENT_DELIVERIES=false
WABI_CONFIG_WEBHOOK_MAX_CONCURRENT_DELIVERIES_VALUE=""
WABI_CONFIG_HAS_WEBHOOK_MAX_EVENT_FANOUT=false
WABI_CONFIG_WEBHOOK_MAX_EVENT_FANOUT_VALUE=""
WABI_CONFIG_FRONT_DOOR_VALUE=""
WABI_CONFIG_PROXY_DOMAIN_VALUE=""
FRONT_DOOR=direct
PROXY_DOMAIN=""

usage() {
  cat <<'EOF'
Usage: scripts/launch.sh [options]

Single command for first-run setup + normal deployment updates.
If wabi.config exists in repo root, it is applied before CLI args.
Relay node setup is intentionally separate (use scripts/relay-launch.sh).

Options:
  --mode <authority|anchor>   Override WABI_MODE.
  --runtime <rust>            Override WABI_RUNTIME.
  --reconfigure            Regenerate .env and frontend/.env using setup defaults.
                           Saves a copy of both and keeps your own lines in .env.
  --no-turn-profile        Do not deploy coturn profile.
  --srt-gateway            Force deploy media-gateway profile.
  --no-srt-gateway         Force skip media-gateway profile.
  --tunnel                 Force deploy Cloudflare tunnel profile.
  --no-tunnel              Force skip Cloudflare tunnel profile.
  --tunnel-named           Use named tunnel connector (requires CLOUDFLARE_TUNNEL_TOKEN).
  --tunnel-quick           Use quick tunnel connector (ephemeral/testing only).
  --no-prune-images        Skip dangling image prune.
  --prune-stopped          Also prune all stopped containers.
  -h, --help               Show help.

Advanced environment overrides:
  WABI_MODE=authority|anchor           (default: authority)
  WABI_RUNTIME=rust                    (default: rust)
  WABI_DOMAIN=<domain|localhost|no>    (default: localhost)
  WABI_FRONT_DOOR=direct|proxy         (default: direct; proxy puts Wabi behind its own Caddy with HTTPS and opens port 3001 on 127.0.0.1 only)
  WABI_PROXY_DOMAIN=<domain>           (default: WABI_DOMAIN; the domain for WABI_FRONT_DOOR=proxy)
  TURN_EXTERNAL_IP=<ip>                (default: auto-detect or 127.0.0.1; 127.0.0.1 or a private address keeps the call relay off)
  GIPHY_KEY=<key>                      (default: empty)
  WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED=true|false (default: false)
  VITE_VIDEO_COMPRESSION_CLIENT_METRICS=true|false         (default: false)
  STATE_OUTBOX_PATH=<path>                                 (default: /app/data/state-plane-outbox.ndjson)
  STATE_OUTBOX_REDACT_SENSITIVE=true|false                 (default: true)
  STATE_OUTBOX_MAX_BYTES=<1048576-1073741824>             (default: 67108864)
  STATE_OUTBOX_TRUNCATE_MIN_BYTES=<1048576-STATE_OUTBOX_MAX_BYTES> (default: 16777216)
  STATE_PLANE_SCHEMA_VERSION=<1-1000>                      (default: 1)
  STATE_PLANE_SCHEMA_AUTO_APPLY=true|false                 (default: true)
  STATE_REDUCER_INGRESS_ENABLED=true|false                 (default: false)
  STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE=true|false       (default: true)
  STATE_REDUCER_INGRESS_MAX_SKEW_MS=<1000-3600000>         (default: 300000)
  STATE_REDUCER_INGRESS_MAX_BODY_BYTES=<4096-16777216>     (default: 1048576)
  WABI_PUBLIC_BACKEND_URL=<url>                            (default: empty; advertise direct backend URL for client failover)
  WABI_SERVER_INSTANCE_ID=<instance-id>                    (default: empty; runtime falls back to HOSTNAME)
  WABI_SERVER_REGION=<region>                              (default: empty; runtime falls back to local)
  WABI_SERVER_ROLE=<role>                                  (default: empty; runtime falls back to app)
  WABI_MESH_INSTANCE_URL_TEMPLATE=<url template>           (default: http://{instanceId}:8080)
  WABI_MESH_INGRESS_URL=<url>                              (default: empty)
  WABI_MESH_SHARED_TOKEN=<token>                           (default: empty)
  WEBHOOK_MAX_BODY_BYTES=<1024-1048576>                    (default: 65536)
  WEBHOOK_ALLOW_PRIVATE_TARGETS=true|false                 (default: false)
  WEBHOOK_ALLOWED_HOSTS=<csv host rules>                   (default: empty)
  WEBHOOK_MAX_DNS_RECORDS=<1-64>                           (default: 16)
  WEBHOOK_MAX_CONCURRENT_DELIVERIES=<1-100>                (default: 20)
  WEBHOOK_MAX_EVENT_FANOUT=<1-5000>                        (default: 250)
  USE_TURN_PROFILE=true|false          (default: true)
  USE_SRT_GATEWAY_PROFILE=auto|true|false (default: auto; true when MEDIA_SRT_GATEWAY_ENABLED=true)
  USE_SFU_PROFILE=auto|true|false      (default: auto; true when SFU_PROVIDER=livekit and LIVEKIT_URL/API_KEY/API_SECRET are set)
  USE_TUNNEL_PROFILE=auto|true|false   (default: auto; true when CLOUDFLARE_TUNNEL_TOKEN is set)
  TUNNEL_CONNECTOR=named|quick         (default: named)
  CLOUDFLARE_TUNNEL_TOKEN=<token>      (required when TUNNEL_CONNECTOR=named and tunnel profile enabled)
  SFU_PROVIDER=none|livekit            (default: none)
  PRUNE_DANGLING_IMAGES=true|false     (default: false; explicit opt-in)
  PRUNE_STOPPED_CONTAINERS=true|false  (default: false)
  WABI_CONTAINER_RUNTIME=auto|docker|podman (default: auto; prefers Docker when both are installed)
  WABI_CONFIG_FILE=<path>              (default: ./wabi.config)
EOF
}

generate_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 48 | tr -d '\n'
  else
    printf '%s' "$(date +%s)-$$-wabi-secret-$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' || echo fallback)"
  fi
}

generate_hex_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  else
    generate_secret | tr -dc 'A-Za-z0-9' | cut -c1-48
  fi
}

validate_prereqs() {
  if ! detect_compose_runtime; then
    exit 1
  fi
}

normalize_domain() {
  local raw="${1:-localhost}"
  local lowered="${raw,,}"
  if [[ -z "$raw" || "$lowered" == "no" ]]; then
    echo "localhost"
    return
  fi
  raw="${raw#http://}"
  raw="${raw#https://}"
  raw="${raw%%/*}"
  echo "${raw:-localhost}"
}

trim() {
  local value="${1-}"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

normalize_bool() {
  local raw
  raw="$(trim "${1-}")"
  case "${raw,,}" in
    1|true|yes|on)
      echo "true"
      ;;
    0|false|no|off)
      echo "false"
      ;;
    *)
      echo "${2:-false}"
      ;;
  esac
}

normalize_positive_int() {
  local raw min max fallback parsed
  raw="$(trim "${1-}")"
  fallback="${2:-1}"
  min="${3:-1}"
  max="${4:-2147483647}"

  if [[ -z "$raw" || ! "$raw" =~ ^[0-9]+$ ]]; then
    echo "$fallback"
    return
  fi

  parsed="$raw"
  if (( parsed < min )); then
    echo "$min"
    return
  fi
  if (( parsed > max )); then
    echo "$max"
    return
  fi
  echo "$parsed"
}

upsert_env_file_key() {
  local file="$1"
  local key="$2"
  local value="$3"

  if [[ ! -f "$file" ]]; then
    return
  fi

  # LC_ALL=C: in a UTF-8 locale sed's "." does not match a byte that is not
  # UTF-8, and the line would stay as it was.
  if LC_ALL=C grep -aEq "^${key}=" "$file"; then
    LC_ALL=C sed -i.bak -E "s|^${key}=.*$|${key}=${value}|" "$file"
    rm -f "${file}.bak"
    return
  fi

  printf '\n%s=%s\n' "$key" "$value" >> "$file"
}

# The call relay rules (the address check, the env-file reader and the
# shape checks of TurnEndpoint::parse in config.rs) live in
# scripts/lib/call-relay.sh, shared with scripts/deploy-clean.sh.
# turn_relay_host_from_external_ip and the shape checks come from there.

# Decides the server's call relay lines in .env (WABI_TURN_ENABLED,
# WABI_TURN_URI) and the secret coturn and the server share (TURN_HMAC_KEY).
# It switches the relay on only when this run starts coturn and it can write
# every relay line itself, switches its own setting off on a run that does not
# start coturn (LAUNCH_CALL_RELAY_SWITCH, read only by this script), never
# changes a relay line the operator set, never deletes a line, never prints a
# secret. Each relay line is read every way an env-file reader may read it
# (call_relay_read); the script stops only when the server refuses the line under
# every reading, and otherwise warns, writes nothing and lets the server decide.
# It checks before it writes: _relay_decide plans every relay value that will
# be in force and checks the planned values; a stop (exit 1) happens before
# anything is written, and only then does _relay_commit write the plan.
settle_call_relay_env() {
  local enabled_present="" enabled_certain="" enabled="" enabled_verdicts="" enabled_any_on=false
  local uri_present="" uri_certain="" uri_verdict="" uri_value="" uri_host="" uri_where="" shared_line=""
  local secret_present="" secret_certain="" secret_verdict="" secret_readings="" secret_key="" secret_match=""
  local mark_certain="" mark="" lines_certain=false crlf=false unsure_said=""
  local hmac_key="" hmac_readings="" host="" reason="" hmac_generate=false hmac_placeholder="" placeholder="" reading=""
  local plan_enabled="" plan_uri="" plan_switch="" paused_uri="" secret_in_force=""
  local RELAY_PRESENT="" RELAY_READINGS="" RELAY_OPAQUE="" RELAY_VERDICTS="" RELAY_VERDICT="" RELAY_CERTAIN=""
  local crlf_warning='[launch] Warning: .env has Windows line endings (CR). coturn gets TURN_HMAC_KEY and TURN_EXTERNAL_IP through this script with the CR kept and will not start. Save .env with Unix line endings (for example: cp .env .env.crlf-copy && sed -i "s/\r$//" .env) and run again.'

  # Names a line launch.sh cannot read for sure, once. Never prints a value.
  _relay_unsure() {
    if [[ "$unsure_said" != *" $1 "* ]]; then
      unsure_said+=" $1 "
      if [[ "$1" == "LAUNCH_CALL_RELAY_SWITCH" ]]; then
        # Only this script reads that line; the server never checks it.
        echo "[launch] Warning: launch.sh cannot be sure how it should read the $1 line in .env, so it left the relay lines as they are. Write that line as $1=value without a comment."
      else
        echo "[launch] Warning: launch.sh cannot be sure how Compose reads the $1 line in .env. The server checks it when it starts; if the server does not start, write that line as $1=value without a comment."
      fi
    fi
  }
  # Writes $1=$2 to .env, and gives coturn that value (through the shell) only
  # when the line is there: the server reads .env. Returns 1 when it is not.
  _relay_write() {
    upsert_env_file_key "$ENV_FILE" "$1" "$2"
    if ! LC_ALL=C grep -aqxF -- "$1=$2" "$ENV_FILE"; then
      echo "[launch] Warning: launch.sh could not write the $1 line in .env, so it stopped changing the relay lines there. The call relay is as .env says, whatever is said above. Fix that line by hand and run again."
      return 1
    fi
    export "$1=$2"
  }
  # Writes the plan. Switching on: TURN_HMAC_KEY, WABI_TURN_URI,
  # LAUNCH_CALL_RELAY_SWITCH, then WABI_TURN_ENABLED=true last. Switching off:
  # WABI_TURN_ENABLED=false first. A run stopped between two writes leaves
  # lines the server accepts, so the first line that is not written ends it.
  # "|| return 0" also turns set -e off inside upsert_env_file_key: a sed that
  # fails there no longer ends the script, _relay_write notices instead. When
  # .env cannot be written at all, the later upsert calls still end the script.
  _relay_commit() {
    if [[ "$plan_enabled" == "false" ]]; then
      _relay_write WABI_TURN_ENABLED false || return 0
      [[ -z "$plan_switch" ]] || _relay_write LAUNCH_CALL_RELAY_SWITCH "$plan_switch" || true
      return 0
    fi
    if [[ "$hmac_generate" == "true" ]]; then
      _relay_write TURN_HMAC_KEY "$hmac_key" || return 0
      call_relay_read "$ENV_FILE" TURN_SHARED_SECRET
      if [[ -n "$RELAY_READINGS" ]]; then
        echo "[launch] Wrote TURN_HMAC_KEY, the secret coturn and the server both read. TURN_SHARED_SECRET in .env was never read by anything; you may delete that line."
      else
        echo "[launch] Wrote TURN_HMAC_KEY, the secret coturn and the server both read."
      fi
    fi
    [[ -z "$plan_uri" ]] || _relay_write WABI_TURN_URI "$plan_uri" || return 0
    [[ -z "$plan_switch" ]] || _relay_write LAUNCH_CALL_RELAY_SWITCH "$plan_switch" || return 0
    [[ -z "$plan_enabled" ]] || _relay_write WABI_TURN_ENABLED "$plan_enabled" || return 0
    return 0
  }
  # Sets secret_in_force to what the server will sign with once the plan is
  # written: set, blank (WABI_TURN_SECRET certainly empty), hmac_maybe
  # (TURN_HMAC_KEY has more than one reading, so coturn, which gets bash's
  # reading, and the server, which reads env_file, may get different keys) or
  # uncertain. Called only on runs that start coturn.
  _relay_secret_in_force() {
    if [[ "$secret_present" != "no" ]]; then
      if [[ "$secret_present" != "yes" || "$secret_certain" != "true" ]]; then
        secret_in_force=uncertain
      elif [[ "$secret_verdict" == "blank" ]]; then
        secret_in_force=blank
      else
        secret_in_force=set
      fi
    elif [[ "$hmac_generate" == "true" ]]; then
      secret_in_force=set
    else
      call_relay_verdict_of TURN_HMAC_KEY "$ENV_FILE"
      if [[ "$RELAY_CERTAIN" == "true" && "$RELAY_VERDICT" == "set" && "$RELAY_READINGS" == *$'\n'* ]]; then
        secret_in_force=hmac_maybe
      elif [[ "$RELAY_CERTAIN" == "true" && "$RELAY_VERDICT" == "set" ]]; then
        secret_in_force=set
      else
        secret_in_force=uncertain
      fi
    fi
  }
  # Prints why the relay stays off when the secret in force is not set.
  _relay_secret_off_message() {
    if [[ "$secret_in_force" == "blank" ]]; then
      echo "[launch] Call relay: off. WABI_TURN_SECRET in .env is empty, and the server treats that as no secret. Delete that line (TURN_HMAC_KEY is used instead) and run again."
    elif [[ "$secret_in_force" == "hmac_maybe" ]]; then
      echo "[launch] Call relay: off. coturn and the server may read TURN_HMAC_KEY in .env differently (launch.sh cannot be sure how Compose reads that line), so launch.sh left the relay off. Write that line as TURN_HMAC_KEY=value without a comment, and run again."
    else
      echo "[launch] Call relay: off. launch.sh cannot read the relay secret in .env for sure, so it left the relay off."
    fi
  }
  # Prints the number of the line in .env that is in force (the last one).
  _relay_line_number() {
    LC_ALL=C grep -anE "^$1=" "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d: -f1 || true
  }
  # The report for an address call_relay_where takes to be another machine's.
  _relay_elsewhere_line() {
    echo "[launch] Call relay: on, using WABI_TURN_URI from .env (set by you), which names $CALL_RELAY_URI_HOST, while TURN_EXTERNAL_IP gives $host. The coturn this run started is not that relay; that relay must use the same secret as the server. If WABI_TURN_URI should name this machine, fix it."
  }

  # Plans and checks the relay lines. It writes nothing: it sets
  # hmac_generate, hmac_key and the plan_* values, which _relay_commit writes.
  # Its only stops (exit 1) therefore come before any write.
  _relay_decide() {
  call_relay_verdict_of WABI_TURN_ENABLED "$ENV_FILE"
  enabled_present="$RELAY_PRESENT"; enabled_certain="$RELAY_CERTAIN"
  enabled="$RELAY_VERDICT"; enabled_verdicts="$RELAY_VERDICTS"
  if [[ "$enabled_certain" == "true" ]]; then
    enabled_any_on=false
    [[ "$enabled" != "on" ]] || enabled_any_on=true
  elif [[ $'\n'"$enabled_verdicts"$'\n' == *$'\n'on$'\n'* ]]; then
    enabled_any_on=true
  fi
  call_relay_verdict_of WABI_TURN_URI "$ENV_FILE"
  uri_present="$RELAY_PRESENT"; uri_certain="$RELAY_CERTAIN"
  call_relay_verdict_of WABI_TURN_SECRET "$ENV_FILE"
  secret_present="$RELAY_PRESENT"; secret_certain="$RELAY_CERTAIN"
  secret_verdict="$RELAY_VERDICT"; secret_readings="$RELAY_READINGS"
  call_relay_verdict_of LAUNCH_CALL_RELAY_SWITCH "$ENV_FILE"
  mark_certain="$RELAY_CERTAIN"; mark="$RELAY_VERDICT"
  if [[ "$enabled_certain" == "true" && "$uri_certain" == "true" && "$mark_certain" == "true" ]]; then
    lines_certain=true
  fi
  if grep -q $'\r' "$ENV_FILE" 2>/dev/null; then
    crlf=true
  fi

  # (a) Values the server refuses to start with under every reading. Nothing
  # below rewrites them.
  if [[ "$enabled_certain" == "true" && "$enabled" == "refused" ]]; then
    echo "[launch] WABI_TURN_ENABLED in .env is not true or false (line $(_relay_line_number WABI_TURN_ENABLED)). The server refuses to start like that. Fix or delete that line and run again." >&2
    exit 1
  fi

  if [[ "$USE_TURN_PROFILE" == "true" ]]; then
    # coturn reads TURN_HMAC_KEY; write one only when the file certainly has
    # none: no line, a plain line whose every reading is empty or a
    # placeholder, or a plain placeholder with any comment behind it
    # (upsert_env_file_key then replaces that line in place).
    call_relay_verdict_of TURN_HMAC_KEY "$ENV_FILE"
    hmac_readings="$RELAY_READINGS"
    hmac_key="$(call_relay_first_reading)"
    hmac_placeholder=false
    if [[ "$RELAY_PRESENT" == "yes" && "$RELAY_OPAQUE" == "false" ]]; then
      hmac_placeholder=true
      while IFS= read -r reading; do
        reading="$(call_relay_trim "$reading")"
        if [[ -n "$reading" && "$reading" != REPLACE_ME* && "$reading" != replace_with* ]]; then
          hmac_placeholder=false
        fi
      done <<< "$RELAY_READINGS"
    elif [[ "$RELAY_PRESENT" == "yes" ]]; then
      # A comment that ends in a letter outside ASCII makes the reader unsure
      # of the line, but no reading of it holds a key. The first pattern is
      # call_relay_read's, so this looks at the line in force. A quote must be
      # closed before the comment: an open one can run on to the next line.
      placeholder='(REPLACE_ME|replace_with)[A-Za-z0-9_-]*'
      if LC_ALL=C grep -aE '^[^[:graph:]]*(export[^[:graph:]]+)?TURN_HMAC_KEY[^[:graph:]]*[=:]' "$ENV_FILE" | tail -n 1 \
        | LC_ALL=C grep -aqE "^TURN_HMAC_KEY=($placeholder|\"$placeholder\"|'$placeholder')[[:blank:]]+#"; then
        hmac_placeholder=true
      fi
    fi
    if [[ "$RELAY_PRESENT" == "no" || "$hmac_placeholder" == "true" ]]; then
      # To be generated: written by _relay_commit, never before an exit 1.
      hmac_key="$(generate_secret)"
      hmac_readings="$hmac_key"
      hmac_generate=true
    fi
  fi

  # An uncertain switch that is on under no reading: the server decides.
  if [[ "$enabled_certain" != "true" && "$enabled_any_on" != "true" ]]; then
    _relay_unsure WABI_TURN_ENABLED
    return 0
  fi

  if [[ "$USE_TURN_PROFILE" == "true" ]]; then
    # (b) This run starts coturn.
    host="$(turn_relay_host_from_external_ip "${TURN_EXTERNAL_IP:-}")"
    reason="$(turn_relay_host_from_external_ip "${TURN_EXTERNAL_IP:-}" reason)"

    if [[ "$enabled_certain" != "true" ]]; then
      : # Reported after step (d).
    elif [[ "$enabled" == "off" && "$enabled_present" != "no" ]]; then
      if [[ "$mark" == "paused" && "$mark_certain" == "true" ]]; then
        # Switch back on only when the URI in force is one the server accepts
        # and the secret in force is set.
        call_relay_verdict_of WABI_TURN_URI "$ENV_FILE"
        paused_uri=""
        if [[ "$RELAY_CERTAIN" != "true" ]]; then
          paused_uri="a line launch.sh cannot read for sure"
        elif [[ "$RELAY_PRESENT" == "no" || -z "$(call_relay_first_reading)" ]]; then
          paused_uri="missing"
        elif [[ "$RELAY_VERDICT" != "ok" ]]; then
          paused_uri="not an address the server accepts"
        fi
        _relay_secret_in_force
        if [[ -n "$paused_uri" ]]; then
          echo "[launch] Call relay: off. launch.sh paused its own relay switch earlier, but WABI_TURN_URI in .env is $paused_uri, so it was left off. Fix that line, or delete the WABI_TURN_ENABLED, WABI_TURN_URI and LAUNCH_CALL_RELAY_SWITCH lines so launch.sh writes them again, and run again."
        elif [[ "$secret_in_force" != "set" ]]; then
          _relay_secret_off_message
        else
          plan_switch=on
          plan_enabled=true
          enabled="on"; enabled_any_on=true
        fi
      elif [[ "$mark_certain" != "true" ]]; then
        _relay_unsure LAUNCH_CALL_RELAY_SWITCH
        echo "[launch] Call relay: off. WABI_TURN_ENABLED=false in .env, and launch.sh did not switch it on because it cannot be sure how to read the lines named above."
      else
        echo "[launch] Call relay: off. coturn is running, but WABI_TURN_ENABLED=false in .env, so the server hands out no relay passwords."
      fi
    elif [[ "$enabled" == "off" ]]; then
      if [[ "$secret_present" != "no" && "$secret_certain" != "true" ]]; then
        _relay_unsure WABI_TURN_SECRET
        echo "[launch] Call relay: off. launch.sh did not switch it on because it cannot be sure how Compose reads WABI_TURN_SECRET."
      elif [[ "$secret_present" == "yes" && "$secret_verdict" == "blank" ]]; then
        echo "[launch] Call relay: off. WABI_TURN_SECRET in .env is empty, and the server treats that as no secret. Delete that line (TURN_HMAC_KEY is used instead) and run again."
      elif [[ "$secret_present" == "yes" && "$(call_relay_compare "$secret_readings" "$hmac_readings")" == "differs" ]]; then
        echo "[launch] Call relay: off. WABI_TURN_SECRET in .env differs from TURN_HMAC_KEY, so coturn would refuse the server's relay passwords. Remove WABI_TURN_SECRET or make the two equal, and run again."
      elif [[ "$secret_present" == "yes" && "$(call_relay_compare "$secret_readings" "$hmac_readings")" == "maybe" ]]; then
        echo "[launch] Call relay: off. WABI_TURN_SECRET in .env may differ from TURN_HMAC_KEY (launch.sh cannot be sure how Compose reads those lines), so coturn could refuse the server's relay passwords. Remove WABI_TURN_SECRET or write both as KEY=value without a comment, and run again."
      elif [[ "$uri_present" != "no" ]]; then
        echo "[launch] Call relay: off. WABI_TURN_URI is set in .env but WABI_TURN_ENABLED is not. If that address is right, set WABI_TURN_ENABLED=true yourself."
      elif [[ -z "$host" && "$reason" == "private" ]]; then
        echo "[launch] Call relay: off. TURN_EXTERNAL_IP (${TURN_EXTERNAL_IP:-}) is a private address, so only devices on this network could reach the relay. Set TURN_EXTERNAL_IP to this machine's public IP in .env and run again."
      elif [[ -z "$host" ]]; then
        echo "[launch] Call relay: off. coturn was started, but TURN_EXTERNAL_IP (${TURN_EXTERNAL_IP:-}) is not an address other devices can reach. Set TURN_EXTERNAL_IP to this machine's public IP in .env and run again."
      elif [[ "$lines_certain" != "true" ]]; then
        _relay_unsure LAUNCH_CALL_RELAY_SWITCH
        echo "[launch] Call relay: off. launch.sh did not switch it on because it cannot be sure how to read LAUNCH_CALL_RELAY_SWITCH."
      elif ! call_relay_uri_ok "turn:$host:3478"; then
        echo "[launch] Call relay: off. launch.sh could not build a relay address from TURN_EXTERNAL_IP that the server accepts. Set TURN_EXTERNAL_IP to this machine's public IP in .env and run again."
      else
        _relay_secret_in_force
        if [[ "$secret_in_force" != "set" ]]; then
          _relay_secret_off_message
        else
          plan_uri="turn:$host:3478"
          plan_switch=on
          plan_enabled=true
          enabled="on"; enabled_any_on=true
        fi
      fi
    fi
  else
    # (c) This run does not start coturn.
    if [[ "$enabled_certain" == "true" && "$enabled" == "on" && ( "$mark" == "on" || "$mark_certain" != "true" ) ]]; then
      [[ "$mark_certain" == "true" ]] || _relay_unsure LAUNCH_CALL_RELAY_SWITCH
      if [[ "$lines_certain" == "true" ]]; then
        plan_enabled=false
        plan_switch=paused
        enabled="off"; enabled_any_on=false
        echo "[launch] Call relay: off. This run did not start coturn, so the relay setting this script switched on earlier is now off. coturn from an earlier run may still be running; stop it with: ${COMPOSE_DISPLAY:-docker compose} -f ${COMPOSE_FILE:-docker-compose.yml} --profile turn stop coturn."
      fi
      # Otherwise an uncertain line keeps the switch as it is; (d) reports it.
    elif [[ "$enabled_any_on" == "true" ]]; then
      : # Reported after step (d), once the server would accept the lines.
    else
      echo "[launch] Call relay: off. This run did not start a relay. 1:1 calls between different networks fall back to this server after a few seconds; direct-only calls, direct DMs and direct file sends between different home networks may not connect. See docs/deployment/TURN_SETUP.md."
    fi
  fi

  # (d) What the server checks at start (config.rs TurnStartupConfig), under
  # every reading of each line.
  if [[ "$enabled_any_on" != "true" ]]; then
    return 0
  fi
  call_relay_verdict_of WABI_TURN_URI "$ENV_FILE"
  uri_present="$RELAY_PRESENT"; uri_certain="$RELAY_CERTAIN"; uri_verdict="$RELAY_VERDICT"
  uri_value="$(call_relay_first_reading)"
  if [[ -n "$plan_uri" ]]; then
    # The planned value, checked above with call_relay_uri_ok.
    uri_present=yes; uri_certain=true; uri_verdict=ok; uri_value="$plan_uri"
  fi
  if [[ "$secret_present" == "yes" ]]; then
    secret_key=WABI_TURN_SECRET
  elif [[ "$secret_present" == "maybe" ]]; then
    secret_key=WABI_TURN_SECRET
    secret_certain=false
  else
    secret_key=TURN_HMAC_KEY
    call_relay_verdict_of TURN_HMAC_KEY "$ENV_FILE"
    secret_certain="$RELAY_CERTAIN"; secret_verdict="$RELAY_VERDICT"
    if [[ "$hmac_generate" == "true" ]]; then
      # The key this run will write.
      secret_certain=true; secret_verdict=set
    fi
  fi
  if [[ "$secret_present" == "maybe" ]]; then
    secret_verdict=mixed
  fi

  if [[ "$enabled_certain" == "true" && "$uri_certain" == "true" && "$uri_verdict" == "refused" ]]; then
    if [[ "$uri_present" == "no" || -z "$uri_value" ]]; then
      echo "[launch] WABI_TURN_ENABLED is true in .env but WABI_TURN_URI is empty or missing, and the server refuses to start like that. Set WABI_TURN_URI (for example turn:<public IP>:3478) or set WABI_TURN_ENABLED=false, and run again." >&2
    else
      echo "[launch] WABI_TURN_URI in .env is not an address the server accepts (line $(_relay_line_number WABI_TURN_URI): $(call_relay_uri_reason "$uri_value")). The server refuses to start like that. Fix that line or set WABI_TURN_ENABLED=false, and run again." >&2
    fi
    exit 1
  fi
  if [[ "$enabled_certain" == "true" && "$secret_certain" == "true" && ( "$secret_verdict" == "blank" || "$secret_verdict" == "missing" ) ]]; then
    if [[ "$secret_key" == "WABI_TURN_SECRET" ]]; then
      echo "[launch] WABI_TURN_ENABLED is true in .env but WABI_TURN_SECRET is empty, and the server refuses to start like that. Delete the WABI_TURN_SECRET line (TURN_HMAC_KEY is used instead) or set WABI_TURN_ENABLED=false, and run again." >&2
    else
      echo "[launch] WABI_TURN_ENABLED is true in .env but TURN_HMAC_KEY is empty, and the server refuses to start like that. Set TURN_HMAC_KEY (the secret coturn also reads) or set WABI_TURN_ENABLED=false, and run again." >&2
    fi
    exit 1
  fi

  uri_where=unknown
  if [[ "$USE_TURN_PROFILE" == "true" && "$uri_certain" == "true" && "$uri_verdict" == "ok" && -n "$host" ]]; then
    call_relay_where "$uri_value" "$host"
    uri_where="$CALL_RELAY_WHERE"
  fi
  if [[ "$enabled_certain" != "true" || "$uri_certain" != "true" || "$secret_certain" != "true" ]]; then
    [[ "$enabled_certain" == "true" ]] || _relay_unsure WABI_TURN_ENABLED
    [[ "$uri_certain" == "true" ]] || _relay_unsure WABI_TURN_URI
    [[ "$secret_certain" == "true" ]] || _relay_unsure "$secret_key"
    if [[ ! ( "$uri_certain" == "true" && "$uri_verdict" == "refused" ) \
      && ! ( "$secret_certain" == "true" && ( "$secret_verdict" == "blank" || "$secret_verdict" == "missing" ) ) ]]; then
      if [[ "$enabled_certain" == "true" && "$uri_where" == "elsewhere" ]]; then
        # The URI line is certain and names another address; say so even
        # though another line is uncertain.
        _relay_elsewhere_line
      else
        echo "[launch] Call relay: on, as far as launch.sh can tell from .env."
      fi
    fi
    if [[ "$USE_TURN_PROFILE" == "true" && "$crlf" == "true" ]]; then
      echo "$crlf_warning"
    fi
    return 0
  fi

  if [[ "$USE_TURN_PROFILE" != "true" ]]; then
    echo "[launch] Call relay: on, using WABI_TURN_URI from .env (set by you). This run did not start or update coturn; that relay must use the same secret as the server."
    return 0
  fi
  secret_match=equal
  if [[ "$secret_present" == "yes" ]]; then
    secret_match="$(call_relay_compare "$secret_readings" "$hmac_readings")"
  elif [[ "$hmac_readings" == *$'\n'* ]]; then
    # coturn gets bash's reading of TURN_HMAC_KEY; the server reads env_file.
    secret_match=hmac_maybe
  fi
  # Where the URI points, compared with TURN_EXTERNAL_IP.
  call_relay_where "$uri_value" "$host"
  uri_where="$CALL_RELAY_WHERE"
  if [[ "$uri_where" == "elsewhere" ]]; then
    _relay_elsewhere_line
    [[ "$crlf" != "true" ]] || echo "$crlf_warning"
    return 0
  fi
  if [[ "$uri_where" == "unknown" && "$secret_match" == "differs" ]]; then
    echo "[launch] Warning: WABI_TURN_SECRET differs from TURN_HMAC_KEY. If WABI_TURN_URI names the coturn this run started, coturn would refuse the server's relay passwords; if it names another relay, that relay must use WABI_TURN_SECRET."
  elif [[ "$uri_where" == "unknown" && "$secret_match" == "hmac_maybe" ]]; then
    echo "[launch] Warning: coturn and the server may read TURN_HMAC_KEY in .env differently (launch.sh cannot be sure how Compose reads that line). If WABI_TURN_URI names the coturn this run started, coturn could refuse the server's relay passwords; if it names another relay, that relay must use the same secret as the server. Write that line as TURN_HMAC_KEY=value without a comment."
  elif [[ "$uri_where" == "unknown" && "$secret_match" == "maybe" ]]; then
    echo "[launch] Warning: WABI_TURN_SECRET may differ from TURN_HMAC_KEY (launch.sh cannot be sure how Compose reads those lines). If WABI_TURN_URI names the coturn this run started, coturn could refuse the server's relay passwords; if it names another relay, that relay must use WABI_TURN_SECRET."
  elif [[ "$secret_match" == "differs" ]]; then
    # The server signs with WABI_TURN_SECRET; coturn checks TURN_HMAC_KEY.
    echo "[launch] Warning: WABI_TURN_SECRET in .env differs from TURN_HMAC_KEY, so coturn would refuse the server's relay passwords. Remove WABI_TURN_SECRET or make the two equal, and run again."
  elif [[ "$secret_match" == "hmac_maybe" ]]; then
    echo "[launch] Warning: coturn and the server may read TURN_HMAC_KEY in .env differently (launch.sh cannot be sure how Compose reads that line), so coturn could refuse the server's relay passwords. Write that line as TURN_HMAC_KEY=value without a comment, and run again."
  elif [[ "$secret_match" == "maybe" ]]; then
    echo "[launch] Warning: WABI_TURN_SECRET in .env may differ from TURN_HMAC_KEY (launch.sh cannot be sure how Compose reads those lines), so coturn could refuse the server's relay passwords. Remove WABI_TURN_SECRET or write both as KEY=value without a comment, and run again."
  fi
  shared_line="coturn and the server share TURN_HMAC_KEY. People outside your network need UDP and TCP port 3478 and UDP ports 49160-49200 open to this machine. A Cloudflare tunnel does not carry these ports. If calls get slower, set WABI_TURN_ENABLED=false in .env and run again."
  if [[ "$crlf" == "true" ]]; then
    echo "$crlf_warning"
  elif [[ "$uri_where" == "unknown" && "$secret_match" != "equal" ]]; then
    : # The warning above is the whole report.
  elif [[ "$secret_match" == "differs" ]]; then
    echo "[launch] Call relay: set on at $uri_value, but calls cannot use it until those two secrets match."
  elif [[ "$secret_match" == "maybe" ]]; then
    echo "[launch] Call relay: set on at $uri_value, but calls cannot use it if those two secrets differ."
  elif [[ "$secret_match" == "hmac_maybe" ]]; then
    echo "[launch] Call relay: set on at $uri_value, but calls cannot use it if coturn and the server read TURN_HMAC_KEY differently."
  elif [[ "$uri_where" == "unknown" ]]; then
    echo "[launch] Call relay: on at $uri_value. If $uri_value points at this machine, $shared_line"
  else
    echo "[launch] Call relay: on at $uri_value. $shared_line"
  fi
  return 0
  }

  if [[ ! -f "$ENV_FILE" ]]; then
    return 0
  fi

  _relay_decide
  _relay_commit
  return 0
}

to_wabi_mode() {
  case "${1,,}" in
    starter|normal|community|authority)
      echo "authority"
      ;;
    anchor|regional_anchor)
      echo "anchor"
      ;;
    *)
      echo ""
      ;;
  esac
}

to_calls_mode() {
  case "${1,,}" in
    off|none|disabled)
      echo "off"
      ;;
    self_hosted_turn|self-hosted-turn|self_turn|self-hosted)
      echo "self_hosted_turn"
      ;;
    external_turn|external-turn|external)
      echo "external_turn"
      ;;
    *)
      echo ""
      ;;
  esac
}

apply_calls_mode() {
  local calls_mode="$1"
  case "$calls_mode" in
    off|external_turn)
      USE_TURN_PROFILE=false
      ;;
    self_hosted_turn)
      USE_TURN_PROFILE=true
      ;;
  esac
}

load_wabi_config() {
  if [[ ! -f "$WABI_CONFIG_FILE" ]]; then
    return
  fi

  echo "[launch] Loading operator config from $WABI_CONFIG_FILE"
  while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
    local line key value mode bool_value calls_mode
    line="${raw_line%%#*}"
    line="$(trim "$line")"
    [[ -z "$line" ]] && continue

    if [[ "$line" != *=* ]]; then
      echo "[launch] Ignoring malformed config line: $raw_line"
      continue
    fi

    key="$(trim "${line%%=*}")"
    value="$(trim "${line#*=}")"

    if [[ "$value" == \"*\" && "$value" == *\" ]]; then
      value="${value:1:${#value}-2}"
    elif [[ "$value" == \'*\' && "$value" == *\' ]]; then
      value="${value:1:${#value}-2}"
    fi

    case "${key^^}" in
      PROFILE)
        mode="$(to_wabi_mode "$value")"
        if [[ -n "$mode" ]]; then
          WABI_MODE="$mode"
        fi
        ;;
      RUNTIME)
        case "${value,,}" in
          rust) WABI_RUNTIME="rust" ;;
        esac
        ;;
      DOMAIN)
        WABI_DOMAIN="$value"
        ;;
      FRONT_DOOR)
        WABI_CONFIG_FRONT_DOOR_VALUE="$value"
        ;;
      PROXY_DOMAIN)
        WABI_CONFIG_PROXY_DOMAIN_VALUE="$value"
        ;;
      CALLS)
        calls_mode="$(to_calls_mode "$value")"
        if [[ -n "$calls_mode" ]]; then
          WABI_CALLS_MODE="$calls_mode"
          apply_calls_mode "$calls_mode"
        fi
        ;;
      ENABLE_RELAYS)
        echo "[launch] ENABLE_RELAYS is managed separately now (set VITE_ENABLE_RELAYS in frontend/.env and use scripts/relay-launch.sh)."
        ;;
      ENABLE_MEDIA_GATEWAY)
        bool_value="$(normalize_bool "$value" "false")"
        MEDIA_SRT_GATEWAY_ENABLED="$bool_value"
        WABI_CONFIG_HAS_ENABLE_MEDIA_GATEWAY=true
        WABI_CONFIG_ENABLE_MEDIA_GATEWAY_VALUE="$bool_value"
        if [[ "$bool_value" == "true" ]]; then
          USE_SRT_GATEWAY_PROFILE=true
        else
          USE_SRT_GATEWAY_PROFILE=false
        fi
        ;;
      ENABLE_SFU)
        bool_value="$(normalize_bool "$value" "false")"
        if [[ "$bool_value" == "true" ]]; then
          USE_SFU_PROFILE=true
          SFU_PROVIDER="livekit"
          WABI_CONFIG_HAS_SFU_PROVIDER=true
          WABI_CONFIG_SFU_PROVIDER_VALUE="livekit"
        else
          USE_SFU_PROFILE=false
          SFU_PROVIDER="none"
          WABI_CONFIG_HAS_SFU_PROVIDER=true
          WABI_CONFIG_SFU_PROVIDER_VALUE="none"
        fi
        ;;
      SFU_PROVIDER)
        case "${value,,}" in
          livekit|none)
            SFU_PROVIDER="${value,,}"
            WABI_CONFIG_HAS_SFU_PROVIDER=true
            WABI_CONFIG_SFU_PROVIDER_VALUE="${value,,}"
            ;;
        esac
        ;;
      LIVEKIT_URL)
        LIVEKIT_URL="$value"
        WABI_CONFIG_HAS_LIVEKIT_URL=true
        WABI_CONFIG_LIVEKIT_URL_VALUE="$value"
        ;;
      LIVEKIT_API_KEY)
        LIVEKIT_API_KEY="$value"
        WABI_CONFIG_HAS_LIVEKIT_API_KEY=true
        WABI_CONFIG_LIVEKIT_API_KEY_VALUE="$value"
        ;;
      LIVEKIT_API_SECRET)
        LIVEKIT_API_SECRET="$value"
        WABI_CONFIG_HAS_LIVEKIT_API_SECRET=true
        WABI_CONFIG_LIVEKIT_API_SECRET_VALUE="$value"
        ;;
      GIPHY_API_KEY)
        GIPHY_KEY="$value"
        WABI_CONFIG_HAS_GIPHY_API_KEY=true
        WABI_CONFIG_GIPHY_API_KEY_VALUE="$value"
        ;;
      PLUGINS_ENABLED)
        PLUGINS_ENABLED="$(normalize_bool "$value" "false")"
        WABI_CONFIG_HAS_PLUGINS_ENABLED=true
        WABI_CONFIG_PLUGINS_ENABLED_VALUE="$(normalize_bool "$value" "false")"
        ;;
      PLUGINS_ALLOW_INSTALL)
        PLUGINS_ALLOW_INSTALL="$(normalize_bool "$value" "false")"
        WABI_CONFIG_HAS_PLUGINS_ALLOW_INSTALL=true
        WABI_CONFIG_PLUGINS_ALLOW_INSTALL_VALUE="$(normalize_bool "$value" "false")"
        ;;
      STATE_OUTBOX_PATH)
        WABI_CONFIG_HAS_STATE_OUTBOX_PATH=true
        WABI_CONFIG_STATE_OUTBOX_PATH_VALUE="$value"
        ;;
      STATE_OUTBOX_REDACT_SENSITIVE)
        WABI_CONFIG_HAS_STATE_OUTBOX_REDACT_SENSITIVE=true
        WABI_CONFIG_STATE_OUTBOX_REDACT_SENSITIVE_VALUE="$(normalize_bool "$value" "true")"
        ;;
      STATE_OUTBOX_MAX_BYTES)
        WABI_CONFIG_HAS_STATE_OUTBOX_MAX_BYTES=true
        WABI_CONFIG_STATE_OUTBOX_MAX_BYTES_VALUE="$(normalize_positive_int "$value" "67108864" "1048576" "1073741824")"
        ;;
      STATE_OUTBOX_TRUNCATE_MIN_BYTES)
        WABI_CONFIG_HAS_STATE_OUTBOX_TRUNCATE_MIN_BYTES=true
        WABI_CONFIG_STATE_OUTBOX_TRUNCATE_MIN_BYTES_VALUE="$(normalize_positive_int "$value" "16777216" "1048576" "1073741824")"
        ;;
      STATE_PLANE_SCHEMA_VERSION)
        WABI_CONFIG_HAS_STATE_PLANE_SCHEMA_VERSION=true
        WABI_CONFIG_STATE_PLANE_SCHEMA_VERSION_VALUE="$(normalize_positive_int "$value" "1" "1" "1000")"
        ;;
      STATE_PLANE_SCHEMA_AUTO_APPLY)
        WABI_CONFIG_HAS_STATE_PLANE_SCHEMA_AUTO_APPLY=true
        WABI_CONFIG_STATE_PLANE_SCHEMA_AUTO_APPLY_VALUE="$(normalize_bool "$value" "true")"
        ;;
      STATE_REDUCER_INGRESS_ENABLED)
        WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_ENABLED=true
        WABI_CONFIG_STATE_REDUCER_INGRESS_ENABLED_VALUE="$(normalize_bool "$value" "false")"
        ;;
      STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE)
        WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE=true
        WABI_CONFIG_STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE_VALUE="$(normalize_bool "$value" "true")"
        ;;
      STATE_REDUCER_INGRESS_MAX_SKEW_MS)
        WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_MAX_SKEW_MS=true
        WABI_CONFIG_STATE_REDUCER_INGRESS_MAX_SKEW_MS_VALUE="$(normalize_positive_int "$value" "300000" "1000" "3600000")"
        ;;
      STATE_REDUCER_INGRESS_MAX_BODY_BYTES)
        WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_MAX_BODY_BYTES=true
        WABI_CONFIG_STATE_REDUCER_INGRESS_MAX_BODY_BYTES_VALUE="$(normalize_positive_int "$value" "1048576" "4096" "16777216")"
        ;;
      WABI_PUBLIC_BACKEND_URL)
        WABI_PUBLIC_BACKEND_URL="$value"
        ;;
      WABI_SERVER_INSTANCE_ID)
        WABI_SERVER_INSTANCE_ID="$value"
        ;;
      WABI_SERVER_REGION)
        WABI_SERVER_REGION="$value"
        ;;
      WABI_SERVER_ROLE)
        WABI_SERVER_ROLE="$value"
        ;;
      WABI_MESH_INSTANCE_URL_TEMPLATE)
        WABI_MESH_INSTANCE_URL_TEMPLATE="$value"
        ;;
      WABI_MESH_INGRESS_URL)
        WABI_MESH_INGRESS_URL="$value"
        ;;
      WABI_MESH_SHARED_TOKEN)
        WABI_MESH_SHARED_TOKEN="$value"
        ;;
      USE_TUNNEL_PROFILE)
        case "${value,,}" in
          auto|true|false)
            USE_TUNNEL_PROFILE="${value,,}"
            ;;
        esac
        ;;
      TUNNEL_CONNECTOR)
        case "${value,,}" in
          named|quick)
            TUNNEL_CONNECTOR="${value,,}"
            ;;
        esac
        ;;
      CLOUDFLARE_TUNNEL_TOKEN)
        CLOUDFLARE_TUNNEL_TOKEN="$value"
        ;;
      WEBHOOK_MAX_BODY_BYTES)
        WABI_CONFIG_HAS_WEBHOOK_MAX_BODY_BYTES=true
        WABI_CONFIG_WEBHOOK_MAX_BODY_BYTES_VALUE="$(normalize_positive_int "$value" "65536" "1024" "1048576")"
        ;;
      WEBHOOK_ALLOW_PRIVATE_TARGETS)
        WABI_CONFIG_HAS_WEBHOOK_ALLOW_PRIVATE_TARGETS=true
        WABI_CONFIG_WEBHOOK_ALLOW_PRIVATE_TARGETS_VALUE="$(normalize_bool "$value" "false")"
        ;;
      WEBHOOK_ALLOWED_HOSTS)
        WABI_CONFIG_HAS_WEBHOOK_ALLOWED_HOSTS=true
        WABI_CONFIG_WEBHOOK_ALLOWED_HOSTS_VALUE="$value"
        ;;
      WEBHOOK_MAX_DNS_RECORDS)
        WABI_CONFIG_HAS_WEBHOOK_MAX_DNS_RECORDS=true
        WABI_CONFIG_WEBHOOK_MAX_DNS_RECORDS_VALUE="$(normalize_positive_int "$value" "16" "1" "64")"
        ;;
      WEBHOOK_MAX_CONCURRENT_DELIVERIES)
        WABI_CONFIG_HAS_WEBHOOK_MAX_CONCURRENT_DELIVERIES=true
        WABI_CONFIG_WEBHOOK_MAX_CONCURRENT_DELIVERIES_VALUE="$(normalize_positive_int "$value" "20" "1" "100")"
        ;;
      WEBHOOK_MAX_EVENT_FANOUT)
        WABI_CONFIG_HAS_WEBHOOK_MAX_EVENT_FANOUT=true
        WABI_CONFIG_WEBHOOK_MAX_EVENT_FANOUT_VALUE="$(normalize_positive_int "$value" "250" "1" "5000")"
        ;;
      VIDEO_COMPRESSION_METRICS|VIDEO_COMPRESSION_CLIENT_METRICS)
        bool_value="$(normalize_bool "$value" "false")"
        WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED="$bool_value"
        VITE_VIDEO_COMPRESSION_CLIENT_METRICS="$bool_value"
        WABI_CONFIG_HAS_VIDEO_COMPRESSION_METRICS=true
        WABI_CONFIG_VIDEO_COMPRESSION_METRICS_VALUE="$bool_value"
        ;;
    esac
  done < "$WABI_CONFIG_FILE"
  # Compose fills these in; without a line in .env it looks in the environment.
  export WABI_SERVER_INSTANCE_ID WABI_SERVER_REGION WABI_SERVER_ROLE WABI_MESH_INSTANCE_URL_TEMPLATE \
    WABI_MESH_INGRESS_URL CLOUDFLARE_TUNNEL_TOKEN
}

enforce_profile_lock() {
  local locked_mode locked_runtime

  if [[ -f "$PROFILE_LOCK_FILE" ]]; then
    locked_mode="$(grep -E '^WABI_MODE=' "$PROFILE_LOCK_FILE" | head -1 | cut -d= -f2- || true)"
    locked_runtime="$(grep -E '^WABI_RUNTIME=' "$PROFILE_LOCK_FILE" | head -1 | cut -d= -f2- || true)"

    if [[ -n "$locked_mode" && "$locked_mode" != "$WABI_MODE" ]]; then
      echo "[launch] Profile lock mismatch: locked mode=$locked_mode, requested mode=$WABI_MODE" >&2
      echo "[launch] Explicit migration is required before changing deployment mode." >&2
      exit 1
    fi
    if [[ -n "$locked_runtime" && "$locked_runtime" != "$WABI_RUNTIME" ]]; then
      echo "[launch] Profile lock mismatch: locked runtime=$locked_runtime, requested runtime=$WABI_RUNTIME" >&2
      echo "[launch] Explicit migration is required before changing runtime." >&2
      exit 1
    fi
    return
  fi

  cat > "$PROFILE_LOCK_FILE" <<EOF
WABI_MODE=$WABI_MODE
WABI_RUNTIME=$WABI_RUNTIME
EOF
  echo "[launch] Wrote profile lock: $PROFILE_LOCK_FILE"
}

front_door_stop() {
  echo "[launch] $1" >&2
  echo "[launch] Nothing was changed or started." >&2
  exit 1
}

# One setting from wabi.config ($2) or, failing that, from the shell or .env. The
# answer is in FRONT_DOOR_VALUE. A shell value that says something else than the
# file stops the script, because one of the two would be ignored without a word.
front_door_pick() {
  local key="$1" from_config="$2" from_shell="${!1:-}"
  if [[ -n "$from_config" ]]; then
    FRONT_DOOR_VALUE="$from_config"
  elif ! front_door_value "$key" "$ENV_FILE"; then
    front_door_stop "The $key line in .env can be read in more than one way. Write it as $key=value with nothing before or behind it."
  elif [[ -z "$FRONT_DOOR_VALUE" ]]; then
    FRONT_DOOR_VALUE="$from_shell"
  fi
  if [[ -n "$from_shell" && "${from_shell,,}" != "${FRONT_DOOR_VALUE,,}" ]]; then
    front_door_stop "$key in the environment this script runs in differs from the one in wabi.config or .env. Unset it, or make the two equal."
  fi
}

# Decides FRONT_DOOR and PROXY_DOMAIN. Runs before anything is written or
# started, and stops there when a line cannot be used: going on without the proxy
# would open the server's port to everybody. With nothing set it changes nothing.
settle_front_door() {
  local domain=""
  front_door_from_env "$ENV_FILE"
  if [[ -n "$FRONT_DOOR_PROBLEM" && -z "$WABI_CONFIG_FRONT_DOOR_VALUE" ]]; then
    front_door_stop "$FRONT_DOOR_PROBLEM"
  fi
  if [[ "$FRONT_DOOR_SAVED" == "proxy" && -z "$WABI_CONFIG_FRONT_DOOR_VALUE" && -z "${WABI_FRONT_DOOR:-}" ]]; then
    FRONT_DOOR_VALUE=proxy # also when only COMPOSE_FILE says so
  else
    front_door_pick WABI_FRONT_DOOR "$WABI_CONFIG_FRONT_DOOR_VALUE"
  fi
  case "${FRONT_DOOR_VALUE,,}" in
    ""|direct) FRONT_DOOR=direct ;;
    proxy) FRONT_DOOR=proxy ;;
    *) front_door_stop "WABI_FRONT_DOOR must be direct or proxy." ;;
  esac
  if [[ "$FRONT_DOOR" == "direct" ]]; then
    front_door_value COMPOSE_FILE "$ENV_FILE" || true
    if [[ "$RELAY_READINGS" == *"$FRONT_DOOR_PROXY_FILE"* ]]; then
      front_door_stop "The front door is set to direct, but COMPOSE_FILE in .env names $FRONT_DOOR_PROXY_FILE. Remove that line and the COMPOSE_PROFILES line, and run again."
    fi
    return 0
  fi
  [[ "$FRONT_DOOR_TUNNEL_EDGE" == "false" ]] || front_door_stop "Use either the proxy or $FRONT_DOOR_TUNNEL_FILE, not both. Change FRONT_DOOR or the COMPOSE_FILE line in .env."

  front_door_value WABI_DOMAIN "$ENV_FILE" || true
  domain="$(normalize_domain "${WABI_DOMAIN:-$FRONT_DOOR_VALUE}")"
  domain="${domain,,}"
  [[ "$domain" != "localhost" ]] || domain=""
  front_door_pick WABI_PROXY_DOMAIN "$WABI_CONFIG_PROXY_DOMAIN_VALUE"
  PROXY_DOMAIN="${FRONT_DOOR_VALUE,,}"
  if [[ -n "$PROXY_DOMAIN" && -n "$domain" && "$PROXY_DOMAIN" != "$domain" ]]; then
    front_door_stop "WABI_PROXY_DOMAIN and WABI_DOMAIN disagree (in .env, wabi.config or the environment). Both must be the domain people open."
  fi
  PROXY_DOMAIN="${PROXY_DOMAIN:-$domain}"
  if [[ -z "$PROXY_DOMAIN" ]]; then
    front_door_stop "The proxy needs your domain. Set WABI_PROXY_DOMAIN in .env, for example WABI_PROXY_DOMAIN=wabi.example."
  fi
  if [[ ! "$PROXY_DOMAIN" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])$ ]]; then
    front_door_stop "WABI_PROXY_DOMAIN must be a domain name alone, such as wabi.example: no https://, no port, no slash and no IP address. A name with other letters goes in its xn-- form."
  fi
}

# Saves FILE beside itself before it is written again from scratch.
keep_copy() {
  local file="$1" base copy number=2
  [[ -s "$file" ]] || return 0
  base="$file.bak-$(date -u +%Y%m%dT%H%M%SZ)"
  copy="$base"
  while [[ -e "$copy" ]]; do
    copy="$base-$number"
    number=$((number + 1))
  done
  if ! (umask 077 && cp -- "$file" "$copy"); then
    rm -f -- "$copy"
    front_door_stop "Could not save a copy of ${file#"$ROOT_DIR/"}, so it was left as it is. Is the disk full, or the folder read-only?"
  fi
  echo "[launch] Saved the old ${file#"$ROOT_DIR/"} as ${copy#"$ROOT_DIR/"}. Lines you added by hand are in that copy. It holds your keys; delete it when you no longer need it."
}

# The names configure_defaults writes to .env, read from the function itself.
template_names() {
  declare -f configure_defaults | LC_ALL=C sed -nE 's/^([A-Z0-9_]+)=.*/\1/p'
}

QUOTED_ENV_VALUE='^("([^"\\]|\\.)*"|'\''[^'\'']*'\'')'

# Writes one setting of .env (TEXT; quotes can hold several lines) so that bash,
# which runs .env further down, reads it as Compose does and runs no word of it.
# A setting that is fine stays as written. ABOVE is what stands before it in the
# file. The answer is in ENV_SETTING. Returns 1 when this cannot be done for sure.
env_setting_for_bash() {
  local LC_ALL=C above="$1" text="$2" head value rest=""
  [[ "$text" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:] ]] || return 1
  head="${BASH_REMATCH[2]}="
  value="${text:${#BASH_REMATCH[0]}}"
  if [[ "$text" =~ ^(export[[:blank:]]+)?[A-Za-z_][A-Za-z0-9_]*= ]]; then
    head="${BASH_REMATCH[0]}"
  fi
  if [[ ! "$value" =~ ^([[:blank:]]+#.*|[[:blank:]]*)$ ]]; then
    value="${value#"${value%%[![:space:]]*}"}"
    if [[ "$value" == [\"\']* ]]; then
      [[ "$value" =~ $QUOTED_ENV_VALUE ]] || return 1
      rest="${value:${#BASH_REMATCH[0]}}"
      value="${BASH_REMATCH[0]}"
      # For Compose a quote behind a backslash does not close the value.
      [[ "$value" != \'*\\\' && "$value" != \"*\`* && "$value" != \"*'$('* ]] || return 1
      # Compose drops what follows the closing quote; bash would join it on.
      [[ "$rest" =~ ^[[:blank:]]*$ || "$rest" =~ ^[[:blank:]]+# ]] || rest=""
    else
      # For Compose a space and a # start a note.
      rest="$value"
      value="${value%% #*}"
      value="${value%"${value##*[![:space:]]}"}"
      rest="${rest:${#value}}"
      if [[ "$value" != *[[:space:]\;\&\|\<\>\(\)\`\"\']* && "$value" != *\\ ]]; then
        :
      elif [[ "$value" != *[\'\$]* && "$value" != *\\ ]]; then
        value="'$value'"
      elif [[ "$value" != *[\"\\\`]* && "$value" != *'$('* ]]; then
        value="\"$value\""
      else
        return 1
      fi
    fi
  fi
  ENV_SETTING="$head$value$rest"
  bash -aeuo pipefail <<< "$above$ENV_SETTING" > /dev/null 2>&1
}

# Whether this script wrote the relay lines in .env and nobody changed them since.
relay_lines_are_ours() {
  local host
  host="$(turn_relay_host_from_external_ip "$(call_relay_read_value TURN_EXTERNAL_IP "$ENV_FILE")")"
  [[ -n "$host" && "$(call_relay_read_value WABI_TURN_URI "$ENV_FILE")" == "turn:$host:3478" ]] || return 1
  call_relay_read "$ENV_FILE" WABI_TURN_SECRET
  [[ "$RELAY_PRESENT" == "no" ]] || return 1
  case "$(call_relay_read_value LAUNCH_CALL_RELAY_SWITCH "$ENV_FILE"):$(call_relay_read_value WABI_TURN_ENABLED "$ENV_FILE")" in
    on:true|paused:false) return 0 ;;
  esac
  return 1
}

# Collects in OWN_LINES what the operator has in .env and the template does not
# write, comments too. SKIP names the settings somebody else takes care of. A line
# is named by its number when its name may be no name but part of a wrapped key.
own_lines_to_keep() {
  local LC_ALL=C skip=" $1 " above index next line text key value shown gap="" names
  local relay="" relay_names="" relay_whole=true
  local -a lines=()
  names="$(template_names | tr '\n' ' ')"
  # shellcheck disable=SC2086
  above="$(printf '%s=x\n' $names)"$'\n'
  mapfile -t lines < <(LC_ALL=C tr '\000' '\001' < "$ENV_FILE")
  lines[0]="${lines[0]#$'\xef\xbb\xbf'}"
  for (( index = 0; index < ${#lines[@]}; index++ )); do
    line="${lines[index]%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]]; then
      if [[ -z "${BASH_REMATCH[1]}" ]]; then
        [[ -z "$OWN_LINES" ]] || gap=$'\n'
      elif [[ "$line" != "$KEPT_LINES_TITLE" && "$line" != "# Generated by scripts/launch.sh" ]]; then
        OWN_LINES+="$gap$line"$'\n'
        gap=""
      fi
      continue
    fi
    text="$line"
    key=""
    shown="line $((index + 1))"
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:][[:space:]]*(.*)$ ]]; then
      key="${BASH_REMATCH[2]}"
      value="${BASH_REMATCH[3]}"
      [[ ! "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] || shown="$key"
      if [[ "$value" == [\"\']* ]]; then
        next="$index"
        until [[ "$value" =~ $QUOTED_ENV_VALUE ]] || (( ++next >= ${#lines[@]} )); do
          value+=$'\n'"${lines[next]%$'\r'}"
          text+=$'\n'"${lines[next]%$'\r'}"
        done
        if (( next < ${#lines[@]} )); then index="$next"; else text="$line"; fi
      fi
    fi
    if [[ -n "$key" && " $names" == *" $key "* ]]; then
      OLD_TEMPLATE_LINES["$key"]="$text"
      continue
    elif [[ -n "$key" && "$skip" == *" $key "* ]]; then
      continue
    fi
    case "$key" in
      WABI_TURN_ENABLED|WABI_TURN_URI|WABI_TURN_SECRET|LAUNCH_CALL_RELAY_SWITCH)
        [[ " $relay_names " == *" $key "* ]] || relay_names+=" $key"
        if env_setting_for_bash "$above$OWN_LINES$relay" "$text"; then
          relay+="$ENV_SETTING"$'\n'
        else
          relay_whole=false
        fi
        continue
        ;;
    esac
    if env_setting_for_bash "$above$OWN_LINES" "$text"; then
      OWN_LINES+="$gap$ENV_SETTING"$'\n'
      gap=""
      [[ ", $KEPT_NAMES," == *", $shown,"* ]] || KEPT_NAMES+="${KEPT_NAMES:+, }$shown"
    else
      NOT_KEPT_NAMES+="${NOT_KEPT_NAMES:+, }$shown"
    fi
  done

  # The relay lines stay or go together: half of them can stop the server.
  [[ -n "$relay_names" ]] || return 0
  relay_names="${relay_names# }"
  relay_names="${relay_names// /, }"
  call_relay_verdict "$ENV_FILE"
  if relay_lines_are_ours; then
    RELAY_NOTE="Taken out of .env, because this script wrote them: $relay_names. It writes them again when it starts coturn at a public address."
  elif [[ "$CALL_RELAY_STATE" == "refused" ]]; then
    RELAY_NOTE="Not kept from the old .env, because the server refuses to start with them: $relay_names."
  elif [[ "$relay_whole" == "false" ]]; then
    NOT_KEPT_NAMES+="${NOT_KEPT_NAMES:+, }$relay_names"
  else
    OWN_LINES+="$relay"
    KEPT_NAMES+="${KEPT_NAMES:+, }$relay_names"
    # The relay these lines name may check passwords with this key.
    if front_door_value TURN_HMAC_KEY "$ENV_FILE" && [[ "$FRONT_DOOR_VALUE" =~ ^[A-Za-z0-9+/=_.:@%-]+$ \
      && "$FRONT_DOOR_VALUE" != REPLACE_ME* && "$FRONT_DOOR_VALUE" != replace_with* ]]; then
      turn_secret="$FRONT_DOOR_VALUE"
      KEPT_NAMES+=", TURN_HMAC_KEY"
    fi
  fi
}

# What stays of the old .env in the one configure_defaults writes from scratch: the
# operator's own lines, and the lines that keep the server's port shut and its keys.
# They go to KEPT_LINES.
lines_to_keep() {
  local key value line above shut_port='^(\[[0-9A-Fa-f:]+\]|[0-9]+\.[0-9.]+):.+$'
  local OWN_LINES="" RELAY_NOTE="" front_door_lines=""
  local -a keys=()
  if [[ "$FRONT_DOOR" == "proxy" ]]; then
    front_door_lines="WABI_FRONT_DOOR=proxy"$'\n'"WABI_PROXY_DOMAIN=$PROXY_DOMAIN"$'\n'
    keys+=(WABI_EDGE_PREFIX WABI_PROXY_LOCAL_PORT WABI_TRUSTED_PROXIES)
  fi
  front_door_value COMPOSE_FILE "$ENV_FILE" || true
  if [[ "$RELAY_READINGS" == *"$FRONT_DOOR_PROXY_FILE"* || "$RELAY_READINGS" == *"$FRONT_DOOR_TUNNEL_FILE"* ]]; then
    keys+=(COMPOSE_FILE COMPOSE_PROFILES)
    [[ "$FRONT_DOOR" == "proxy" ]] || keys+=(WABI_TUNNEL_EDGE_PREFIX WABI_PROXY_LOCAL_PORT WABI_TRUSTED_PROXIES)
  fi
  front_door_value WABI_PORT_OUT "$ENV_FILE" || true
  if [[ "$FRONT_DOOR_VALUE" =~ $shut_port ]]; then
    keys+=(WABI_PORT_OUT)
    [[ " ${keys[*]} " == *" WABI_TRUSTED_PROXIES "* ]] || keys+=(WABI_TRUSTED_PROXIES)
  fi
  # The server refuses to start when its data was made with a key it no longer has.
  keys+=(WABIDB_ROOT_KEY WABI_JWT_KEY)
  if [[ -s "$ENV_FILE" ]]; then
    value="${keys[*]}"
    [[ "$FRONT_DOOR" != "proxy" ]] || value+=" WABI_FRONT_DOOR WABI_PROXY_DOMAIN"
    [[ "$FRONT_DOOR_SAVED" != "proxy" ]] || value+=" WABI_FRONT_DOOR"
    own_lines_to_keep "$value"
  fi
  # shellcheck disable=SC2046
  above="$(printf '%s=x\n' $(template_names))"$'\n'"$OWN_LINES"
  for key in "${keys[@]}"; do
    line=""
    if ! front_door_value "$key" "$ENV_FILE" || [[ "$FRONT_DOOR_VALUE" == *[!][A-Za-z0-9._/:\;,\ +=@-]* ]]; then
      # As it is written: whoever read the old line reads this one the same.
      line="$(LC_ALL=C grep -aE "^[[:space:]]*(export[[:space:]]+)?$key[[:space:]]*[=:]" "$ENV_FILE" | tail -n 1 || true)"
      line="${line%$'\r'}"
      if [[ "$key" == "WABI_JWT_KEY" && ! "$line" =~ ^[^:]*= ]]; then
        NOT_KEPT_NAMES+="${NOT_KEPT_NAMES:+, }$key"
        continue
      fi
    elif [[ "$RELAY_PRESENT" != "no" ]]; then
      line="$key=${FRONT_DOOR_VALUE// /}"
    else
      continue
    fi
    if ! env_setting_for_bash "$above$front_door_lines" "$line"; then
      front_door_stop "launch.sh would keep the $key line in the new .env, but it cannot be sure what the line says. Write it as $key=value with nothing before or behind it, and run again."
    fi
    front_door_lines+="$ENV_SETTING"$'\n'
    KEPT_NAMES+="${KEPT_NAMES:+, }$key"
  done
  [[ -z "$OWN_LINES" ]] || KEPT_LINES=$'\n\n'"$KEPT_LINES_TITLE"$'\n'"${OWN_LINES%$'\n'}"
  [[ -z "$front_door_lines" ]] || KEPT_LINES+=$'\n\n'"${front_door_lines%$'\n'}"
  [[ -z "$KEPT_NAMES" ]] || echo "[launch] Kept from the old .env: $KEPT_NAMES."
  [[ -z "$RELAY_NOTE" ]] || echo "[launch] $RELAY_NOTE"
  [[ -z "$NOT_KEPT_NAMES" ]] || echo "[launch] Not kept from the old .env: $NOT_KEPT_NAMES. This script runs .env in bash and cannot be sure that bash reads these as Compose does. They are in the copy named below. Put back what you need as NAME='value'."
}

# Puts the choice in .env, where deploy-clean.sh and the next run look for it.
save_front_door() {
  local key value saved
  [[ "$FRONT_DOOR" == "proxy" || "$FRONT_DOOR_SAVED" == "proxy" ]] || return 0
  for key in WABI_FRONT_DOOR WABI_PROXY_DOMAIN; do
    value="$FRONT_DOOR"
    [[ "$key" == "WABI_FRONT_DOOR" ]] || value="$PROXY_DOMAIN"
    [[ -n "$value" ]] || continue
    front_door_value "$key" "$ENV_FILE" || true
    saved="${FRONT_DOOR_VALUE,,}"
    [[ "$saved" != "$value" ]] || continue
    [[ -z "$saved" ]] || keep_copy "$ENV_FILE"
    upsert_env_file_key "$ENV_FILE" "$key" "$value"
    if front_door_value "$key" "$ENV_FILE" && [[ "$FRONT_DOOR_VALUE" == "$value" ]]; then
      echo "[launch] Wrote $key=$value to .env."
    else
      echo "[launch] Could not write $key to .env, so nothing was started. Add the line $key=$value there yourself and run again." >&2
      exit 1
    fi
  done
}

write_frontend_env() {
  local giphy_key google_stun=false video_compression_metrics
  giphy_key="${GIPHY_KEY:-${VITE_GIPHY_API_KEY:-}}"
  video_compression_metrics="$(normalize_bool "${WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED:-${VITE_VIDEO_COMPRESSION_CLIENT_METRICS:-false}}" "false")"
  # Google STUN stays on only where it already was.
  front_door_value VITE_ENABLE_GOOGLE_STUN "$FRONTEND_ENV_FILE" || true
  [[ "$FRONT_DOOR_VALUE" != "true" ]] || google_stun=true
  cat > "$FRONTEND_ENV_FILE" <<EOF
VITE_SOCKET_URL=
VITE_GIPHY_API_KEY=$giphy_key
VITE_ENABLE_GOOGLE_STUN=$google_stun
VITE_VIDEO_COMPRESSION_CLIENT_METRICS=$video_compression_metrics
EOF
}

configure_defaults() {
  local domain mode runtime public_ip frontend_url public_url turn_realm turn_secret jwt_secret
  local db_mode
  local plugins_enabled plugins_allow_install srt_gateway_enabled sfu_provider
  local state_outbox_path state_outbox_redact_sensitive state_outbox_max_bytes state_outbox_truncate_min_bytes
  local state_plane_schema_version state_plane_schema_auto_apply
  local state_reducer_ingress_enabled state_reducer_ingress_require_signature state_reducer_ingress_max_skew_ms state_reducer_ingress_max_body_bytes
  local wabi_server_instance_id wabi_server_region wabi_server_role wabi_mesh_instance_url_template wabi_mesh_ingress_url wabi_mesh_shared_token
  local webhook_max_body_bytes webhook_allow_private_targets webhook_allowed_hosts webhook_max_dns_records
  local webhook_max_concurrent_deliveries webhook_max_event_fanout
  local video_compression_metrics
  local livekit_url livekit_api_key livekit_api_secret
  local use_tunnel_profile tunnel_connector cloudflare_tunnel_token
  local KEPT_LINES="" KEPT_NAMES="" NOT_KEPT_NAMES="" key replaced=""
  local KEPT_LINES_TITLE="# Kept from the .env before this one"
  local -A OLD_TEMPLATE_LINES=()

  domain="$(normalize_domain "${WABI_DOMAIN:-localhost}")"
  [[ "$FRONT_DOOR" != "proxy" ]] || domain="$PROXY_DOMAIN"
  mode="${WABI_MODE:-authority}"
  runtime="${WABI_RUNTIME:-rust}"
  video_compression_metrics="$(normalize_bool "${WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED:-${VITE_VIDEO_COMPRESSION_CLIENT_METRICS:-false}}" "false")"
  plugins_enabled="$(normalize_bool "${PLUGINS_ENABLED:-false}" "false")"
  plugins_allow_install="$(normalize_bool "${PLUGINS_ALLOW_INSTALL:-false}" "false")"
  state_outbox_path="${STATE_OUTBOX_PATH:-}"
  state_outbox_redact_sensitive="$(normalize_bool "${STATE_OUTBOX_REDACT_SENSITIVE:-true}" "true")"
  state_outbox_max_bytes="$(normalize_positive_int "${STATE_OUTBOX_MAX_BYTES:-67108864}" "67108864" "1048576" "1073741824")"
  state_outbox_truncate_min_bytes="$(normalize_positive_int "${STATE_OUTBOX_TRUNCATE_MIN_BYTES:-16777216}" "16777216" "1048576" "$state_outbox_max_bytes")"
  state_plane_schema_version="$(normalize_positive_int "${STATE_PLANE_SCHEMA_VERSION:-1}" "1" "1" "1000")"
  state_plane_schema_auto_apply="$(normalize_bool "${STATE_PLANE_SCHEMA_AUTO_APPLY:-true}" "true")"
  state_reducer_ingress_enabled="$(normalize_bool "${STATE_REDUCER_INGRESS_ENABLED:-false}" "false")"
  state_reducer_ingress_require_signature="$(normalize_bool "${STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE:-true}" "true")"
  state_reducer_ingress_max_skew_ms="$(normalize_positive_int "${STATE_REDUCER_INGRESS_MAX_SKEW_MS:-300000}" "300000" "1000" "3600000")"
  state_reducer_ingress_max_body_bytes="$(normalize_positive_int "${STATE_REDUCER_INGRESS_MAX_BODY_BYTES:-1048576}" "1048576" "4096" "16777216")"
  wabi_public_backend_url="${WABI_PUBLIC_BACKEND_URL:-}"
  wabi_server_instance_id="${WABI_SERVER_INSTANCE_ID:-}"
  wabi_server_region="${WABI_SERVER_REGION:-}"
  wabi_server_role="${WABI_SERVER_ROLE:-}"
  wabi_mesh_instance_url_template="${WABI_MESH_INSTANCE_URL_TEMPLATE:-}"
  if [[ -z "$wabi_mesh_instance_url_template" ]]; then
    wabi_mesh_instance_url_template='http://{instanceId}:8080'
  fi
  wabi_mesh_ingress_url="${WABI_MESH_INGRESS_URL:-}"
  wabi_mesh_shared_token="${WABI_MESH_SHARED_TOKEN:-}"
  webhook_max_body_bytes="$(normalize_positive_int "${WEBHOOK_MAX_BODY_BYTES:-65536}" "65536" "1024" "1048576")"
  webhook_allow_private_targets="$(normalize_bool "${WEBHOOK_ALLOW_PRIVATE_TARGETS:-false}" "false")"
  webhook_allowed_hosts="${WEBHOOK_ALLOWED_HOSTS:-}"
  webhook_max_dns_records="$(normalize_positive_int "${WEBHOOK_MAX_DNS_RECORDS:-16}" "16" "1" "64")"
  webhook_max_concurrent_deliveries="$(normalize_positive_int "${WEBHOOK_MAX_CONCURRENT_DELIVERIES:-20}" "20" "1" "100")"
  webhook_max_event_fanout="$(normalize_positive_int "${WEBHOOK_MAX_EVENT_FANOUT:-250}" "250" "1" "5000")"
  srt_gateway_enabled="$(normalize_bool "${MEDIA_SRT_GATEWAY_ENABLED:-false}" "false")"
  sfu_provider="${SFU_PROVIDER:-none}"
  livekit_url="${LIVEKIT_URL:-}"
  livekit_api_key="${LIVEKIT_API_KEY:-}"
  livekit_api_secret="${LIVEKIT_API_SECRET:-}"
  use_tunnel_profile="${USE_TUNNEL_PROFILE:-auto}"
  case "${use_tunnel_profile,,}" in
    auto|true|false)
      use_tunnel_profile="${use_tunnel_profile,,}"
      ;;
    *)
      use_tunnel_profile="auto"
      ;;
  esac
  tunnel_connector="${TUNNEL_CONNECTOR:-named}"
  case "${tunnel_connector,,}" in
    named|quick)
      tunnel_connector="${tunnel_connector,,}"
      ;;
    *)
      tunnel_connector="named"
      ;;
  esac
  cloudflare_tunnel_token="${CLOUDFLARE_TUNNEL_TOKEN:-}"

  case "${sfu_provider,,}" in
    livekit|none) ;;
    *) sfu_provider="none" ;;
  esac

  if [[ "$plugins_enabled" != "true" ]]; then
    plugins_allow_install="false"
  fi

  if [[ "$mode" != "authority" && "$mode" != "anchor" ]]; then
    echo "[launch] Invalid WABI_MODE: $mode (expected authority|anchor)" >&2
    exit 1
  fi
  if [[ "$runtime" != "rust" ]]; then
    echo "[launch] Invalid WABI_RUNTIME: $runtime (expected rust)" >&2
    exit 1
  fi

  if [[ "$domain" == "localhost" ]]; then
    frontend_url="http://localhost:3000"
    public_url="http://localhost:3000"
  else
    frontend_url="https://$domain"
    public_url="https://$domain"
  fi

  public_ip="${TURN_EXTERNAL_IP:-$(curl -fsS https://api.ipify.org 2>/dev/null || true)}"
  public_ip="${public_ip:-127.0.0.1}"
  turn_realm="$domain"

  jwt_secret="$(generate_secret)"
  turn_secret="$(generate_secret)"

  lines_to_keep
  # Said before anything is written. The server signs with WABI_JWT_KEY when there
  # is one, and a WABI_JWT_KEY=value line is kept. It signs with its own file when
  # .env has no key, and data this script cannot look into may hold that file.
  local own_key="$ROOT_DIR/data/wabi-server/jwt_secret"
  if ! LC_ALL=C grep -aqE '^[[:space:]]*(export[[:space:]]+)?WABI_JWT_KEY[[:space:]]*=[[:space:]]*['\''"]?[^[:space:]'\''"]' <<< "$KEPT_LINES"; then
    if LC_ALL=C grep -aqE '^[[:space:]]*(export[[:space:]]+)?(WABI_JWT_KEY|JWT_SECRET)([[:space:]]*[=:][[:space:]]*[^[:space:]]|[[:space:]]*$)' "$ENV_FILE" 2>/dev/null; then
      echo "[launch] The new .env gets a new sign-in key (JWT_SECRET): everyone signs in again once the server runs with it. The old key stays in the copy of .env below."
    elif [[ -e "$own_key" || -L "$own_key" ]] || { [[ -d "${own_key%/*}" ]] && [[ ! -x "${own_key%/*}" ]]; }; then
      echo "[launch] The new .env gets a sign-in key (JWT_SECRET), and the server uses it instead of its own in data/wabi-server/jwt_secret: everyone signs in again once the server runs with it. To keep everyone signed in, delete the JWT_SECRET value this run writes and put the text of that file there before you start the server again."
    fi
  fi
  keep_copy "$ENV_FILE"
  keep_copy "$FRONTEND_ENV_FILE"

  cat > "$ENV_FILE" <<EOF
FRONTEND_URL=$frontend_url
PUBLIC_URL=$public_url
NODE_ENV=production
PORT=8080

# Generated by scripts/launch.sh
WABI_MODE=$mode
WABI_RUNTIME=$runtime
STATE_OUTBOX_PATH=$state_outbox_path
STATE_OUTBOX_REDACT_SENSITIVE=$state_outbox_redact_sensitive
STATE_OUTBOX_MAX_BYTES=$state_outbox_max_bytes
STATE_OUTBOX_TRUNCATE_MIN_BYTES=$state_outbox_truncate_min_bytes
STATE_PLANE_SCHEMA_VERSION=$state_plane_schema_version
STATE_PLANE_SCHEMA_AUTO_APPLY=$state_plane_schema_auto_apply
STATE_REDUCER_INGRESS_ENABLED=$state_reducer_ingress_enabled
STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE=$state_reducer_ingress_require_signature
STATE_REDUCER_INGRESS_MAX_SKEW_MS=$state_reducer_ingress_max_skew_ms
STATE_REDUCER_INGRESS_MAX_BODY_BYTES=$state_reducer_ingress_max_body_bytes
WABI_PUBLIC_BACKEND_URL=$wabi_public_backend_url
WABI_SERVER_INSTANCE_ID=$wabi_server_instance_id
WABI_SERVER_REGION=$wabi_server_region
WABI_SERVER_ROLE=$wabi_server_role
WABI_MESH_INSTANCE_URL_TEMPLATE=$wabi_mesh_instance_url_template
WABI_MESH_INGRESS_URL=$wabi_mesh_ingress_url
WABI_MESH_SHARED_TOKEN=$wabi_mesh_shared_token
WEBHOOK_MAX_BODY_BYTES=$webhook_max_body_bytes
WEBHOOK_ALLOW_PRIVATE_TARGETS=$webhook_allow_private_targets
WEBHOOK_ALLOWED_HOSTS=$webhook_allowed_hosts
WEBHOOK_MAX_DNS_RECORDS=$webhook_max_dns_records
WEBHOOK_MAX_CONCURRENT_DELIVERIES=$webhook_max_concurrent_deliveries
WEBHOOK_MAX_EVENT_FANOUT=$webhook_max_event_fanout

JWT_SECRET=$jwt_secret

DATA_DIR=/app/data
PLUGINS_DIR=/app/plugins
PLUGINS_ENABLED=$plugins_enabled
PLUGINS_ALLOW_INSTALL=$plugins_allow_install
WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED=$video_compression_metrics
STATIC_DIR=/app/frontend/build

TURN_EXTERNAL_IP=$public_ip
TURN_REALM=$turn_realm
TURN_HMAC_KEY=$turn_secret

MEDIA_LOCAL_ENHANCED_ENABLED=true
MEDIA_SRT_GATEWAY_ENABLED=$srt_gateway_enabled
MEDIA_SRT_GATEWAY_URL=
MEDIA_GATEWAY_HEARTBEAT_TIMEOUT_MS=45000
MEDIA_GATEWAY_KEY=
MEDIA_SRT_SESSION_TTL_SECONDS=900
MEDIA_SRT_BASE_PORT=7000
MEDIA_GATEWAY_ORIGIN_URL=http://backend:8080
MEDIA_GATEWAY_REGION=local
MEDIA_GATEWAY_HEARTBEAT_INTERVAL_MS=15000
MEDIA_GATEWAY_SESSION_SYNC_INTERVAL_MS=10000
SFU_PROVIDER=$sfu_provider
LIVEKIT_URL=$livekit_url
LIVEKIT_API_KEY=$livekit_api_key
LIVEKIT_API_SECRET=$livekit_api_secret
USE_TUNNEL_PROFILE=$use_tunnel_profile
TUNNEL_CONNECTOR=$tunnel_connector
CLOUDFLARE_TUNNEL_TOKEN=$cloudflare_tunnel_token

OPENMOJI_VERSION=15.1.0$KEPT_LINES
EOF
  write_frontend_env

  for key in $(template_names); do
    [[ -n "${OLD_TEMPLATE_LINES[$key]+set}" && ", $KEPT_NAMES," != *", $key,"* ]] || continue
    LC_ALL=C grep -aqxF -- "${OLD_TEMPLATE_LINES[$key]}" "$ENV_FILE" || replaced+="${replaced:+, }$key"
  done
  [[ -z "$replaced" ]] || echo "[launch] Written anew, the old values are only in the copy: $replaced."
  echo "[launch] Generated config:"
  echo "  - $ENV_FILE"
  echo "  - $FRONTEND_ENV_FILE"
}

# Every VITE_ value is compiled into app files that anyone can download. This only
# tells the operator about an address an earlier version of this script put there,
# or they did; it never changes the file and never stops the run.
warn_relay_address_in_app_env() {
  [[ -f "$FRONTEND_ENV_FILE" ]] || return 0
  if LC_ALL=C grep -aEq "^[[:space:]]*(export[[:space:]]+)?VITE_TURN_SERVER[[:space:]]*[=:][[:space:]]*(\"[^\"]|'[^']|[^\"'[:space:]])" "$FRONTEND_ENV_FILE"; then
    echo "[launch] WARNING: frontend/.env sets VITE_TURN_SERVER. An app built from this folder outside Docker (the desktop app, or a static build embedded by cargo build --release) carries that address in files anyone can download. Servers built by docker compose do not read frontend/.env. Unless you mean to publish it, remove the VITE_TURN_SERVER and VITE_TURN_PORT lines by hand and rebuild those apps. Do not use --reconfigure just for this: it also makes new sign-in and relay secrets." >&2
  fi
  return 0
}

# True when the server has data and its own sign-in key is certainly not there. It
# makes one only on a first start (secrets.rs), and does not start here.
server_misses_its_sign_in_key() {
  local data="$ROOT_DIR/data/wabi-server" file
  [[ -x "$data" && ! -e "$data/jwt_secret" && ! -L "$data/jwt_secret" ]] || return 1
  for file in "$data"/wabidb/* "$data"/wabidb/.[!.]*; do
    case "${file##*/}" in
      .lock|.wabi-secret-*) ;;
      *) [[ ! -e "$file" ]] || return 0 ;;
    esac
  done
  return 1
}

validate_security_config() {
  local errors=() key=WABI_JWT_KEY value

  # The key the server signs with: WABI_JWT_KEY, else JWT_SECRET, else its own. It
  # refuses the development key itself.
  value="$(trim "${WABI_JWT_KEY:-}")"
  if [[ -z "$value" ]]; then
    key=JWT_SECRET
    value="$(trim "${JWT_SECRET:-}")"
  fi
  if [[ "$key=$value" == "JWT_SECRET=replace_with_long_random_jwt_secret" || "$value" == "dev-secret-change-in-production" ]]; then
    errors+=("$key must be set to a strong non-placeholder value.")
  elif [[ -z "$value" ]] && server_misses_its_sign_in_key; then
    errors+=("The server has data but no sign-in key, in .env or in data/wabi-server/jwt_secret, and does not start like that. Put JWT_SECRET back from a copy of .env (for example a .env.bak- file).")
  fi

  if [[ "$USE_TURN_PROFILE" == "true" ]]; then
    if [[ -z "${TURN_HMAC_KEY:-}" || "${TURN_HMAC_KEY}" == REPLACE_ME* || "${TURN_HMAC_KEY}" == replace_with* ]]; then
      errors+=("TURN_HMAC_KEY must be set to a strong non-placeholder value.")
    fi
  fi

  if [[ "${SFU_PROVIDER:-none}" == "livekit" ]]; then
    if [[ -z "${LIVEKIT_API_KEY:-}" || -z "${LIVEKIT_API_SECRET:-}" ]]; then
      errors+=("LIVEKIT_API_KEY and LIVEKIT_API_SECRET are required when SFU_PROVIDER=livekit.")
    fi
  fi

  if [[ ${#errors[@]} -gt 0 ]]; then
    echo "[launch] Security configuration validation failed:" >&2
    for err in "${errors[@]}"; do
      echo "  - $err" >&2
    done
    exit 1
  fi
}

load_wabi_config

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Missing value for --mode (expected normal|community)" >&2
        usage
        exit 1
      fi
      WABI_MODE="$2"
      shift 2
      continue
      ;;
    --runtime)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Missing value for --runtime (expected node|bun)" >&2
        usage
        exit 1
      fi
      WABI_RUNTIME="$2"
      shift 2
      continue
      ;;
    --reconfigure)
      RECONFIGURE=true
      ;;
    --no-turn-profile)
      USE_TURN_PROFILE=false
      ;;
    --srt-gateway)
      USE_SRT_GATEWAY_PROFILE=true
      ;;
    --no-srt-gateway)
      USE_SRT_GATEWAY_PROFILE=false
      ;;
    --tunnel)
      USE_TUNNEL_PROFILE=true
      ;;
    --no-tunnel)
      USE_TUNNEL_PROFILE=false
      ;;
    --tunnel-named)
      TUNNEL_CONNECTOR=named
      ;;
    --tunnel-quick)
      TUNNEL_CONNECTOR=quick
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

validate_prereqs

settle_front_door

if [[ "$RECONFIGURE" == "true" || ! -s "$ENV_FILE" ]]; then
  echo "[launch] First run or reconfigure requested. Bootstrapping defaults..."
  configure_defaults
elif [[ ! -s "$FRONTEND_ENV_FILE" ]]; then
  # An install made with docker compose never has this file.
  write_frontend_env
  echo "[launch] frontend/.env was missing, so this script wrote frontend/.env with defaults. The lines in your .env stay."
fi
warn_relay_address_in_app_env

# Preserve caller-provided overrides instead of letting .env overwrite them.
CLI_WABI_MODE="${WABI_MODE-}"
CLI_WABI_RUNTIME="${WABI_RUNTIME-}"

# Reads what is printed while bash runs .env and passes it on, except bash's own
# message about a line it cannot run: that repeats the line, which may hold a
# secret. Such a message is replaced by one that gives the line's number, once
# for each line. After the first one, nothing without bash's prefix is passed on,
# because a value over several lines makes a message over several lines.
# A warning (in English) is about a line that did run, so it is said as one.
hide_env_line_text() {
  local LC_ALL=C message number about name hint said=" " warned=" "
  while IFS= read -r message || [[ -n "$message" ]]; do
    if [[ "$message" != "$ENV_FILE: "* ]]; then
      [[ "$said$warned" != "  " ]] || printf '%s\n' "$message"
      continue
    fi
    # The first number after the prefix; bash translates the word "line".
    about="${message#"$ENV_FILE: "}"
    about="${about#"${about%%[0-9]*}"}"
    number="${about%%[!0-9]*}"
    if [[ "${about#"$number"}" == ": warning: "* ]]; then
      if [[ "$warned" != *" $number "* ]]; then
        warned+="$number "
        echo "[launch] bash gave a warning about line $number of .env, but it ran the line. The line is not shown, because it may hold a secret."
      fi
      continue
    fi
    [[ "$said" != *" $number "* ]] || continue
    said+="$number "
    hint=""
    if [[ "$number" == "1" && "$(head -c 3 "$ENV_FILE" | od -An -tx1 | tr -d ' \n')" == "efbbbf" ]]; then
      hint=" The file starts with a byte-order mark; save it as UTF-8 without one."
    elif [[ "$message" == *": readonly variable" ]]; then
      # A name such as UID, which bash holds itself, so it is no secret.
      name="${message%: readonly variable}"
      hint=" bash does not let a script set ${name##* }; delete that line or give it another name."
    fi
    echo "[launch] bash cannot run line $number of .env. The line is not shown, because it may hold a secret. Write it as KEY=value with nothing round the =, and put single quotes round a value that has a space, a \$ or another special character, then run again.$hint"
  done
}

# Waits until hide_env_line_text has printed the last message, for about two
# seconds at most: a program that a .env line left running keeps it open.
wait_for_env_messages() {
  local tries
  for (( tries = 0; tries < 100; tries++ )); do
    kill -0 "$hide_env_line_text_pid" 2>/dev/null || return 0
    sleep 0.02
  done
}

if [[ -f "$ENV_FILE" ]]; then
  # .env still runs in bash, so a line bash cannot run still stops the script
  # here, with the same exit code, also when Compose would accept that line.
  # The messages are filtered on the way and never kept in a file. The trap is
  # for a stop inside .env.
  exec {launch_stderr}>&2
  exec 2> >(hide_env_line_text >&"$launch_stderr")
  hide_env_line_text_pid="${!-}"
  trap 'exec 2>&-; wait_for_env_messages' EXIT
  # A blank line with a Windows line ending is a command of this name to bash. Behind
  # NAME=value and a space it would swallow the setting, so there bash still stops.
  if ! LC_ALL=C grep -aqE $'^[[:blank:]]*[^#[:space:]].*[[:blank:]]\r$' "$ENV_FILE"; then
    eval $'\r() { :; }'
  fi
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
  unset -f $'\r' || true
  trap - EXIT
  exec 2>&"$launch_stderr" {launch_stderr}>&-
  wait_for_env_messages
fi

# With Windows line endings bash leaves a CR behind every value, and Compose would
# get it from this script's environment. The relay step looks at the two for coturn.
while IFS= read -r env_name; do
  if [[ "$env_name" != TURN_HMAC_KEY && "$env_name" != TURN_EXTERNAL_IP && "${!env_name:-}" == *$'\r' ]]; then
    printf -v "$env_name" '%s' "${!env_name%$'\r'}"
  fi
done < <(LC_ALL=C sed -nE $'s/^(export[[:blank:]]+)?([A-Za-z_][A-Za-z0-9_]*)=.*\r$/\\2/p' "$ENV_FILE" 2>/dev/null)

# Words of earlier versions; the server reads neither line.
case "${WABI_MODE:-}" in starter|normal|community) WABI_MODE=authority ;; esac
case "${WABI_RUNTIME:-}" in node|bun) WABI_RUNTIME=rust ;; esac

if [[ -n "$CLI_WABI_MODE" ]]; then
  WABI_MODE="$CLI_WABI_MODE"
fi
if [[ -n "$CLI_WABI_RUNTIME" ]]; then
  WABI_RUNTIME="$CLI_WABI_RUNTIME"
fi

WABI_MODE="${WABI_MODE:-authority}"
WABI_RUNTIME="${WABI_RUNTIME:-rust}"

if [[ "$WABI_MODE" != "authority" && "$WABI_MODE" != "anchor" ]]; then
  echo "[launch] Invalid WABI_MODE: $WABI_MODE (expected authority|anchor)" >&2
  exit 1
fi

if [[ "$WABI_RUNTIME" != "rust" ]]; then
  echo "[launch] Invalid WABI_RUNTIME: $WABI_RUNTIME (expected rust)" >&2
  exit 1
fi

save_front_door
if [[ "$FRONT_DOOR" == "proxy" ]]; then
  export WABI_PROXY_DOMAIN="$PROXY_DOMAIN"
fi

# The relay step checks every relay value before anything writes .env; its
# only stops (exit 1) come before any write.
settle_call_relay_env

if [[ "$WABI_CONFIG_HAS_VIDEO_COMPRESSION_METRICS" == "true" ]]; then
  WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED="$(normalize_bool "${WABI_CONFIG_VIDEO_COMPRESSION_METRICS_VALUE:-false}" "false")"
  VITE_VIDEO_COMPRESSION_CLIENT_METRICS="$(normalize_bool "${WABI_CONFIG_VIDEO_COMPRESSION_METRICS_VALUE:-${WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED}}" "${WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED}")"
  upsert_env_file_key "$ENV_FILE" "WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED" "$WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED"
  upsert_env_file_key "$FRONTEND_ENV_FILE" "VITE_VIDEO_COMPRESSION_CLIENT_METRICS" "$VITE_VIDEO_COMPRESSION_CLIENT_METRICS"
  echo "[launch] Applied VIDEO_COMPRESSION_METRICS from wabi.config (backend=$WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED frontend=$VITE_VIDEO_COMPRESSION_CLIENT_METRICS)."
fi

if [[ "$WABI_CONFIG_HAS_ENABLE_MEDIA_GATEWAY" == "true" ]]; then
  MEDIA_SRT_GATEWAY_ENABLED="$(normalize_bool "${WABI_CONFIG_ENABLE_MEDIA_GATEWAY_VALUE:-false}" "false")"
  upsert_env_file_key "$ENV_FILE" "MEDIA_SRT_GATEWAY_ENABLED" "$MEDIA_SRT_GATEWAY_ENABLED"
  echo "[launch] Applied ENABLE_MEDIA_GATEWAY from wabi.config (backend=$MEDIA_SRT_GATEWAY_ENABLED)."
fi

if [[ "$WABI_CONFIG_HAS_SFU_PROVIDER" == "true" ]]; then
  case "${WABI_CONFIG_SFU_PROVIDER_VALUE,,}" in
    livekit|none)
      SFU_PROVIDER="${WABI_CONFIG_SFU_PROVIDER_VALUE,,}"
      upsert_env_file_key "$ENV_FILE" "SFU_PROVIDER" "$SFU_PROVIDER"
      echo "[launch] Applied SFU provider from wabi.config (backend=$SFU_PROVIDER)."
      ;;
  esac
fi

if [[ "$WABI_CONFIG_HAS_LIVEKIT_URL" == "true" ]]; then
  LIVEKIT_URL="$WABI_CONFIG_LIVEKIT_URL_VALUE"
  upsert_env_file_key "$ENV_FILE" "LIVEKIT_URL" "$LIVEKIT_URL"
  echo "[launch] Applied LIVEKIT_URL from wabi.config."
fi

if [[ "$WABI_CONFIG_HAS_LIVEKIT_API_KEY" == "true" ]]; then
  LIVEKIT_API_KEY="$WABI_CONFIG_LIVEKIT_API_KEY_VALUE"
  upsert_env_file_key "$ENV_FILE" "LIVEKIT_API_KEY" "$LIVEKIT_API_KEY"
  echo "[launch] Applied LIVEKIT_API_KEY from wabi.config."
fi

if [[ "$WABI_CONFIG_HAS_LIVEKIT_API_SECRET" == "true" ]]; then
  LIVEKIT_API_SECRET="$WABI_CONFIG_LIVEKIT_API_SECRET_VALUE"
  upsert_env_file_key "$ENV_FILE" "LIVEKIT_API_SECRET" "$LIVEKIT_API_SECRET"
  echo "[launch] Applied LIVEKIT_API_SECRET from wabi.config."
fi

if [[ "$WABI_CONFIG_HAS_GIPHY_API_KEY" == "true" ]]; then
  GIPHY_KEY="$WABI_CONFIG_GIPHY_API_KEY_VALUE"
  upsert_env_file_key "$FRONTEND_ENV_FILE" "VITE_GIPHY_API_KEY" "$GIPHY_KEY"
  echo "[launch] Applied GIPHY_API_KEY from wabi.config."
fi

if [[ "$WABI_CONFIG_HAS_PLUGINS_ENABLED" == "true" ]]; then
  PLUGINS_ENABLED="$(normalize_bool "${WABI_CONFIG_PLUGINS_ENABLED_VALUE:-false}" "false")"
  upsert_env_file_key "$ENV_FILE" "PLUGINS_ENABLED" "$PLUGINS_ENABLED"
fi
if [[ "$WABI_CONFIG_HAS_PLUGINS_ALLOW_INSTALL" == "true" ]]; then
  PLUGINS_ALLOW_INSTALL="$(normalize_bool "${WABI_CONFIG_PLUGINS_ALLOW_INSTALL_VALUE:-false}" "false")"
  upsert_env_file_key "$ENV_FILE" "PLUGINS_ALLOW_INSTALL" "$PLUGINS_ALLOW_INSTALL"
fi
if [[ "${PLUGINS_ENABLED:-false}" != "true" ]]; then
  PLUGINS_ALLOW_INSTALL="false"
  upsert_env_file_key "$ENV_FILE" "PLUGINS_ALLOW_INSTALL" "$PLUGINS_ALLOW_INSTALL"
fi

if [[ "$WABI_CONFIG_HAS_STATE_OUTBOX_PATH" == "true" ]]; then
  STATE_OUTBOX_PATH="$WABI_CONFIG_STATE_OUTBOX_PATH_VALUE"
  upsert_env_file_key "$ENV_FILE" "STATE_OUTBOX_PATH" "$STATE_OUTBOX_PATH"
fi
if [[ "$WABI_CONFIG_HAS_STATE_OUTBOX_MAX_BYTES" == "true" ]]; then
  STATE_OUTBOX_MAX_BYTES="$(normalize_positive_int "${WABI_CONFIG_STATE_OUTBOX_MAX_BYTES_VALUE:-67108864}" "67108864" "1048576" "1073741824")"
  upsert_env_file_key "$ENV_FILE" "STATE_OUTBOX_MAX_BYTES" "$STATE_OUTBOX_MAX_BYTES"
fi
if [[ "$WABI_CONFIG_HAS_STATE_OUTBOX_REDACT_SENSITIVE" == "true" ]]; then
  STATE_OUTBOX_REDACT_SENSITIVE="$(normalize_bool "${WABI_CONFIG_STATE_OUTBOX_REDACT_SENSITIVE_VALUE:-true}" "true")"
  upsert_env_file_key "$ENV_FILE" "STATE_OUTBOX_REDACT_SENSITIVE" "$STATE_OUTBOX_REDACT_SENSITIVE"
fi
if [[ "$WABI_CONFIG_HAS_STATE_OUTBOX_TRUNCATE_MIN_BYTES" == "true" ]]; then
  STATE_OUTBOX_TRUNCATE_MIN_BYTES="$(normalize_positive_int "${WABI_CONFIG_STATE_OUTBOX_TRUNCATE_MIN_BYTES_VALUE:-16777216}" "16777216" "1048576" "1073741824")"
  upsert_env_file_key "$ENV_FILE" "STATE_OUTBOX_TRUNCATE_MIN_BYTES" "$STATE_OUTBOX_TRUNCATE_MIN_BYTES"
fi
STATE_OUTBOX_REDACT_SENSITIVE="$(normalize_bool "${STATE_OUTBOX_REDACT_SENSITIVE:-true}" "true")"
STATE_OUTBOX_MAX_BYTES="$(normalize_positive_int "${STATE_OUTBOX_MAX_BYTES:-67108864}" "67108864" "1048576" "1073741824")"
STATE_OUTBOX_TRUNCATE_MIN_BYTES="$(normalize_positive_int "${STATE_OUTBOX_TRUNCATE_MIN_BYTES:-16777216}" "16777216" "1048576" "$STATE_OUTBOX_MAX_BYTES")"
upsert_env_file_key "$ENV_FILE" "STATE_OUTBOX_REDACT_SENSITIVE" "$STATE_OUTBOX_REDACT_SENSITIVE"
upsert_env_file_key "$ENV_FILE" "STATE_OUTBOX_MAX_BYTES" "$STATE_OUTBOX_MAX_BYTES"
upsert_env_file_key "$ENV_FILE" "STATE_OUTBOX_TRUNCATE_MIN_BYTES" "$STATE_OUTBOX_TRUNCATE_MIN_BYTES"
if [[ "$WABI_CONFIG_HAS_WEBHOOK_MAX_BODY_BYTES" == "true" ]]; then
  WEBHOOK_MAX_BODY_BYTES="$(normalize_positive_int "${WABI_CONFIG_WEBHOOK_MAX_BODY_BYTES_VALUE:-65536}" "65536" "1024" "1048576")"
  upsert_env_file_key "$ENV_FILE" "WEBHOOK_MAX_BODY_BYTES" "$WEBHOOK_MAX_BODY_BYTES"
fi
if [[ "$WABI_CONFIG_HAS_WEBHOOK_ALLOW_PRIVATE_TARGETS" == "true" ]]; then
  WEBHOOK_ALLOW_PRIVATE_TARGETS="$(normalize_bool "${WABI_CONFIG_WEBHOOK_ALLOW_PRIVATE_TARGETS_VALUE:-false}" "false")"
  upsert_env_file_key "$ENV_FILE" "WEBHOOK_ALLOW_PRIVATE_TARGETS" "$WEBHOOK_ALLOW_PRIVATE_TARGETS"
fi
if [[ "$WABI_CONFIG_HAS_WEBHOOK_ALLOWED_HOSTS" == "true" ]]; then
  WEBHOOK_ALLOWED_HOSTS="${WABI_CONFIG_WEBHOOK_ALLOWED_HOSTS_VALUE:-}"
  upsert_env_file_key "$ENV_FILE" "WEBHOOK_ALLOWED_HOSTS" "$WEBHOOK_ALLOWED_HOSTS"
fi
if [[ "$WABI_CONFIG_HAS_WEBHOOK_MAX_DNS_RECORDS" == "true" ]]; then
  WEBHOOK_MAX_DNS_RECORDS="$(normalize_positive_int "${WABI_CONFIG_WEBHOOK_MAX_DNS_RECORDS_VALUE:-16}" "16" "1" "64")"
  upsert_env_file_key "$ENV_FILE" "WEBHOOK_MAX_DNS_RECORDS" "$WEBHOOK_MAX_DNS_RECORDS"
fi
if [[ "$WABI_CONFIG_HAS_WEBHOOK_MAX_CONCURRENT_DELIVERIES" == "true" ]]; then
  WEBHOOK_MAX_CONCURRENT_DELIVERIES="$(normalize_positive_int "${WABI_CONFIG_WEBHOOK_MAX_CONCURRENT_DELIVERIES_VALUE:-20}" "20" "1" "100")"
  upsert_env_file_key "$ENV_FILE" "WEBHOOK_MAX_CONCURRENT_DELIVERIES" "$WEBHOOK_MAX_CONCURRENT_DELIVERIES"
fi
if [[ "$WABI_CONFIG_HAS_WEBHOOK_MAX_EVENT_FANOUT" == "true" ]]; then
  WEBHOOK_MAX_EVENT_FANOUT="$(normalize_positive_int "${WABI_CONFIG_WEBHOOK_MAX_EVENT_FANOUT_VALUE:-250}" "250" "1" "5000")"
  upsert_env_file_key "$ENV_FILE" "WEBHOOK_MAX_EVENT_FANOUT" "$WEBHOOK_MAX_EVENT_FANOUT"
fi
WEBHOOK_MAX_BODY_BYTES="$(normalize_positive_int "${WEBHOOK_MAX_BODY_BYTES:-65536}" "65536" "1024" "1048576")"
WEBHOOK_ALLOW_PRIVATE_TARGETS="$(normalize_bool "${WEBHOOK_ALLOW_PRIVATE_TARGETS:-false}" "false")"
WEBHOOK_ALLOWED_HOSTS="${WEBHOOK_ALLOWED_HOSTS:-}"
WEBHOOK_MAX_DNS_RECORDS="$(normalize_positive_int "${WEBHOOK_MAX_DNS_RECORDS:-16}" "16" "1" "64")"
WEBHOOK_MAX_CONCURRENT_DELIVERIES="$(normalize_positive_int "${WEBHOOK_MAX_CONCURRENT_DELIVERIES:-20}" "20" "1" "100")"
WEBHOOK_MAX_EVENT_FANOUT="$(normalize_positive_int "${WEBHOOK_MAX_EVENT_FANOUT:-250}" "250" "1" "5000")"
upsert_env_file_key "$ENV_FILE" "WEBHOOK_MAX_BODY_BYTES" "$WEBHOOK_MAX_BODY_BYTES"
upsert_env_file_key "$ENV_FILE" "WEBHOOK_ALLOW_PRIVATE_TARGETS" "$WEBHOOK_ALLOW_PRIVATE_TARGETS"
upsert_env_file_key "$ENV_FILE" "WEBHOOK_ALLOWED_HOSTS" "$WEBHOOK_ALLOWED_HOSTS"
upsert_env_file_key "$ENV_FILE" "WEBHOOK_MAX_DNS_RECORDS" "$WEBHOOK_MAX_DNS_RECORDS"
upsert_env_file_key "$ENV_FILE" "WEBHOOK_MAX_CONCURRENT_DELIVERIES" "$WEBHOOK_MAX_CONCURRENT_DELIVERIES"
upsert_env_file_key "$ENV_FILE" "WEBHOOK_MAX_EVENT_FANOUT" "$WEBHOOK_MAX_EVENT_FANOUT"
if [[ "$WABI_CONFIG_HAS_STATE_PLANE_SCHEMA_VERSION" == "true" ]]; then
  STATE_PLANE_SCHEMA_VERSION="$(normalize_positive_int "${WABI_CONFIG_STATE_PLANE_SCHEMA_VERSION_VALUE:-1}" "1" "1" "1000")"
  upsert_env_file_key "$ENV_FILE" "STATE_PLANE_SCHEMA_VERSION" "$STATE_PLANE_SCHEMA_VERSION"
fi
if [[ "$WABI_CONFIG_HAS_STATE_PLANE_SCHEMA_AUTO_APPLY" == "true" ]]; then
  STATE_PLANE_SCHEMA_AUTO_APPLY="$(normalize_bool "${WABI_CONFIG_STATE_PLANE_SCHEMA_AUTO_APPLY_VALUE:-true}" "true")"
  upsert_env_file_key "$ENV_FILE" "STATE_PLANE_SCHEMA_AUTO_APPLY" "$STATE_PLANE_SCHEMA_AUTO_APPLY"
fi
STATE_PLANE_SCHEMA_VERSION="$(normalize_positive_int "${STATE_PLANE_SCHEMA_VERSION:-1}" "1" "1" "1000")"
STATE_PLANE_SCHEMA_AUTO_APPLY="$(normalize_bool "${STATE_PLANE_SCHEMA_AUTO_APPLY:-true}" "true")"
upsert_env_file_key "$ENV_FILE" "STATE_PLANE_SCHEMA_VERSION" "$STATE_PLANE_SCHEMA_VERSION"
upsert_env_file_key "$ENV_FILE" "STATE_PLANE_SCHEMA_AUTO_APPLY" "$STATE_PLANE_SCHEMA_AUTO_APPLY"
if [[ "$WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_ENABLED" == "true" ]]; then
  STATE_REDUCER_INGRESS_ENABLED="$(normalize_bool "${WABI_CONFIG_STATE_REDUCER_INGRESS_ENABLED_VALUE:-false}" "false")"
  upsert_env_file_key "$ENV_FILE" "STATE_REDUCER_INGRESS_ENABLED" "$STATE_REDUCER_INGRESS_ENABLED"
fi
if [[ "$WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE" == "true" ]]; then
  STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE="$(normalize_bool "${WABI_CONFIG_STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE_VALUE:-true}" "true")"
  upsert_env_file_key "$ENV_FILE" "STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE" "$STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE"
fi
if [[ "$WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_MAX_SKEW_MS" == "true" ]]; then
  STATE_REDUCER_INGRESS_MAX_SKEW_MS="$(normalize_positive_int "${WABI_CONFIG_STATE_REDUCER_INGRESS_MAX_SKEW_MS_VALUE:-300000}" "300000" "1000" "3600000")"
  upsert_env_file_key "$ENV_FILE" "STATE_REDUCER_INGRESS_MAX_SKEW_MS" "$STATE_REDUCER_INGRESS_MAX_SKEW_MS"
fi
if [[ "$WABI_CONFIG_HAS_STATE_REDUCER_INGRESS_MAX_BODY_BYTES" == "true" ]]; then
  STATE_REDUCER_INGRESS_MAX_BODY_BYTES="$(normalize_positive_int "${WABI_CONFIG_STATE_REDUCER_INGRESS_MAX_BODY_BYTES_VALUE:-1048576}" "1048576" "4096" "16777216")"
  upsert_env_file_key "$ENV_FILE" "STATE_REDUCER_INGRESS_MAX_BODY_BYTES" "$STATE_REDUCER_INGRESS_MAX_BODY_BYTES"
fi
STATE_REDUCER_INGRESS_ENABLED="$(normalize_bool "${STATE_REDUCER_INGRESS_ENABLED:-false}" "false")"
STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE="$(normalize_bool "${STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE:-true}" "true")"
STATE_REDUCER_INGRESS_MAX_SKEW_MS="$(normalize_positive_int "${STATE_REDUCER_INGRESS_MAX_SKEW_MS:-300000}" "300000" "1000" "3600000")"
STATE_REDUCER_INGRESS_MAX_BODY_BYTES="$(normalize_positive_int "${STATE_REDUCER_INGRESS_MAX_BODY_BYTES:-1048576}" "1048576" "4096" "16777216")"
upsert_env_file_key "$ENV_FILE" "STATE_REDUCER_INGRESS_ENABLED" "$STATE_REDUCER_INGRESS_ENABLED"
upsert_env_file_key "$ENV_FILE" "STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE" "$STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE"
upsert_env_file_key "$ENV_FILE" "STATE_REDUCER_INGRESS_MAX_SKEW_MS" "$STATE_REDUCER_INGRESS_MAX_SKEW_MS"
upsert_env_file_key "$ENV_FILE" "STATE_REDUCER_INGRESS_MAX_BODY_BYTES" "$STATE_REDUCER_INGRESS_MAX_BODY_BYTES"
validate_security_config

enforce_profile_lock

compose_files=("$COMPOSE_FILE")
if [[ "$COMPOSE_FILE" == *[:\;]* && ! -f "$COMPOSE_FILE" ]]; then
  # A list, as Compose itself accepts it (on Windows with ;).
  IFS=':;' read -r -a compose_files <<<"$COMPOSE_FILE"
fi
if [[ "$FRONT_DOOR" == "proxy" && " ${compose_files[*]##*/} " != *" $FRONT_DOOR_PROXY_FILE "* ]]; then
  compose_files+=("$(front_door_beside "${compose_files[0]}" "$FRONT_DOOR_PROXY_FILE")")
fi
if [[ "$WABI_RUNTIME" == "bun" ]]; then
  compose_files+=("docker-compose.bun.yml")
fi

compose=("${COMPOSE_CMD[@]}")
for file in "${compose_files[@]}"; do
  compose+=(-f "$file")
done

echo "[launch] Mode: $WABI_MODE"
echo "[launch] Runtime: $WABI_RUNTIME"
echo "[launch] Container runtime: $CONTAINER_RUNTIME_LABEL ($COMPOSE_DISPLAY)"
echo "[launch] Compose files: ${compose_files[*]}"
if [[ "$FRONT_DOOR" == "proxy" ]]; then
  echo "[launch] Front door: proxy. Caddy answers for https://$PROXY_DOMAIN on ports 80 and 443; Wabi's own port is open on this machine only (127.0.0.1:${WABI_PROXY_LOCAL_PORT:-3001})."
  trusted=",${WABI_TRUSTED_PROXIES:-},"
  trusted="${trusted// /}"
  if [[ "$trusted" != ",," && "${trusted//\/32,/,}" != *",${WABI_EDGE_PREFIX:-10.213.47}.2,"* ]]; then
    echo "[launch] Warning: WABI_TRUSTED_PROXIES is set by hand and does not name this Caddy's address. If it is left over from another set-up, remove it: otherwise every visitor has the same address for Wabi, and banning it locks everybody out."
  fi
else
  echo "[launch] Front door: direct (no proxy started by this script)."
fi

echo "[launch] Validating compose config..."
"${compose[@]}" config >/dev/null
if [[ "$FRONT_DOOR" == "proxy" || "$FRONT_DOOR_TUNNEL_EDGE" == "true" ]]; then
  if ! "${compose[@]}" config 2>/dev/null | front_door_port_is_shut; then
    echo "[launch] With these compose files Wabi's own port would be open to everybody, not only to this machine, so nothing was started." >&2
    echo "[launch] This happens with Docker Compose older than 2.24.4. Update it, or write WABI_PORT_OUT=127.0.0.1:3001 in .env, and run again." >&2
    exit 1
  fi
fi

echo "[launch] Building and updating the Wabi Authority..."
"${compose[@]}" up -d --build wabi-server

if [[ "$FRONT_DOOR" == "proxy" ]]; then
  echo "[launch] Updating the reverse proxy (Caddy)..."
  # Made again each time, so that a changed Caddyfile.proxy is read.
  "${compose[@]}" --profile proxy up -d --no-deps --force-recreate caddy-proxy
fi

if [[ "$USE_TURN_PROFILE" == "true" ]]; then
  echo "[launch] Updating coturn profile service..."
  "${compose[@]}" --profile turn up -d --build --remove-orphans coturn
fi

effective_srt_profile="$USE_SRT_GATEWAY_PROFILE"
if [[ "$effective_srt_profile" == "auto" ]]; then
  if [[ "${MEDIA_SRT_GATEWAY_ENABLED:-false}" == "true" ]]; then
    effective_srt_profile="true"
  else
    effective_srt_profile="false"
  fi
fi

if [[ "$effective_srt_profile" == "true" ]]; then
  echo "[launch] Updating media-gateway profile service..."
  "${compose[@]}" --profile srt-gateway up -d --build --remove-orphans media-gateway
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
  echo "[launch] Updating livekit SFU profile service..."
  "${compose[@]}" --profile sfu up -d --build --remove-orphans livekit
fi

effective_tunnel_profile="$USE_TUNNEL_PROFILE"
if [[ "$effective_tunnel_profile" == "auto" ]]; then
  if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]]; then
    effective_tunnel_profile="true"
  else
    effective_tunnel_profile="false"
  fi
fi

if [[ "$TUNNEL_CONNECTOR" != "named" && "$TUNNEL_CONNECTOR" != "quick" ]]; then
  echo "[launch] Invalid TUNNEL_CONNECTOR: $TUNNEL_CONNECTOR (expected named|quick)" >&2
  exit 1
fi

if [[ "$effective_tunnel_profile" == "true" ]]; then
  if [[ "$FRONT_DOOR" == "proxy" ]]; then
    echo "[launch] The Cloudflare tunnel is on as well as the proxy. When people use the proxy, switch it off: USE_TUNNEL_PROFILE=false, and stop its containers."
  fi
  if [[ "$TUNNEL_CONNECTOR" == "named" ]]; then
    if [[ -z "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]]; then
      echo "[launch] Tunnel profile enabled, but CLOUDFLARE_TUNNEL_TOKEN is empty." >&2
      echo "[launch] Set CLOUDFLARE_TUNNEL_TOKEN in .env or export it before launch." >&2
      exit 1
    fi
    echo "[launch] Updating named Cloudflare tunnel profile services..."
    "${compose[@]}" --profile tunnel --profile tunnel-named up -d --build --remove-orphans caddy-tunnel cloudflared-named
  else
    echo "[launch] Updating quick Cloudflare tunnel profile services..."
    "${compose[@]}" --profile tunnel --profile tunnel-quick up -d --build --remove-orphans caddy-tunnel cloudflared-quick
  fi
fi

if [[ "$PRUNE_DANGLING_IMAGES" == "true" ]]; then
  echo "[launch] Pruning dangling images..."
  "$CONTAINER_ENGINE" image prune -f >/dev/null
fi

if [[ "$PRUNE_STOPPED_CONTAINERS" == "true" ]]; then
  echo "[launch] Pruning stopped containers..."
  "$CONTAINER_ENGINE" container prune -f >/dev/null
fi

front_door_value VITE_ENABLE_GOOGLE_STUN "$FRONTEND_ENV_FILE" || true
if [[ "$FRONT_DOOR_VALUE" == "true" ]]; then
  echo "[launch] Google STUN is on in frontend/.env. Builds made on this machine send each caller's network address to Google's STUN servers. To switch it off, set VITE_ENABLE_GOOGLE_STUN=false in frontend/.env and rebuild."
fi

if [[ "$FRONT_DOOR" == "proxy" ]] && { front_door_value COMPOSE_FILE "$ENV_FILE" || true; [[ "$FRONT_DOOR_VALUE" != *"$FRONT_DOOR_PROXY_FILE"* ]]; }; then
  echo "[launch] Do not run plain 'docker compose up -d' in this folder: it opens port ${WABI_PORT_OUT:-3001} to everybody again. Run this script, or add these two lines to .env to make the plain command right:"
  echo "[launch]   COMPOSE_FILE=docker-compose.yml:$FRONT_DOOR_PROXY_FILE"
  echo "[launch]   COMPOSE_PROFILES=proxy"
fi

echo "[launch] Done."
