#!/usr/bin/env bash
# The call relay's rules, shared by scripts/launch.sh and scripts/deploy-clean.sh.
#
# Everything here reads .env text and decides what the server and coturn will
# do with it. Nothing here writes a file, changes a variable outside its own
# answers, starts or stops a container, or exits. launch.sh keeps the one step
# that writes .env, because that step is also the one that starts coturn.
#
# Names that begin with an underscore are private to this file; call_relay_*
# names and turn_relay_host_from_external_ip are the interface.

if [[ -n "${WABI_CALL_RELAY_LIB_LOADED:-}" ]]; then
  return 0
fi
WABI_CALL_RELAY_LIB_LOADED=1

# What the last call_relay_verdict left behind. Empty until it has run.
CALL_RELAY_STATE=""
CALL_RELAY_REASON=""
CALL_RELAY_WHERE=""
CALL_RELAY_COTURN=""

# What call_relay_where left behind, and the address it took out of a relay URI.
CALL_RELAY_URI_HOST=""

# What call_relay_read and call_relay_verdict_of leave behind. These names match
# the ones launch.sh's settle step already used, so its own code reads them
# unchanged.
RELAY_PRESENT=""
RELAY_READINGS=""
RELAY_OPAQUE=""
RELAY_VERDICTS=""
RELAY_CERTAIN=""
RELAY_VERDICT=""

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

