#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091
source "$ROOT_DIR/scripts/lib/container-runtime.sh"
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

  if grep -Eq "^${key}=" "$file"; then
    sed -i.bak -E "s|^${key}=.*$|${key}=${value}|" "$file"
    rm -f "${file}.bak"
    return
  fi

  printf '\n%s=%s\n' "$key" "$value" >> "$file"
}

# Prints the host part of a call relay address other devices can reach, taken
# from TURN_EXTERNAL_IP (the part before any '/', since coturn accepts a
# public/private pair): an IPv4 address as is, or an IPv6 address in brackets.
# Prints nothing for loopback, private, carrier-shared, link-local, multicast,
# malformed or non-IP values. With a second argument "reason" it prints
# "public", "private" (private, carrier-shared or link-local) or "unusable"
# instead. Always returns 0.
turn_relay_host_from_external_ip() {
  local raw="${1:-}"
  local mode="${2:-host}"
  local address="${raw%%/*}"
  local verdict="unusable"
  local host=""
  local a b c d part lower head tail group count

  address="${address#"${address%%[![:space:]]*}"}"
  address="${address%"${address##*[![:space:]]}"}"

  if [[ "$address" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
    a="${BASH_REMATCH[1]}"; b="${BASH_REMATCH[2]}"; c="${BASH_REMATCH[3]}"; d="${BASH_REMATCH[4]}"
    verdict="public"
    for part in "$a" "$b" "$c" "$d"; do
      # The server's parser refuses leading zeros, so they count as malformed.
      if [[ ${#part} -gt 1 && "$part" == 0* ]] || (( 10#$part > 255 )); then
        verdict="unusable"
      fi
    done
    if [[ "$verdict" == "public" ]]; then
      a=$((10#$a)); b=$((10#$b))
      if (( a == 10 )) || (( a == 100 && b >= 64 && b <= 127 )) || (( a == 169 && b == 254 )) \
        || (( a == 172 && b >= 16 && b <= 31 )) || (( a == 192 && b == 168 )); then
        verdict="private"
      elif (( a == 0 || a == 127 || a >= 224 )); then
        verdict="unusable"
      else
        host="$address"
      fi
    fi
  elif [[ "$address" =~ ^[0-9A-Fa-f:]+$ && "$address" == *:* ]]; then
    lower="${address,,}"
    verdict="public"
    # Only well-formed addresses: hex groups of 1-4 digits, eight of them, or
    # fewer with exactly one '::'.
    if [[ "$lower" == *::*::* || "$lower" == *:::* ]]; then
      verdict="unusable"
    else
      if [[ "$lower" == *::* ]]; then
        head="${lower%%::*}"; tail="${lower#*::}"
      else
        head="$lower"; tail=""
      fi
      count=0
      for group in ${head//:/ } ${tail//:/ }; do
        if [[ ! "$group" =~ ^[0-9a-f]{1,4}$ ]]; then
          verdict="unusable"
        fi
        count=$((count + 1))
      done
      if [[ "$head" == :* || "$head" == *: || "$tail" == :* || "$tail" == *: ]]; then
        verdict="unusable"
      elif [[ "$lower" == *::* ]] && (( count > 7 )); then
        verdict="unusable"
      elif [[ "$lower" != *::* ]] && (( count != 8 )); then
        verdict="unusable"
      fi
    fi
    if [[ "$verdict" == "public" ]]; then
      # All zero (::, 0::, ::0, 0:0:0:0:0:0:0:0) is the unspecified address.
      if [[ ! "${lower//:/}" =~ [1-9a-f] || "$lower" == "::1" || "$lower" == ff* ]]; then
        verdict="unusable"
      elif [[ "$lower" =~ ^(fc|fd|fe[89ab]) ]]; then
        verdict="private"
      else
        host="[$lower]"
      fi
    fi
  fi

  if [[ "$mode" == "reason" ]]; then
    printf '%s\n' "$verdict"
  elif [[ -n "$host" ]]; then
    printf '%s\n' "$host"
  fi
  return 0
}

# Decides the server's call relay lines in .env (WABI_TURN_ENABLED,
# WABI_TURN_URI) and the secret coturn and the server share (TURN_HMAC_KEY).
# It switches the relay on only when this run starts coturn and it can write
# every relay line itself, switches its own setting off on a run that does not
# start coturn (LAUNCH_CALL_RELAY_SWITCH, read only by this script), never
# changes a relay line the operator set, never deletes a line, never prints a
# secret. Each relay line is read every way an env-file reader may read it
# (_relay_read); the script stops only when the server refuses the line under
# every reading, and otherwise warns, writes nothing and lets the server decide.
# It checks before it writes: _relay_decide plans every relay value that will
# be in force and checks the planned values; a stop (exit 1) happens before
# anything is written, and only then does _relay_commit write the plan.
settle_call_relay_env() {
  local enabled_present="" enabled_certain="" enabled="" enabled_verdicts="" enabled_any_on=false
  local uri_present="" uri_certain="" uri_verdict="" uri_value="" uri_host="" uri_where="" shared_line=""
  local secret_present="" secret_certain="" secret_verdict="" secret_readings="" secret_key="" secret_match=""
  local mark_certain="" mark="" lines_certain=false crlf=false unsure_said=""
  local hmac_key="" hmac_readings="" host="" reason="" hmac_generate=false hmac_placeholder="" reading=""
  local plan_enabled="" plan_uri="" plan_switch="" paused_uri="" secret_in_force=""
  local RELAY_PRESENT="" RELAY_READINGS="" RELAY_OPAQUE="" RELAY_VERDICTS="" RELAY_VERDICT="" RELAY_CERTAIN=""
  local crlf_warning='[launch] Warning: .env has Windows line endings (CR). coturn gets TURN_HMAC_KEY and TURN_EXTERNAL_IP through this script with the CR kept and will not start. Save .env with Unix line endings (for example: cp .env .env.crlf-copy && sed -i "s/\r$//" .env) and run again.'

  # Reads the line in force for KEY (the last one) the ways an env-file
  # reader such as Docker Compose, docker-compose v1 or podman-compose may
  # read it. Sets RELAY_PRESENT (yes, no, or maybe when every matching line
  # uses export), RELAY_READINGS (the possible values, one per line, with no
  # duplicates) and RELAY_OPAQUE (true when launch.sh cannot list every
  # reading: '$', a backquote, a backslash, an unclosed quote, export, spaces
  # around '=' or before the key, or a value or reading whose first or last
  # character is not printable ASCII: the server's trim strips Unicode spaces
  # such as U+00A0, which the C-locale trim here keeps). Never prints a value.
  _relay_read() {
    local LC_ALL=C key="$1" found line value base variant quote inner rest prefix reading seen
    local -a readings=()
    local comment_pattern='[[:space:]]#*'
    RELAY_PRESENT=no
    RELAY_READINGS=""
    RELAY_OPAQUE=false
    found="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=" "$ENV_FILE" 2>/dev/null || true)"
    if [[ -z "$found" ]]; then
      return 0
    fi
    if grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "$ENV_FILE" 2>/dev/null; then
      RELAY_PRESENT=yes
    else
      RELAY_PRESENT=maybe
    fi
    line="${found##*$'\n'}"
    if [[ "$line" =~ ^[[:space:]] ]]; then
      RELAY_OPAQUE=true
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    if [[ "$line" =~ ^export[[:space:]]+ ]]; then
      RELAY_OPAQUE=true
      line="${line#"${BASH_REMATCH[0]}"}"
    fi
    line="${line#"$key"}"
    if [[ "$line" != =* ]]; then
      RELAY_OPAQUE=true
    fi
    value="${line#*=}"
    base="${value%$'\r'}"
    if [[ "$base" =~ ^[[:space:]] || "$base" == *[\$\`\\]* ]]; then
      RELAY_OPAQUE=true
    fi
    if [[ -n "$base" && ( "${base:0:1}" != [[:print:]] || "${base: -1}" != [[:print:]] ) ]]; then
      RELAY_OPAQUE=true
    fi
    for variant in "$base" "$value"; do
      quote="${variant:0:1}"
      if [[ "$quote" == '"' || "$quote" == "'" ]]; then
        rest="${variant:1}"
        if [[ "$rest" == *"$quote"* ]]; then
          inner="${rest%%"$quote"*}"
          rest="${rest#*"$quote"}"
          if [[ "$rest" =~ ^[[:space:]]*$ || "$rest" =~ ^[[:space:]]+# ]]; then
            readings+=("$inner")
          fi
          readings+=("$inner$rest")
          continue
        fi
        RELAY_OPAQUE=true
      fi
      prefix="${variant%%$comment_pattern}"
      if [[ "$prefix" != "$variant" ]]; then
        readings+=("${prefix%"${prefix##*[![:space:]]}"}")
      fi
      readings+=("$variant")
    done
    seen=$'\n'
    for reading in "${readings[@]}"; do
      if [[ -n "$reading" && ( "${reading:0:1}" != [[:print:]] || "${reading: -1}" != [[:print:]] ) ]]; then
        RELAY_OPAQUE=true
      fi
      if [[ "$seen" != *$'\n'"$reading"$'\n'* ]]; then
        if [[ "$seen" != $'\n' ]]; then
          RELAY_READINGS+=$'\n'
        fi
        seen+="$reading"$'\n'
        RELAY_READINGS+="$reading"
      fi
    done
  }
  # Reads KEY with _relay_read and maps each reading to what the server makes
  # of it (config.rs TurnStartupConfig): WABI_TURN_ENABLED gives off, on or
  # refused; WABI_TURN_URI gives ok or refused; a secret gives blank or set;
  # any other key gives its trimmed, lowercased value. A missing line gives
  # off, refused or missing. Sets RELAY_VERDICTS (one per line), RELAY_CERTAIN
  # (true when the line is not opaque, not maybe, and every reading agrees)
  # and RELAY_VERDICT (that verdict, or "mixed").
  _relay_verdict_of() {
    local key="$1" reading trimmed verdict seen=$'\n'
    _relay_read "$key"
    RELAY_VERDICTS=""
    if [[ "$RELAY_PRESENT" == "no" ]]; then
      case "$key" in
        WABI_TURN_ENABLED) RELAY_VERDICTS=off ;;
        WABI_TURN_URI) RELAY_VERDICTS=refused ;;
        WABI_TURN_SECRET|TURN_HMAC_KEY) RELAY_VERDICTS=missing ;;
        *) RELAY_VERDICTS="" ;;
      esac
      RELAY_CERTAIN=true
      RELAY_VERDICT="$RELAY_VERDICTS"
      return 0
    fi
    while IFS= read -r reading; do
      trimmed="$(_relay_trim "$reading")"
      case "$key" in
        WABI_TURN_ENABLED)
          case "${trimmed,,}" in
            true|1) verdict=on ;;
            false|0) verdict=off ;;
            *) verdict=refused ;;
          esac
          ;;
        WABI_TURN_URI)
          if _relay_uri_ok "$trimmed"; then verdict=ok; else verdict=refused; fi
          ;;
        WABI_TURN_SECRET|TURN_HMAC_KEY)
          if [[ -z "$trimmed" ]]; then verdict=blank; else verdict=set; fi
          ;;
        *) verdict="${trimmed,,}" ;;
      esac
      if [[ "$seen" != *$'\n'"$verdict"$'\n'* ]]; then
        if [[ "$seen" != $'\n' ]]; then
          RELAY_VERDICTS+=$'\n'
        fi
        seen+="$verdict"$'\n'
        RELAY_VERDICTS+="$verdict"
      fi
    done <<< "$RELAY_READINGS"
    RELAY_CERTAIN=false
    RELAY_VERDICT=mixed
    if [[ "$RELAY_VERDICTS" != *$'\n'* ]]; then
      RELAY_VERDICT="$RELAY_VERDICTS"
      if [[ "$RELAY_OPAQUE" == "false" && "$RELAY_PRESENT" == "yes" ]]; then
        RELAY_CERTAIN=true
      fi
    fi
  }
  # Trims spaces, tabs and CR at both ends, as the server's trim does for
  # ASCII (non-ASCII edges make a line opaque instead).
  _relay_trim() {
    local LC_ALL=C value="$1"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    printf '%s' "$value"
  }
  # The first reading: CR dropped, quotes and any comment stripped.
  _relay_first_reading() {
    _relay_trim "${RELAY_READINGS%%$'\n'*}"
  }
  # Compares two reading lists: equal (one reading each, the same), differs
  # (no pair is equal) or maybe.
  _relay_compare() {
    local a b any_equal=false
    if [[ "$1" != *$'\n'* && "$2" != *$'\n'* && "$1" == "$2" ]]; then
      echo equal
      return 0
    fi
    while IFS= read -r a; do
      while IFS= read -r b; do
        if [[ "$a" == "$b" ]]; then any_equal=true; fi
      done <<< "$2"
    done <<< "$1"
    if [[ "$any_equal" == "true" ]]; then echo maybe; else echo differs; fi
  }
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
  _relay_write() {
    upsert_env_file_key "$ENV_FILE" "$1" "$2"
    export "$1=$2"
  }
  # Writes the plan. Switching on: TURN_HMAC_KEY, WABI_TURN_URI,
  # LAUNCH_CALL_RELAY_SWITCH, then WABI_TURN_ENABLED=true last. Switching off:
  # WABI_TURN_ENABLED=false first. A run stopped between two writes leaves
  # lines the server accepts.
  _relay_commit() {
    if [[ "$plan_enabled" == "false" ]]; then
      _relay_write WABI_TURN_ENABLED false
      [[ -z "$plan_switch" ]] || _relay_write LAUNCH_CALL_RELAY_SWITCH "$plan_switch"
      return 0
    fi
    if [[ "$hmac_generate" == "true" ]]; then
      _relay_write TURN_HMAC_KEY "$hmac_key"
      _relay_read TURN_SHARED_SECRET
      if [[ -n "$RELAY_READINGS" ]]; then
        echo "[launch] Wrote TURN_HMAC_KEY, the secret coturn and the server both read. TURN_SHARED_SECRET in .env was never read by anything; you may delete that line."
      else
        echo "[launch] Wrote TURN_HMAC_KEY, the secret coturn and the server both read."
      fi
    fi
    [[ -z "$plan_uri" ]] || _relay_write WABI_TURN_URI "$plan_uri"
    [[ -z "$plan_switch" ]] || _relay_write LAUNCH_CALL_RELAY_SWITCH "$plan_switch"
    [[ -z "$plan_enabled" ]] || _relay_write WABI_TURN_ENABLED "$plan_enabled"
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
      _relay_verdict_of TURN_HMAC_KEY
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
  # The shape checks of TurnEndpoint::parse in config.rs, which the server
  # runs at start when the relay is on.
  _relay_ipv4_ok() {
    local LC_ALL=C part
    [[ "$1" =~ ^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || return 1
    for part in ${1//./ }; do
      if [[ ${#part} -gt 1 && "$part" == 0* ]] || (( 10#$part > 255 )); then
        return 1
      fi
    done
    return 0
  }
  # Prints how many 16-bit groups a ':'-separated list without '::' holds.
  _relay_ipv6_groups() {
    local LC_ALL=C list="$1" count=0 part rest
    if [[ -z "$list" ]]; then
      echo 0
      return 0
    fi
    [[ "$list" != :* && "$list" != *: && "$list" != *::* ]] || return 1
    rest="$list"
    while [[ -n "$rest" ]]; do
      part="${rest%%:*}"
      if [[ "$rest" == *:* ]]; then rest="${rest#*:}"; else rest=""; fi
      if [[ "$part" == *.* ]]; then
        [[ -z "$rest" ]] && _relay_ipv4_ok "$part" || return 1
        count=$((count + 2))
      else
        [[ "$part" =~ ^[0-9A-Fa-f]{1,4}$ ]] || return 1
        count=$((count + 1))
      fi
    done
    echo "$count"
  }
  _relay_ipv6_ok() {
    local LC_ALL=C address="$1" head tail head_count tail_count part first nonzero=false
    [[ "$address" =~ ^[0-9A-Fa-f:.]+$ ]] || return 1
    if [[ "$address" == *::* ]]; then
      head="${address%%::*}"
      tail="${address#*::}"
      [[ "$tail" != *::* && "$head" != *.* ]] || return 1
      head_count="$(_relay_ipv6_groups "$head")" || return 1
      tail_count="$(_relay_ipv6_groups "$tail")" || return 1
      (( head_count + tail_count <= 7 )) || return 1
    else
      head_count="$(_relay_ipv6_groups "$address")" || return 1
      (( head_count == 8 )) || return 1
    fi
    # Refuse the unspecified address (all zero) and multicast (ff00::/8).
    for part in ${address//[:.]/ }; do
      if [[ "$part" =~ [1-9A-Fa-f] ]]; then nonzero=true; fi
    done
    [[ "$nonzero" == "true" ]] || return 1
    first="${address%%:*}"
    if [[ -n "$first" ]] && (( 16#$first >= 0xff00 )); then
      return 1
    fi
    return 0
  }
  _relay_uri_ok() {
    local LC_ALL=C rest="$1" host port=""
    if [[ "${rest,,}" == turns:* ]]; then
      rest="${rest:6}"
    elif [[ "${rest,,}" == turn:* ]]; then
      rest="${rest:5}"
    fi
    rest="${rest#//}"
    [[ -n "$rest" && ! "$rest" =~ [[:space:]/?#@\\] ]] || return 1
    if [[ "$rest" == \[* ]]; then
      [[ "$rest" == *\]* ]] || return 1
      host="${rest#\[}"
      host="${host%%\]*}"
      rest="${rest#*\]}"
      _relay_ipv6_ok "$host" || return 1
      if [[ -n "$rest" ]]; then
        [[ "$rest" == :* ]] || return 1
        port="${rest#:}"
        [[ -n "$port" ]] || return 1
      fi
    else
      host="${rest%%:*}"
      if [[ "$rest" == *:* ]]; then
        port="${rest#*:}"
        [[ -n "$port" ]] || return 1
      fi
      while [[ "$host" == *. ]]; do host="${host%.}"; done
      [[ -n "$host" && ${#host} -le 253 ]] || return 1
      [[ "$host" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]] || return 1
      if [[ "$host" =~ ^[0-9.]+$ ]]; then
        _relay_ipv4_ok "$host" || return 1
        local first_octet="${host%%.*}"
        if [[ "$host" == "0.0.0.0" || "$host" == "255.255.255.255" ]] \
          || (( 10#$first_octet >= 224 && 10#$first_octet <= 239 )); then
          return 1
        fi
      fi
    fi
    if [[ -n "$port" ]]; then
      [[ "$port" =~ ^[0-9]+$ ]] || return 1
      while [[ "$port" == 0* ]]; do port="${port#0}"; done
      [[ -n "$port" && ${#port} -le 5 ]] && (( port <= 65535 )) || return 1
    fi
    return 0
  }
  # Prints a fixed phrase saying why _relay_uri_ok refused a value. It never
  # repeats the value, which may hold a login and a password.
  _relay_uri_reason() {
    local LC_ALL=C rest="$1" host port=""
    if [[ "${rest,,}" == turns:* ]]; then
      rest="${rest:6}"
    elif [[ "${rest,,}" == turn:* ]]; then
      rest="${rest:5}"
    fi
    rest="${rest#//}"
    if [[ -z "$rest" ]]; then
      echo 'it is empty'
    elif [[ "$rest" == *@* ]]; then
      echo 'it contains a login (@)'
    elif [[ "$rest" =~ [[:space:]/?#\\] ]]; then
      echo 'it contains a space, path, query or comment'
    else
      if [[ "$rest" == \[* ]]; then
        host="${rest#\[}"
        host="${host%%\]*}"
        if [[ "$rest" != *\]* ]] || ! _relay_ipv6_ok "$host"; then
          echo 'the host is not a valid name or IP address'
          return 0
        fi
        rest="${rest#*\]}"
        if [[ "$rest" == :* ]]; then port="${rest#:}"; elif [[ -n "$rest" ]]; then
          echo 'it does not match host[:port] or turn[s]:host[:port]'
          return 0
        fi
      else
        host="${rest%%:*}"
        if [[ "$rest" == *:* ]]; then port="${rest#*:}"; fi
        if ! _relay_uri_ok "$host"; then
          echo 'the host is not a valid name or IP address'
          return 0
        fi
      fi
      if [[ "$rest" == *:* ]] && ! _relay_uri_ok "turn:example.org:$port"; then
        echo 'the port is not 1-65535'
      else
        echo 'it does not match host[:port] or turn[s]:host[:port]'
      fi
    fi
  }
  # Prints the number of the line in .env that is in force (the last one).
  _relay_line_number() {
    grep -nE "^$1=" "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d: -f1 || true
  }
  # Where the relay address $1 points, compared with TURN_EXTERNAL_IP's
  # $host: sets uri_host and uri_where (here, elsewhere or unknown). Host
  # names are not resolved, so they stay unknown.
  _relay_uri_where() {
    uri_host="${1#*:}"
    [[ "${1,,}" == turn:* || "${1,,}" == turns:* ]] || uri_host="$1"
    uri_host="${uri_host#//}"
    if [[ "$uri_host" == \[* ]]; then
      uri_host="${uri_host%%]*}]"
    else
      uri_host="${uri_host%%:*}"
    fi
    uri_host="${uri_host,,}"
    while [[ "$uri_host" == *. ]]; do uri_host="${uri_host%.}"; done
    uri_where=unknown
    if [[ -n "$host" && "$uri_host" == "$host" ]]; then
      uri_where=here
    elif [[ -n "$host" && ( "$uri_host" =~ ^[0-9.]+$ || "$uri_host" == \[* ) ]]; then
      uri_where=elsewhere
    fi
  }
  # The report for a relay address that certainly names another machine.
  _relay_elsewhere_line() {
    echo "[launch] Call relay: on, using WABI_TURN_URI from .env (set by you), which names $uri_host, while TURN_EXTERNAL_IP gives $host. The coturn this run started is not that relay; that relay must use the same secret as the server. If WABI_TURN_URI should name this machine, fix it."
  }

  # Plans and checks the relay lines. It writes nothing: it sets
  # hmac_generate, hmac_key and the plan_* values, which _relay_commit writes.
  # Its only stops (exit 1) therefore come before any write.
  _relay_decide() {
  _relay_verdict_of WABI_TURN_ENABLED
  enabled_present="$RELAY_PRESENT"; enabled_certain="$RELAY_CERTAIN"
  enabled="$RELAY_VERDICT"; enabled_verdicts="$RELAY_VERDICTS"
  if [[ "$enabled_certain" == "true" ]]; then
    enabled_any_on=false
    [[ "$enabled" != "on" ]] || enabled_any_on=true
  elif [[ $'\n'"$enabled_verdicts"$'\n' == *$'\n'on$'\n'* ]]; then
    enabled_any_on=true
  fi
  _relay_verdict_of WABI_TURN_URI
  uri_present="$RELAY_PRESENT"; uri_certain="$RELAY_CERTAIN"
  _relay_verdict_of WABI_TURN_SECRET
  secret_present="$RELAY_PRESENT"; secret_certain="$RELAY_CERTAIN"
  secret_verdict="$RELAY_VERDICT"; secret_readings="$RELAY_READINGS"
  _relay_verdict_of LAUNCH_CALL_RELAY_SWITCH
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
    # none: no line, or a plain line whose every reading is empty or a
    # placeholder (upsert_env_file_key then replaces that line in place).
    _relay_verdict_of TURN_HMAC_KEY
    hmac_readings="$RELAY_READINGS"
    hmac_key="$(_relay_first_reading)"
    hmac_placeholder=false
    if [[ "$RELAY_PRESENT" == "yes" && "$RELAY_OPAQUE" == "false" ]]; then
      hmac_placeholder=true
      while IFS= read -r reading; do
        reading="$(_relay_trim "$reading")"
        if [[ -n "$reading" && "$reading" != REPLACE_ME* && "$reading" != replace_with* ]]; then
          hmac_placeholder=false
        fi
      done <<< "$RELAY_READINGS"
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
        _relay_verdict_of WABI_TURN_URI
        paused_uri=""
        if [[ "$RELAY_CERTAIN" != "true" ]]; then
          paused_uri="a line launch.sh cannot read for sure"
        elif [[ "$RELAY_PRESENT" == "no" || -z "$(_relay_first_reading)" ]]; then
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
      elif [[ "$secret_present" == "yes" && "$(_relay_compare "$secret_readings" "$hmac_readings")" == "differs" ]]; then
        echo "[launch] Call relay: off. WABI_TURN_SECRET in .env differs from TURN_HMAC_KEY, so coturn would refuse the server's relay passwords. Remove WABI_TURN_SECRET or make the two equal, and run again."
      elif [[ "$secret_present" == "yes" && "$(_relay_compare "$secret_readings" "$hmac_readings")" == "maybe" ]]; then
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
      elif ! _relay_uri_ok "turn:$host:3478"; then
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
  _relay_verdict_of WABI_TURN_URI
  uri_present="$RELAY_PRESENT"; uri_certain="$RELAY_CERTAIN"; uri_verdict="$RELAY_VERDICT"
  uri_value="$(_relay_first_reading)"
  if [[ -n "$plan_uri" ]]; then
    # The planned value, checked above with _relay_uri_ok.
    uri_present=yes; uri_certain=true; uri_verdict=ok; uri_value="$plan_uri"
  fi
  if [[ "$secret_present" == "yes" ]]; then
    secret_key=WABI_TURN_SECRET
  elif [[ "$secret_present" == "maybe" ]]; then
    secret_key=WABI_TURN_SECRET
    secret_certain=false
  else
    secret_key=TURN_HMAC_KEY
    _relay_verdict_of TURN_HMAC_KEY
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
      echo "[launch] WABI_TURN_URI in .env is not an address the server accepts (line $(_relay_line_number WABI_TURN_URI): $(_relay_uri_reason "$uri_value")). The server refuses to start like that. Fix that line or set WABI_TURN_ENABLED=false, and run again." >&2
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
    _relay_uri_where "$uri_value"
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
    secret_match="$(_relay_compare "$secret_readings" "$hmac_readings")"
  elif [[ "$hmac_readings" == *$'\n'* ]]; then
    # coturn gets bash's reading of TURN_HMAC_KEY; the server reads env_file.
    secret_match=hmac_maybe
  fi
  # Where the URI points, compared with TURN_EXTERNAL_IP.
  _relay_uri_where "$uri_value"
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

configure_defaults() {
  local domain mode runtime public_ip frontend_url public_url turn_realm turn_secret jwt_secret
  local db_mode giphy_key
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

  domain="$(normalize_domain "${WABI_DOMAIN:-localhost}")"
  mode="${WABI_MODE:-normal}"
  runtime="${WABI_RUNTIME:-node}"
  giphy_key="${GIPHY_KEY:-${VITE_GIPHY_API_KEY:-}}"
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

OPENMOJI_VERSION=15.1.0
EOF

  cat > "$FRONTEND_ENV_FILE" <<EOF
VITE_SOCKET_URL=
VITE_GIPHY_API_KEY=$giphy_key
VITE_TURN_SERVER=$public_ip
VITE_TURN_PORT=3478
VITE_USE_TURNS=false
VITE_ENABLE_GOOGLE_STUN=true
VITE_VIDEO_COMPRESSION_CLIENT_METRICS=$video_compression_metrics
EOF

  echo "[launch] Generated config:"
  echo "  - $ENV_FILE"
  echo "  - $FRONTEND_ENV_FILE"
}

is_config_missing() {
  [[ ! -s "$ENV_FILE" || ! -s "$FRONTEND_ENV_FILE" ]]
}

validate_security_config() {
  local errors=()

  if [[ -z "${JWT_SECRET:-}" || "${JWT_SECRET}" == "replace_with_long_random_jwt_secret" || "${JWT_SECRET}" == "dev-secret-change-in-production" ]]; then
    errors+=("JWT_SECRET must be set to a strong non-placeholder value.")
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

if [[ "$RECONFIGURE" == "true" ]] || is_config_missing; then
  echo "[launch] First run or reconfigure requested. Bootstrapping defaults..."
  configure_defaults
fi

# Preserve caller-provided overrides instead of letting .env overwrite them.
CLI_WABI_MODE="${WABI_MODE-}"
CLI_WABI_RUNTIME="${WABI_RUNTIME-}"

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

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

echo "[launch] Validating compose config..."
"${compose[@]}" config >/dev/null

echo "[launch] Building and updating the Wabi Authority..."
"${compose[@]}" up -d --build wabi-server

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

echo "[launch] Done."
