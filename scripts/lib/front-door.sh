#!/usr/bin/env bash
# How visitors reach the server, read from .env. Shared by scripts/launch.sh and
# scripts/deploy-clean.sh, so that an update never opens a port the set-up shut.
#
# Nothing here writes a file, starts a container or exits, and nothing prints a
# value from .env. Needs scripts/lib/call-relay.sh, whose .env reader it uses.

if [[ -n "${WABI_FRONT_DOOR_LIB_LOADED:-}" ]]; then
  return 0
fi
WABI_FRONT_DOOR_LIB_LOADED=1

FRONT_DOOR_PROXY_FILE="docker-compose.proxy.yml"
FRONT_DOOR_TUNNEL_FILE="docker-compose.tunnel-edge.yml"

# What front_door_value and front_door_from_env leave behind.
FRONT_DOOR_VALUE=""
FRONT_DOOR_SAVED=""
FRONT_DOOR_TUNNEL_EDGE=false
FRONT_DOOR_PROBLEM=""

# Puts the value of KEY in FILE in FRONT_DOOR_VALUE; empty when it is missing.
# Returns 1 when readers of .env may not agree what the line says.
front_door_value() {
  local LC_ALL=C line="" plain='^[A-Z_]+=([A-Za-z0-9._/:;,-]*)'$'\r''$'
  call_relay_read "$2" "$1"
  FRONT_DOOR_VALUE=""
  [[ "$RELAY_PRESENT" != "no" ]] || return 0
  FRONT_DOOR_VALUE="$(call_relay_first_reading)"
  [[ "$RELAY_PRESENT" == "yes" ]] || return 1
  [[ "$RELAY_OPAQUE" != "false" ]] || return 0
  # A plain line that is only in doubt because the file has Windows line endings.
  line="$(LC_ALL=C grep -aE "^$1=" -- "$2" | tail -n 1)" || return 1
  [[ "$line" =~ $plain && "${BASH_REMATCH[1]}" == "$FRONT_DOOR_VALUE" ]]
}

# Reads the front door from FILE. Sets FRONT_DOOR_SAVED (proxy, direct, or empty
# when .env says nothing), FRONT_DOOR_TUNNEL_EDGE, and FRONT_DOOR_PROBLEM, a
# sentence when the lines cannot be used. A caller must then stop: going on as if
# nothing were set would open the server's port to everybody.
front_door_from_env() {
  local file="$1" files=""
  FRONT_DOOR_SAVED=""
  FRONT_DOOR_TUNNEL_EDGE=false
  FRONT_DOOR_PROBLEM=""
  if ! front_door_value WABI_FRONT_DOOR "$file"; then
    FRONT_DOOR_PROBLEM="The WABI_FRONT_DOOR line in .env can be read in more than one way. Write it as WABI_FRONT_DOOR=proxy with nothing before or behind it."
    return 0
  fi
  case "${FRONT_DOOR_VALUE,,}" in
    ""|direct|proxy) FRONT_DOOR_SAVED="${FRONT_DOOR_VALUE,,}" ;;
    *)
      FRONT_DOOR_PROBLEM="WABI_FRONT_DOOR in .env is neither proxy nor direct."
      return 0
      ;;
  esac
  # Compose itself reads COMPOSE_FILE from .env; the readings are looked at as a
  # whole, because a doubtful line that names our file may still count.
  front_door_value COMPOSE_FILE "$file" || true
  files="$RELAY_READINGS"
  if [[ "$files" == *"$FRONT_DOOR_PROXY_FILE"* ]]; then
    if [[ "$FRONT_DOOR_SAVED" == "direct" ]]; then
      FRONT_DOOR_PROBLEM="WABI_FRONT_DOOR in .env says direct, but COMPOSE_FILE there names $FRONT_DOOR_PROXY_FILE. Change one of the two."
      return 0
    fi
    FRONT_DOOR_SAVED=proxy
  fi
  if [[ "$files" == *"$FRONT_DOOR_TUNNEL_FILE"* ]]; then
    FRONT_DOOR_TUNNEL_EDGE=true
    if [[ "$FRONT_DOOR_SAVED" == "proxy" ]]; then
      FRONT_DOOR_PROBLEM="Use either the proxy or $FRONT_DOOR_TUNNEL_FILE, not both. Change WABI_FRONT_DOOR or COMPOSE_FILE in .env."
    fi
  fi
}

# Where NAME lies when the first compose file is BASE.
front_door_beside() {
  case "$1" in
    */*) printf '%s/%s' "${1%/*}" "$2" ;;
    *) printf '%s' "$2" ;;
  esac
}

# Reads a finished configuration (`docker compose config`) on standard input.
# Succeeds only when every port of wabi-server is on this machine's own address.
# Compose before 2.24.4 does not know `!override` and adds the shut port beside
# the open one without a word, so the file alone proves nothing.
front_door_port_is_shut() {
  awk '
    /^[^ ]/ { services = ($0 ~ /^services:/); server = 0; ports = 0; next }
    services && /^  [^ -]/ { server = ($0 ~ /^  "?wabi-server"?:/); ports = 0; if (server) seen = 1; next }
    server && /^    [^ -]/ { ports = ($0 ~ /^    ports:/); next }
    server && ports && /^ *- / { entries++; if ($0 ~ /^ *- ["\047]?127\.0\.0\.1:/) shut++ }
    server && ports && /^ *(- )?host_ip: *["\047]?127\.0\.0\.1["\047]? *$/ { shut++ }
    END { exit !(seen && entries == shut) }
  '
}