_call_relay_ipv4_ok() {
  local LC_ALL=C part
  [[ "$1" =~ ^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || return 1
  for part in ${1//./ }; do
    if [[ ${#part} -gt 1 && "$part" == 0* ]] || (( 10#$part > 255 )); then
      return 1
    fi
  done
  return 0
}

_call_relay_ipv6_groups() {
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
      [[ -z "$rest" ]] && _call_relay_ipv4_ok "$part" || return 1
      count=$((count + 2))
    else
      [[ "$part" =~ ^[0-9A-Fa-f]{1,4}$ ]] || return 1
      count=$((count + 1))
    fi
  done
  echo "$count"
}

_call_relay_ipv6_ok() {
  local LC_ALL=C address="$1" head tail head_count tail_count part first nonzero=false
  [[ "$address" =~ ^[0-9A-Fa-f:.]+$ ]] || return 1
  if [[ "$address" == *::* ]]; then
    head="${address%%::*}"
    tail="${address#*::}"
    [[ "$tail" != *::* && "$head" != *.* ]] || return 1
    head_count="$(_call_relay_ipv6_groups "$head")" || return 1
    tail_count="$(_call_relay_ipv6_groups "$tail")" || return 1
    (( head_count + tail_count <= 7 )) || return 1
  else
    head_count="$(_call_relay_ipv6_groups "$address")" || return 1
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

call_relay_uri_ok() {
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
    _call_relay_ipv6_ok "$host" || return 1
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
      _call_relay_ipv4_ok "$host" || return 1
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

call_relay_uri_reason() {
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
      if [[ "$rest" != *\]* ]] || ! _call_relay_ipv6_ok "$host"; then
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
      if ! call_relay_uri_ok "$host"; then
        echo 'the host is not a valid name or IP address'
        return 0
      fi
    fi
    if [[ "$rest" == *:* ]] && ! call_relay_uri_ok "turn:example.org:$port"; then
      echo 'the port is not 1-65535'
    else
      echo 'it does not match host[:port] or turn[s]:host[:port]'
    fi
  fi
}

# Prints an IPv6 address _call_relay_ipv6_ok accepts (no brackets) as eight
# lower-case groups without leading zeros, so that two spellings of one address
# are the same text.
_call_relay_ipv6_full() {
  local LC_ALL=C address="${1,,}" head tail="" part out="" missing a b c d
  local -a head_parts=() tail_parts=()
  if [[ "$address" == *.* ]]; then
    # A dotted IPv4 tail is the last two groups.
    IFS=. read -r a b c d <<< "${address##*:}"
    printf -v part '%x:%x' "$((10#$a * 256 + 10#$b))" "$((10#$c * 256 + 10#$d))"
    address="${address%:*}:$part"
  fi
  head="${address%%::*}"
  [[ "$address" != *::* ]] || tail="${address#*::}"
  IFS=: read -r -a head_parts <<< "$head"
  IFS=: read -r -a tail_parts <<< "$tail"
  missing=$((8 - ${#head_parts[@]} - ${#tail_parts[@]}))
  for part in ${head_parts[@]+"${head_parts[@]}"}; do
    printf -v out '%s:%x' "$out" "$((16#$part))"
  done
  while (( missing > 0 )); do
    out+=":0"
    missing=$((missing - 1))
  done
  for part in ${tail_parts[@]+"${tail_parts[@]}"}; do
    printf -v out '%s:%x' "$out" "$((16#$part))"
  done
  printf '%s\n' "${out#:}"
}

# Where the relay address $1 points, compared with $2, the relay host
# TURN_EXTERNAL_IP gives: sets CALL_RELAY_URI_HOST and CALL_RELAY_WHERE:
#   here       the same address, however it is spelled
#   elsewhere  another public address of the same kind (IPv4 or IPv6), and for
#              IPv6 in another /64. This machine may still have both; .env does
#              not say.
#   unknown    anything else: a host name (not resolved), no TURN_EXTERNAL_IP to
#              compare with, a private, tailnet, loopback or link-local address,
#              the other kind of address, or a neighbour in the same IPv6 /64
call_relay_where() {
  local LC_ALL=C uri_host="${1#*:}" host="$2" uri_full="" host_full=""
  [[ "${1,,}" == turn:* || "${1,,}" == turns:* ]] || uri_host="$1"
  uri_host="${uri_host#//}"
  if [[ "$uri_host" == \[* ]]; then
    uri_host="${uri_host%%]*}]"
  else
    uri_host="${uri_host%%:*}"
  fi
  uri_host="${uri_host,,}"
  while [[ "$uri_host" == *. ]]; do uri_host="${uri_host%.}"; done
  CALL_RELAY_URI_HOST="$uri_host"
  CALL_RELAY_WHERE=unknown
  if [[ -z "$host" ]]; then
    return 0
  fi
  if [[ "$uri_host" == "$host" ]]; then
    CALL_RELAY_WHERE=here
  elif [[ "$uri_host" =~ ^[0-9.]+$ && "$host" =~ ^[0-9.]+$ ]]; then
    if [[ "$(turn_relay_host_from_external_ip "$uri_host" reason)" == "public" ]]; then
      CALL_RELAY_WHERE=elsewhere
    fi
  elif [[ "$uri_host" == \[*\] && "$host" == \[*\] ]] && _call_relay_ipv6_ok "${uri_host:1:-1}"; then
    uri_full="$(_call_relay_ipv6_full "${uri_host:1:-1}")"
    host_full="$(_call_relay_ipv6_full "${host:1:-1}")"
    if [[ "$uri_full" == "$host_full" ]]; then
      CALL_RELAY_WHERE=here
    elif [[ "${uri_full%:*:*:*:*}" != "${host_full%:*:*:*:*}" \
      && "$(turn_relay_host_from_external_ip "${uri_host:1:-1}" reason)" == "public" ]]; then
      CALL_RELAY_WHERE=elsewhere
    fi
  fi
}

# Reads the line in force for KEY (the last one) in FILE the ways an env-file
# reader such as Docker Compose, docker-compose v1 or podman-compose may read
# it. Compose also takes "KEY: value", and a byte-order mark or a no-break space
# before the key. Sets RELAY_PRESENT (yes, no, or maybe when no matching line is
# a plain KEY=), RELAY_READINGS (the possible values, one per line, with no
# duplicates) and RELAY_OPAQUE (true when it cannot list every reading: '$', a
# backquote, a backslash, an unclosed quote, export, KEY: instead of KEY=,
# anything round '=' or before the key, or a value or reading whose first or last
# character is not printable ASCII: the server's trim strips Unicode spaces such
# as U+00A0, which the C-locale trim here keeps). Never prints a value.
#
# grep and tr are given LC_ALL=C themselves, because the local one does not
# reach them: in a UTF-8 locale grep skips a line with a byte that is not UTF-8.
# -a and tr keep a null byte in the file from hiding the lines.
call_relay_read() {
  local LC_ALL=C file="$1" key="$2"
  local found line value base variant quote inner rest prefix reading seen
  local -a readings=()
  local comment_pattern='[[:space:]]#*'
  RELAY_PRESENT=no
  RELAY_READINGS=""
  RELAY_OPAQUE=false
  found="$(LC_ALL=C grep -aE "^[^[:graph:]]*(export[^[:graph:]]+)?${key}[^[:graph:]]*[=:]" -- "$file" 2>/dev/null \
    | LC_ALL=C tr '\000' '\001' || true)"
  if [[ -z "$found" ]]; then
    return 0
  fi
  if LC_ALL=C grep -aEq "^[[:space:]]*${key}[[:space:]]*=" -- "$file" 2>/dev/null; then
    RELAY_PRESENT=yes
  else
    RELAY_PRESENT=maybe
  fi
  line="${found##*$'\n'}"
  if [[ "$line" =~ ^[^[:graph:]] ]]; then
    RELAY_OPAQUE=true
    line="${line#"${line%%[[:graph:]]*}"}"
  fi
  if [[ "$line" =~ ^export[^[:graph:]]+ ]]; then
    RELAY_OPAQUE=true
    line="${line#"${BASH_REMATCH[0]}"}"
  fi
  line="${line#"$key"}"
  if [[ "$line" != =* ]]; then
    RELAY_OPAQUE=true
  fi
  value="${line#*[=:]}"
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
        # Compose drops what follows the closing quote; bash joins it on.
        readings+=("$inner" "$inner$rest")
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

# Reads KEY in FILE with call_relay_read and maps each reading to what the server
# makes of it (config.rs TurnStartupConfig): WABI_TURN_ENABLED gives off, on or
# refused; WABI_TURN_URI gives ok or refused; a secret gives blank or set; any
# other key gives its trimmed, lowercased value. A missing line gives off,
# refused or missing. Sets RELAY_VERDICTS (one per line), RELAY_CERTAIN (true
# when the line is not opaque, not maybe, and every reading agrees) and
# RELAY_VERDICT (that verdict, or "mixed").
call_relay_verdict_of() {
  # LC_ALL=C: in a UTF-8 locale read loses a reading that ends in a cut-off
  # UTF-8 character.
  local LC_ALL=C key="$1" file="$2"
  local reading trimmed verdict seen=$'\n'
  call_relay_read "$file" "$key"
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
    trimmed="$(call_relay_trim "$reading")"
    case "$key" in
      WABI_TURN_ENABLED)
        case "${trimmed,,}" in
          true|1) verdict=on ;;
          false|0) verdict=off ;;
          *) verdict=refused ;;
        esac
        ;;
      WABI_TURN_URI)
        if call_relay_uri_ok "$trimmed"; then verdict=ok; else verdict=refused; fi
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

# Trims spaces, tabs and CR at both ends, as the server's trim does for ASCII
# (non-ASCII edges make a line opaque instead).
call_relay_trim() {
  local LC_ALL=C value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

# The first reading: CR dropped, quotes and any comment stripped.
call_relay_first_reading() {
  call_relay_trim "${RELAY_READINGS%%$'\n'*}"
}

# Compares two reading lists: equal (one reading each, the same), differs (no
# pair is equal) or maybe.
call_relay_compare() {
  local LC_ALL=C a b any_equal=false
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

# The first reading of KEY in FILE, or nothing when there is no such line.
call_relay_read_value() {
  local key="$1" file="$2"
  call_relay_read "$file" "$key"
  [[ "$RELAY_PRESENT" != "no" ]] || return 0
  call_relay_first_reading
}

# Decides what the server does with the relay lines in ENV_FILE (which the
# caller passes; deploy-clean.sh never sources .env). Writes nothing, changes
# no file, and never exits. It is the read-only twin of launch.sh's settle step,
# which is the one place that may write .env.
#
# Sets:
#   CALL_RELAY_STATE   on, off, refused or uncertain
#   CALL_RELAY_REASON  one plain sentence, never holding a relay value
#   CALL_RELAY_WHERE   here, elsewhere or unknown
#   CALL_RELAY_COTURN  use, skip or unsure. use means STATE is on, the secret
#                      the server signs with is certainly TURN_HMAC_KEY as
#                      coturn reads it, and WHERE is here. A host name counts
#                      as here: on a machine the guide sets up, the operator's
#                      own name for this machine is the common case, and the
#                      server resolves it. unsure is only for lines that can
#                      be read more than one way.
call_relay_verdict() {
  local env_file="${1:-}" enabled_certain="" enabled="" enabled_verdicts=""
  local uri_certain="" uri_verdict="" uri_value=""
  local secret_present="" secret_certain="" secret_verdict="" secret_readings="" secret_key=""
  local host="" where=unknown external_ip

  CALL_RELAY_STATE=""
  CALL_RELAY_REASON=""
  CALL_RELAY_WHERE=unknown
  CALL_RELAY_COTURN=unsure
  if [[ -z "$env_file" || ! -f "$env_file" ]]; then
    CALL_RELAY_STATE=off
    CALL_RELAY_REASON=".env is missing, so the server's call relay is off."
    CALL_RELAY_COTURN=skip
    return 0
  fi

  call_relay_verdict_of WABI_TURN_ENABLED "$env_file"
  enabled_certain="$RELAY_CERTAIN"
  enabled="$RELAY_VERDICT"; enabled_verdicts="$RELAY_VERDICTS"

  if [[ "$enabled_certain" == "true" && "$enabled" == "refused" ]]; then
    CALL_RELAY_STATE=refused
    CALL_RELAY_REASON="WABI_TURN_ENABLED in .env is not true or false, and the server will not start with it."
    CALL_RELAY_COTURN=skip
    return 0
  fi
  if [[ "$enabled_certain" != "true" ]]; then
    if [[ $'\n'"$enabled_verdicts"$'\n' != *$'\n'on$'\n'* ]]; then
      CALL_RELAY_STATE=off
      CALL_RELAY_REASON="launch.sh cannot be sure how Compose reads the WABI_TURN_ENABLED line, so the relay may be off."
      CALL_RELAY_COTURN=unsure
      return 0
    fi
    CALL_RELAY_STATE=uncertain
    CALL_RELAY_REASON="the WABI_TURN_ENABLED line can be read more than one way, and the server checks it when it starts."
    CALL_RELAY_COTURN=unsure
    return 0
  fi
  if [[ "$enabled" != "on" ]]; then
    CALL_RELAY_STATE=off
    CALL_RELAY_REASON="WABI_TURN_ENABLED is off in .env."
    CALL_RELAY_COTURN=skip
    return 0
  fi

  # The switch is certainly on: the server checks these at start.
  call_relay_verdict_of WABI_TURN_URI "$env_file"
  uri_certain="$RELAY_CERTAIN"
  uri_verdict="$RELAY_VERDICT"; uri_value="$(call_relay_first_reading)"
  if [[ "$uri_certain" == "true" && "$uri_verdict" == "refused" ]]; then
    CALL_RELAY_STATE=refused
    CALL_RELAY_REASON="WABI_TURN_ENABLED is true in .env but WABI_TURN_URI is missing or not an address the server accepts."
    CALL_RELAY_COTURN=skip
    return 0
  fi

  secret_key=TURN_HMAC_KEY
  call_relay_verdict_of WABI_TURN_SECRET "$env_file"
  if [[ "$RELAY_PRESENT" == "yes" ]]; then
    secret_key=WABI_TURN_SECRET
    secret_certain="$RELAY_CERTAIN"; secret_verdict="$RELAY_VERDICT"
    secret_readings="$RELAY_READINGS"
  else
    call_relay_verdict_of TURN_HMAC_KEY "$env_file"
    secret_certain="$RELAY_CERTAIN"; secret_verdict="$RELAY_VERDICT"
    secret_readings="$RELAY_READINGS"
  fi
  if [[ "$secret_certain" == "true" && ( "$secret_verdict" == "blank" || "$secret_verdict" == "missing" ) ]]; then
    CALL_RELAY_STATE=refused
    CALL_RELAY_REASON="WABI_TURN_ENABLED is true in .env but the relay secret ($secret_key) is empty, and the server will not start."
    CALL_RELAY_COTURN=skip
    return 0
  fi
  if [[ "$uri_certain" != "true" || "$secret_certain" != "true" ]]; then
    CALL_RELAY_STATE=uncertain
    CALL_RELAY_REASON="launch.sh cannot be sure how Compose reads the relay lines in .env; the server checks them when it starts."
    CALL_RELAY_COTURN=unsure
    return 0
  fi

  CALL_RELAY_STATE=on
  CALL_RELAY_REASON="WABI_TURN_ENABLED is on in .env."
  external_ip="$(call_relay_read_value TURN_EXTERNAL_IP "$env_file")"
  host="$(turn_relay_host_from_external_ip "${external_ip%%/*}")"
  call_relay_where "$uri_value" "$host"
  where="$CALL_RELAY_WHERE"

  # coturn can serve this relay only when the server's secret is certainly the
  # one coturn reads, and the address is not certainly another machine's.
  # coturn reads TURN_HMAC_KEY; the server signs with WABI_TURN_SECRET when
  # that line is certainly there, and with TURN_HMAC_KEY otherwise.
  if [[ "$secret_key" == "WABI_TURN_SECRET" ]]; then
    call_relay_verdict_of TURN_HMAC_KEY "$env_file"
    if [[ "$(call_relay_compare "$secret_readings" "$RELAY_READINGS")" != "equal" ]]; then
      CALL_RELAY_COTURN=skip
      CALL_RELAY_REASON="the secret the server signs with differs from TURN_HMAC_KEY, so this machine's coturn would refuse its relay passwords."
      return 0
    fi
  elif [[ "$secret_readings" == *$'\n'* ]]; then
    CALL_RELAY_COTURN=unsure
    CALL_RELAY_REASON="launch.sh cannot be sure coturn and the server read TURN_HMAC_KEY the same way."
    return 0
  fi
  if [[ "$where" == "elsewhere" ]]; then
    CALL_RELAY_COTURN=skip
    CALL_RELAY_REASON="WABI_TURN_URI names another machine, not this one."
    return 0
  fi
  CALL_RELAY_COTURN=use
  CALL_RELAY_REASON="WABI_TURN_ENABLED is on in .env and WABI_TURN_URI names this machine."
  return 0
}
